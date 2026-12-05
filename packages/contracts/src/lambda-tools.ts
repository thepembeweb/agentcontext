import { z } from "zod";
import {
  awsSetupRegions, lambdaDataset, lambdaSdkDataset, lambdaEventKinds, lambdaMetrics, lambdaMinuteMs, lambdaResource, lambdaResourcePattern,
  lambdaStatisticAllowed, lambdaStatistics, maxLambdaDatapoints, maxLambdaLogEvents, maxLambdaWindowMinutes, type CompositionSnapshot
} from "@agentcontext/domain";
import { maxInventoryScope } from "@agentcontext/domain/execution";
import { VersionedReferenceDto } from "./agent-composition";

const utc = z.string().datetime({ precision: 3 });
const uint = z.number().int().nonnegative().safe();
const number = z.number().finite().nonnegative();
const region = z.enum(awsSetupRegions);
const arn = z.string().regex(lambdaResourcePattern);
const target = z.object({ resourceId: arn, region }).strict();
const matchingTarget = (value: z.infer<typeof target>) => lambdaResource(value.resourceId, value.region) !== null;
const minuteAligned = (value: string) => Date.parse(value) % lambdaMinuteMs === 0;
const absolute = z.object({ start: utc, end: utc }).strict().refine(value => {
  const elapsed = Date.parse(value.end) - Date.parse(value.start);
  return minuteAligned(value.start) && minuteAligned(value.end) && elapsed > 0 && elapsed <= maxLambdaWindowMinutes * lambdaMinuteMs;
}, "Use an increasing UTC window on minute boundaries, up to 120 minutes");
const relative = z.object({ minutes: uint.min(1).max(maxLambdaWindowMinutes) }).strict();
const window = z.union([absolute, relative]);
const period = z.union([z.literal(60), z.literal(300), z.literal(900)]);
const kind = z.enum(lambdaEventKinds);
const coverage = z.object({
  expectedMinutes: uint.min(1).max(maxLambdaWindowMinutes),
  observedMinutes: uint.max(maxLambdaWindowMinutes),
  complete: z.boolean()
}).strict();
function consistentCoverage(value: z.infer<typeof coverage>, expected: number) {
  return value.expectedMinutes === expected && value.observedMinutes <= expected &&
    value.complete === (value.observedMinutes === expected);
}

export const LambdaListInputDto = z.object({ region: region.optional() }).strict()
  .describe("List the eligible pinned Lambda inventory, optionally restricted to one region");
export const LambdaConfigInputDto = target.refine(matchingTarget)
  .describe("Read safe configuration for the exact Lambda ARN and its region");
export const LambdaMetricsV2InputDto = target.extend({ window, periodSeconds: period,
  metric: z.enum(lambdaMetrics), statistic: z.enum(lambdaStatistics) }).strict()
  .refine(matchingTarget)
  .refine(x => lambdaStatisticAllowed(x.metric, x.statistic), "Use Sum for counts, Maximum for concurrency, or Average, Maximum, p50, p95 or p99 for duration")
  .refine(x => {
    const periodMs = x.periodSeconds * 1000;
    const duration = "minutes" in x.window ? x.window.minutes * lambdaMinuteMs : Date.parse(x.window.end) - Date.parse(x.window.start);
    return duration % periodMs === 0 && duration / periodMs <= maxLambdaDatapoints &&
      ("minutes" in x.window || Date.parse(x.window.start) % periodMs === 0);
  }, "Use aligned periods of 60, 300 or 900 seconds and at most 24 datapoints")
  .describe("Read one metric for an exact Lambda ARN, using a bounded UTC or execution-relative window");
export const LambdaLogsInputDto = target.extend({ window, limit: uint.min(1).max(maxLambdaLogEvents), category: kind.optional() }).strict()
  .refine(matchingTarget).describe("Read up to 12 redacted events for the Lambda ARN and UTC or execution-relative window");

const identity = target.extend({ name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u), accountId: z.string().regex(/^\d{12}$/u) }).strict()
  .refine(value => {
    const resource = lambdaResource(value.resourceId, value.region);
    return resource?.name === value.name && resource.accountId === value.accountId;
  });
const evidence = z.object({
  synthetic: z.boolean(), observedAt: utc, dataset: z.enum([lambdaDataset, lambdaSdkDataset]), tool: VersionedReferenceDto
}).strict();
const consistentProvenance = (value: z.infer<typeof evidence>) => value.synthetic === (value.dataset === lambdaDataset);
const row = z.object({ resource: identity, kind: z.literal("lambda-function"),
  eligibleCapabilities: z.tuple([z.literal("lambda:inventory")]), inventoryRevision: uint.min(1) }).strict();
