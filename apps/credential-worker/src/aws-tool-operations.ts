import { createHash } from "node:crypto";
import { LambdaListOutputDto, LambdaConfigOutputDto, LambdaMetricsV2InputDto, LambdaMetricsV2OutputDto,
  LambdaLogsInputDto, LambdaLogsOutputDto, lambdaToolContracts } from "@agentcontext/contracts/lambda-tools";
import { anchoredLambdaWindow, awsSetupRegions, lambdaMinuteMs, lambdaResource, lambdaSdkDataset,
  type LambdaEventKind, type LambdaMetric, type LambdaResource, type LambdaStatistic, type VersionedReference } from "@agentcontext/domain";
import { maxInventoryScope } from "@agentcontext/domain/execution";
import type { z } from "zod";
import { AwsToolFailure, awsLambdaLogGroup } from "./aws-tools-policy";
import { inventoryPageSize, type AwsToolTransport } from "./aws-tools-sdk";

type InventoryRow = { resource: LambdaResource; inventoryRevision: number };
type Region = LambdaResource["region"];
type Source = { target: LambdaResource; observedAt: string };
type Dispatch = <T>(region: Region, request: (keys: Parameters<AwsToolTransport["list"]>[0], signal: AbortSignal) => Promise<T>) => Promise<T>;

const maxPagesPerRegion = 4;
const maxInventoryPages = 8;
const logPageSize = 50;
const maxLogPages = 4;
const maxLogMessageBytes = 4096;
const maxLogResponseMessageBytes = 1024 * 1024;

function invalid(): never { throw new AwsToolFailure("invalid-response"); }
function metadata(tool: VersionedReference, observedAt: string) {
  return { synthetic: false, dataset: lambdaSdkDataset, tool: { id: tool.id, version: tool.version }, observedAt };
}

function continuation(value: string | undefined, seen: Set<string>) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 4096 || seen.has(value)) invalid();
  seen.add(value);
  return value;
}

export async function readInventory(transport: AwsToolTransport, dispatch: Dispatch, source: Source, inventory: readonly InventoryRow[]) {
  if (inventory.length > maxInventoryScope || new Set(inventory.map(row => row.resource.resourceId)).size !== inventory.length)
    throw new AwsToolFailure("access-denied");
  const authorized = new Map(inventory.map(row => [row.resource.resourceId, row]));
  const observed = new Map<string, InventoryRow>();
  let pages = 0;
  for (const region of awsSetupRegions.filter(value => inventory.some(row => row.resource.region === value))) {
    const pageTokens = new Set<string>(), seen = new Set<string>();
    let marker: string | undefined;
    do {
      if (++pages > maxInventoryPages || pageTokens.size >= maxPagesPerRegion) throw new AwsToolFailure("incomplete");
      const result = await dispatch(region, (keys, signal) => transport.list(keys, region, marker, signal));
      if (!Array.isArray(result.Functions) || result.Functions.length > inventoryPageSize) invalid();
      for (const row of result.Functions) {
        const resource = lambdaResource(row.FunctionArn ?? "", region);
        if (!resource || resource.accountId !== source.target.accountId || resource.name !== row.FunctionName || seen.has(resource.resourceId)) invalid();
        seen.add(resource.resourceId);
        const allowed = authorized.get(resource.resourceId);
        if (allowed) observed.set(resource.resourceId, allowed);
      }
      marker = continuation(result.NextMarker, pageTokens);
    } while (marker);
  }
  const functions = [...observed.keys()].sort().map(id => ({
    ...observed.get(id)!, kind: "lambda-function", eligibleCapabilities: ["lambda:inventory"]
  }));
  return LambdaListOutputDto.parse({ ...metadata(lambdaToolContracts.inventory, source.observedAt), functions, complete: true });
}

function utcTimestamp(value: string | undefined) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:?\d\d)$/u.test(value)) return invalid();
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return invalid();
  return new Date(timestamp).toISOString();
}

function validateFunctionIdentity(config: Awaited<ReturnType<AwsToolTransport["configuration"]>>, target: LambdaResource) {
  if (config.FunctionArn !== target.resourceId || config.FunctionName !== target.name || config.Version !== "$LATEST") invalid();
}

export async function readConfiguration(transport: AwsToolTransport, dispatch: Dispatch, { target, observedAt }: Source) {
  const raw = await dispatch(target.region, (keys, signal) => transport.configuration(keys, target.region, target.resourceId, signal));
  validateFunctionIdentity(raw, target);
  if ((raw.Runtime !== undefined && typeof raw.Runtime !== "string") ||
    raw.Architectures && (raw.Architectures.length !== 1 || !["arm64", "x86_64"].includes(raw.Architectures[0]!))) invalid();
  const runtime = raw.Runtime ?? null;
  return LambdaConfigOutputDto.parse({ ...metadata(lambdaToolContracts.configuration, observedAt), resource: target,
    configuration: { runtime, architecture: raw.Architectures?.[0] ?? null, memoryMb: raw.MemorySize, timeoutSeconds: raw.Timeout,
      ephemeralStorageMb: raw.EphemeralStorage?.Size ?? null, lastModified: utcTimestamp(raw.LastModified),
      functionVersion: "$LATEST", reservedConcurrency: null } });
}