export const LambdaListOutputDto = evidence.extend({ functions: z.array(row).max(maxInventoryScope), complete: z.literal(true) }).strict().refine(consistentProvenance);

export const LambdaConfigPayloadDto = z.object({
  runtime: z.string().max(64).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u).nullable(), architecture: z.enum(["arm64", "x86_64"]).nullable(),
  memoryMb: uint.min(128).max(10240), timeoutSeconds: uint.min(1).max(900), ephemeralStorageMb: uint.min(512).max(10240).nullable(),
  lastModified: utc.nullable(), functionVersion: z.literal("$LATEST"), reservedConcurrency: uint.nullable()
}).strict();
export const LambdaConfigOutputDto = evidence.extend({ resource: identity, configuration: LambdaConfigPayloadDto }).strict().refine(consistentProvenance);

const point = z.object({ start: utc, value: number.nullable(), observedMinutes: uint.max(15) }).strict();
export const LambdaMetricsPayloadDto = z.object({
  datapoints: z.array(point).min(1).max(maxLambdaDatapoints),
  summary: coverage.extend({
    value: number.nullable(), invocations: uint, errors: uint, errorRate: number.max(1).nullable()
  }).strict()
}).strict();
export const LambdaMetricsV2OutputDto = evidence.merge(LambdaMetricsPayloadDto).extend({
  resource: identity, window: absolute, periodSeconds: period, metric: z.enum(lambdaMetrics), statistic: z.enum(lambdaStatistics),
  unit: z.enum(["Count", "Milliseconds"]), countsComplete: z.boolean().optional()
}).strict().superRefine((value, ctx) => {
  const { summary, datapoints, metric, statistic, periodSeconds } = value;
  const from = Date.parse(value.window.start), to = Date.parse(value.window.end);
  const periodMs = periodSeconds * 1000, minutes = periodSeconds / 60;
  const observed = datapoints.reduce((total, item) => total + item.observedMinutes, 0);
  if (!consistentProvenance(value) || !lambdaStatisticAllowed(metric, statistic) || value.unit !== (metric === "Duration" ? "Milliseconds" : "Count") ||
      !consistentCoverage(summary, (to - from) / lambdaMinuteMs) || summary.observedMinutes !== observed ||
      datapoints.length * periodMs !== to - from || from % periodMs !== 0 ||
      summary.errors > summary.invocations ||
      (observed > 0 && metric === "Invocations" && summary.value !== summary.invocations) ||
      (observed > 0 && metric === "Errors" && summary.value !== summary.errors) || (!observed && (summary.invocations !== 0 || summary.value !== null)) ||
      (metric !== "Duration" && observed > 0 && summary.value === null) ||
      (metric !== "Duration" && summary.value !== null && !Number.isSafeInteger(summary.value)) ||
      (value.synthetic ? value.countsComplete !== undefined : value.countsComplete === undefined) ||
      summary.errorRate !== (summary.complete && value.countsComplete !== false && summary.invocations > 0 ? summary.errors / summary.invocations : null) ||
      datapoints.some((item, index) => Date.parse(item.start) !== from + index * periodMs || item.observedMinutes > minutes ||
        (item.observedMinutes === 0 && item.value !== null) ||
        (metric !== "Duration" && (item.observedMinutes > 0 && (item.value === null || !Number.isSafeInteger(item.value)))))) {
    ctx.addIssue({ code: "custom", message: "Inconsistent metric observation" });
  }
  const values = datapoints.flatMap(item => item.value === null ? [] : [item.value]);
  const aggregate = summary.value;
  if (metric === "Duration" && ((summary.invocations > 0) !== (values.length > 0) || summary.invocations < values.length)) {
    ctx.addIssue({ code: "custom", message: "Duration observations contradict invocation count" });
  }
  const minimum = values.length ? Math.min(...values) : null;
  const maximum = values.length ? Math.max(...values) : null;
  const sum = values.reduce((total, current) => total + current, 0);
  if ((statistic === "Sum" && (aggregate !== (values.length ? sum : null) || !Number.isSafeInteger(sum))) ||
      (statistic === "Maximum" && aggregate !== maximum) ||
      (statistic !== "Sum" && statistic !== "Maximum" && (minimum === null || maximum === null ?
        aggregate !== null : aggregate === null || aggregate < minimum || aggregate > maximum))) {
    ctx.addIssue({ code: "custom", message: "Inconsistent metric aggregate" });
  }
});

const event = z.object({ eventId: z.string().regex(/^-?\d{1,15}-[a-z-]+$/u), timestamp: utc, category: kind,
  durationMs: number.nullable(), initializationMs: number.nullable(), memoryUsedMb: uint.nullable() }).strict();
const sdkEventId = /^aws-[0-9a-f]{64}$/u;
const projectedEvent = event.extend({ eventId: z.union([event.shape.eventId, z.string().regex(sdkEventId)]) });
const rawEvent = event.extend({ rawMessage: z.string().max(600) }).strict();
const logObservation = z.object({ coverage, truncated: z.boolean() }).strict();
export const LambdaLogsPayloadDto = logObservation.extend({ events: z.array(rawEvent).max(maxLambdaLogEvents) });
export const LambdaLogsOutputDto = evidence.merge(logObservation).extend({
  resource: identity, window: absolute, events: z.array(projectedEvent).max(maxLambdaLogEvents),
  paginationComplete: z.boolean().optional()
}).strict().superRefine((value, ctx) => {
  const { coverage: observed, events, paginationComplete, synthetic, truncated } = value;
  const start = Date.parse(value.window.start), end = Date.parse(value.window.end);
  const expectedMinutes = (end - start) / lambdaMinuteMs;
  const observedMinutes = new Set(events.map(event => Math.floor(Date.parse(event.timestamp) / lambdaMinuteMs))).size;
  const currentSdk = paginationComplete !== undefined;
  const validCoverage = currentSdk
    ? !synthetic && observed.expectedMinutes === expectedMinutes && observed.observedMinutes === observedMinutes &&
      (paginationComplete || truncated) && observed.complete === (observedMinutes === expectedMinutes && !truncated)
    : consistentCoverage(observed, expectedMinutes) && observedMinutes <= observed.observedMinutes &&
      !(synthetic && truncated && !events.length);
  if (!consistentProvenance(value) || !validCoverage) {
    ctx.addIssue({ code: "custom", path: ["coverage"], message: "Inconsistent log observation coverage" });
  }
  if (new Set(events.map(event => event.eventId)).size !== events.length || !events.every((item, index) => {
    const timestamp = Date.parse(item.timestamp);
    const prior = events[index - 1];
    const validId = currentSdk ? sdkEventId.test(item.eventId) : item.eventId === `${timestamp}-${item.category}`;
    return validId && timestamp >= start && timestamp < end &&
      (!prior || prior.timestamp < item.timestamp || (prior.timestamp === item.timestamp && prior.eventId < item.eventId));
  })) ctx.addIssue({ code: "custom", path: ["events"], message: "Log events must have distinct identities, be ordered and be inside the requested window" });
});
export { period as LambdaPeriodDto, absolute as LambdaWindowDto, coverage as LambdaCoverageDto, identity as LambdaResourceDto, point as LambdaPointDto };
export const LambdaLibraryAcknowledgementDto = z.object({ complete: z.literal(true) }).strict();

export const lambdaToolContracts = {
  inventory: { id: "lambda-list", version: 2, capability: "lambda:inventory", input: LambdaListInputDto, output: LambdaListOutputDto },
  configuration: { id: "lambda-config", version: 2, capability: "lambda:configuration", input: LambdaConfigInputDto, output: LambdaConfigOutputDto },
  metrics: { id: "lambda-metrics", version: 2, capability: "cloudwatch:metrics", input: LambdaMetricsV2InputDto, output: LambdaMetricsV2OutputDto },
  logs: { id: "lambda-logs", version: 1, capability: "cloudwatch:logs", input: LambdaLogsInputDto, output: LambdaLogsOutputDto }
} as const;

export function isProtectedAwsInvestigation(snapshot: CompositionSnapshot) {
  return snapshot.graph.id === "graph-investigator" && snapshot.graph.version === 2 && snapshot.tools.length > 0 &&
    snapshot.connectorBindings.length === 1 && snapshot.connectorBindings[0]?.mode === "managed" &&
    snapshot.tools.every(({ tool,connectorId }) => !!lambdaToolOperation(tool) && connectorId === snapshot.connectorBindings[0]?.connectorId);
}

export function lambdaToolOperation(tool: { id: string; version: number }): keyof typeof lambdaToolContracts | undefined {
  return (Object.keys(lambdaToolContracts) as (keyof typeof lambdaToolContracts)[]).find(key => {
    const known = lambdaToolContracts[key];
    return known.id === tool.id && known.version === tool.version;
  });
}