type MetricArguments = z.infer<typeof LambdaMetricsV2InputDto>;
const supportedRetentionMs = 15 * 24 * 60 * lambdaMinuteMs;

export async function readMetrics(transport: AwsToolTransport, dispatch: Dispatch, { target, observedAt }: Source,
  args: MetricArguments, now: number) {
  const { metric, statistic, periodSeconds } = args;
  const window = anchoredLambdaWindow(args.window, observedAt, periodSeconds);
  const start = Date.parse(window.start), end = Date.parse(window.end), periodMs = periodSeconds * 1000;
  if (end > Date.parse(observedAt) || end > now || now - start >= supportedRetentionMs)
    throw new AwsToolFailure("invalid-request");

  const readings = new Map<string, Map<number, number>>();
  async function observe(name: LambdaMetric, stat: LambdaStatistic, period: number) {
    const id = JSON.stringify([name, stat, period]), existing = readings.get(id);
    if (existing) return existing;
    const unit = name === "Duration" ? "Milliseconds" : "Count";
    const extended = stat === "p50" || stat === "p95" || stat === "p99";
    const result = await dispatch(target.region, (keys, signal) => transport.metrics(keys, target.region, target.name, {
      MetricName: name, Unit: unit, StartTime: new Date(start), EndTime: new Date(end), Period: period,
      ...(extended ? { ExtendedStatistics: [stat] } : { Statistics: [stat] })
    }, signal));
    const points = result.Datapoints;
    if (!Array.isArray(points) || points.length > (end - start) / (period * 1000)) invalid();
    const values = new Map<number, number>();
    for (const point of points) {
      const timestamp = point.Timestamp instanceof Date ? point.Timestamp.getTime() : NaN;
      const value = extended ? point.ExtendedStatistics?.[stat] : point[stat];
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= end || (timestamp - start) % (period * 1000) ||
        point.Unit !== unit || values.has(timestamp) || typeof value !== "number" || !Number.isFinite(value) || value < 0 ||
        (unit === "Count" && !Number.isSafeInteger(value))) invalid();
      values.set(timestamp, value);
    }
    readings.set(id, values);
    return values;
  }

  const points = await observe(metric, statistic, periodSeconds);
  const observed = await observe(metric, statistic, 60);
  const datapoints = Array.from({ length: (end - start) / periodMs }, (_, i) => {
    const timestamp = start + i * periodMs;
    let observedMinutes = 0;
    for (let minute = timestamp; minute < timestamp + periodMs; minute += lambdaMinuteMs)
      if (observed.has(minute)) observedMinutes++;
    const value = points.get(timestamp) ?? null;
    if ((value === null) !== (observedMinutes === 0)) invalid();
    return { start: new Date(timestamp).toISOString(), value, observedMinutes };
  });
  const expectedMinutes = (end - start) / lambdaMinuteMs;
  const observedMinutes = observed.size, complete = expectedMinutes === observedMinutes;
  const sum = (series: Map<number, number>) => [...series.values()].reduce((total, value) => total + value, 0);
  const invocationCounts = observedMinutes ? await observe("Invocations", "Sum", 60) : new Map<number, number>();
  const errorCounts = observedMinutes ? await observe("Errors", "Sum", 60) : new Map<number, number>();
  const invocations = sum(invocationCounts), errors = sum(errorCounts);
  const countsComplete = invocationCounts.size === expectedMinutes && errorCounts.size === expectedMinutes;
  let value: number | null = null;
  if (points.size) {
    if (statistic === "Sum") value = sum(points);
    else if (statistic === "Maximum") value = Math.max(...points.values());
    else value = (await observe(metric, statistic, expectedMinutes * 60)).get(start) ?? invalid();
  }
  return LambdaMetricsV2OutputDto.parse({ ...metadata(lambdaToolContracts.metrics, observedAt), resource: target,
    window, metric, statistic, periodSeconds, unit: metric === "Duration" ? "Milliseconds" : "Count", datapoints, countsComplete,
    summary: { observedMinutes, expectedMinutes, complete, value, invocations, errors,
      errorRate: complete && countsComplete && invocations > 0 ? errors / invocations : null } });
}

type LogArguments = z.infer<typeof LambdaLogsInputDto>;
export function confirmDefaultLogGroup(config: Awaited<ReturnType<AwsToolTransport["configuration"]>>, target: LambdaResource) {
  validateFunctionIdentity(config, target);
  const logging = config.LoggingConfig;
  if (!logging || typeof logging !== "object" || Array.isArray(logging) || logging.LogGroup !== awsLambdaLogGroup(target.name))
    throw new AwsToolFailure("access-denied");
}

type LogEvent = z.infer<typeof LambdaLogsOutputDto>["events"][number];
function digestLogFields(fields: readonly (string | number | undefined)[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function logEvent(eventId: string, message: string, time: number): LogEvent | undefined {
  const report = /^REPORT\s+RequestId:\s+[0-9a-f-]+\s+Duration:\s+(\d{1,12}(?:\.\d{1,8})?)\s+ms\b[^\r\n]*?\bMax Memory Used:\s+(\d{1,8})\s+MB\b(?:[^\r\n]*?\bInit Duration:\s+(\d{1,12}(?:\.\d{1,8})?)\s+ms\b)?/iu.exec(message);
  let category: LambdaEventKind;
  if (report) category = "report";
  else if (/^INIT_(?:START|REPORT)\b/u.test(message)) category = "initialization";
  else if (/^(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s+[0-9a-f-]+\s+)?(?:Task timed out after|Runtime\.Timeout\b)/iu.test(message)) category = "application-timeout";
  else if (/^(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s+[0-9a-f-]+\s+)?ERROR\b/u.test(message)) category = "application-error";
  else return undefined;
  return { eventId, timestamp: new Date(time).toISOString(), category,
    durationMs: report ? Number(report[1]) : null, initializationMs: report?.[3] ? Number(report[3]) : null,
    memoryUsedMb: report ? Number(report[2]) : null };
}

export async function readLogs(transport: AwsToolTransport, dispatch: Dispatch, { target, observedAt }: Source, args: LogArguments,
  confirmGroup: () => Promise<void>) {
  const window = anchoredLambdaWindow(args.window, observedAt), start = Date.parse(window.start), end = Date.parse(window.end);
  if (end > Date.parse(observedAt)) throw new AwsToolFailure("invalid-request");
  const group = awsLambdaLogGroup(target.name);
  const events: LogEvent[] = [], seenEvents = new Map<string, string>(), seenTokens = new Set<string>();
  let nextToken: string | undefined, truncated = false, totalBytes = 0;
  await confirmGroup();
  for (let page = 1; page <= maxLogPages; page++) {
    const result = await dispatch(target.region, (keys, signal) => transport.logs(keys, target.region, group,
      { startTime: start, endTime: end - 1, limit: logPageSize, nextToken }, signal));
    if (!Array.isArray(result.events) || result.events.length > logPageSize) invalid();
    for (const row of result.events) {
      const { eventId, timestamp, message, ingestionTime, logStreamName } = row;
      if (typeof eventId !== "string" || !/^[\x21-\x7e]{1,256}$/u.test(eventId) ||
        typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < start || timestamp >= end ||
        typeof message !== "string" ||
        (ingestionTime !== undefined && (!Number.isSafeInteger(ingestionTime) || ingestionTime < 0)) ||
        (logStreamName !== undefined && (typeof logStreamName !== "string" || !logStreamName.length || logStreamName.length > 512))) invalid();
      const bytes = Buffer.byteLength(message);
      totalBytes += bytes;
      if (totalBytes > maxLogResponseMessageBytes) throw new AwsToolFailure("response-limit");
      const id = "aws-" + digestLogFields([target.accountId, target.region, group, eventId]);
      const content = digestLogFields([timestamp, ingestionTime, logStreamName, message]);
      const previous = seenEvents.get(id);
      if (previous !== undefined) {
        if (previous !== content) invalid();
        continue;
      }
      seenEvents.set(id, content);
      const item = bytes <= maxLogMessageBytes ? logEvent(id, message, timestamp) : undefined;
      if (!item) truncated = true;
      else if (!args.category || item.category === args.category) events.push(item);
    }
    if (result.nextToken === "") invalid();
    nextToken = continuation(result.nextToken, seenTokens);
    if (!nextToken || events.length >= args.limit) break;
    // Bound the full scan to four pages and four destination checks, including the final check.
    if (page === 1 || page === 3) await confirmGroup();
  }
  await confirmGroup();
  const paginationComplete = nextToken === undefined;
  truncated ||= !paginationComplete || events.length > args.limit;
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp, "en") || a.eventId.localeCompare(b.eventId, "en"));
  const returned = events.slice(0, args.limit);
  const expectedMinutes = (end - start) / lambdaMinuteMs;
  const observedMinutes = new Set(returned.map(event => Math.floor(Date.parse(event.timestamp) / lambdaMinuteMs))).size;
  return LambdaLogsOutputDto.parse({ ...metadata(lambdaToolContracts.logs, observedAt), resource: target, window,
    events: returned, truncated, paginationComplete, coverage: { expectedMinutes, observedMinutes,
      complete: observedMinutes === expectedMinutes && !truncated } });
}
