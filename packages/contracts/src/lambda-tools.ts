import { z } from "zod";
import {
  awsRegions, lambdaDataset, lambdaEventKinds, lambdaMetrics, lambdaMinuteMs, lambdaResource, lambdaResourcePattern,
  lambdaStatisticAllowed, lambdaStatistics, maxLambdaDatapoints, maxLambdaLogEvents, maxLambdaWindowMinutes
} from "@agentcontext/domain";
import { maxInventoryScope } from "@agentcontext/domain/execution";
import { VersionedReferenceDto } from "./agent-composition";

const utc = z.string().datetime({ precision: 3 });
const uint = z.number().int().nonnegative().safe();
const number = z.number().finite().nonnegative();
const region = z.enum(awsRegions);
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
const evidence = z.object({ synthetic: z.literal(true), observedAt: utc, dataset: z.literal(lambdaDataset), tool: VersionedReferenceDto }).strict();
const row = z.object({ resource: identity, kind: z.literal("lambda-function"),
  eligibleCapabilities: z.tuple([z.literal("lambda:inventory")]), inventoryRevision: uint.min(1) }).strict();
export const LambdaListOutputDto = evidence.extend({ functions: z.array(row).max(maxInventoryScope), complete: z.literal(true) }).strict();

export const LambdaConfigPayloadDto = z.object({
  runtime: z.enum(["nodejs22.x", "python3.13"]).nullable(), architecture: z.enum(["arm64", "x86_64"]).nullable(),
  memoryMb: uint.min(128).max(10240), timeoutSeconds: uint.min(1).max(900), ephemeralStorageMb: uint.min(512).max(10240).nullable(),
  lastModified: utc.nullable(), functionVersion: z.literal("$LATEST"), reservedConcurrency: uint.nullable()
}).strict();
export const LambdaConfigOutputDto = evidence.extend({ resource: identity, configuration: LambdaConfigPayloadDto }).strict();

const point = z.object({ start: utc, value: number.nullable(), observedMinutes: uint.max(15) }).strict();
export const LambdaMetricsPayloadDto = z.object({
  datapoints: z.array(point).min(1).max(maxLambdaDatapoints),
  summary: z.object({
    complete: z.boolean(), expectedMinutes: uint.min(1).max(maxLambdaWindowMinutes), observedMinutes: uint.max(maxLambdaWindowMinutes),
    value: number.nullable(), invocations: uint, errors: uint, errorRate: number.max(1).nullable()
  }).strict()
}).strict();
export const LambdaMetricsV2OutputDto = evidence.merge(LambdaMetricsPayloadDto).extend({
  resource: identity, window: absolute, periodSeconds: period, metric: z.enum(lambdaMetrics), statistic: z.enum(lambdaStatistics),
  unit: z.enum(["Count", "Milliseconds"])
}).strict().superRefine((value, ctx) => {
  const { summary, datapoints, metric, statistic, periodSeconds } = value;
  const from = Date.parse(value.window.start), to = Date.parse(value.window.end);
  const periodMs = periodSeconds * 1000, minutes = periodSeconds / 60;
  const observed = datapoints.reduce((total, item) => total + item.observedMinutes, 0);
  if (!lambdaStatisticAllowed(metric, statistic) || value.unit !== (metric === "Duration" ? "Milliseconds" : "Count") ||
      summary.expectedMinutes !== (to - from) / lambdaMinuteMs || summary.observedMinutes !== observed ||
      summary.complete !== (observed === summary.expectedMinutes) || datapoints.length * periodMs !== to - from || from % periodMs !== 0 ||
      summary.errors > summary.invocations ||
      (observed > 0 && metric === "Invocations" && summary.value !== summary.invocations) ||
      (observed > 0 && metric === "Errors" && summary.value !== summary.errors) || (!observed && (summary.invocations !== 0 || summary.value !== null)) ||
      (metric !== "Duration" && observed > 0 && summary.value === null) ||
      (metric !== "Duration" && summary.value !== null && !Number.isSafeInteger(summary.value)) ||
      (metric === "Duration" && (summary.value === null) !== (summary.invocations === 0)) ||
      summary.errorRate !== (summary.complete && summary.invocations > 0 ? summary.errors / summary.invocations : null) ||
      datapoints.some((item, index) => Date.parse(item.start) !== from + index * periodMs || item.observedMinutes > minutes ||
        (item.observedMinutes === 0 && item.value !== null) ||
        (metric !== "Duration" && (item.observedMinutes > 0 && (item.value === null || !Number.isSafeInteger(item.value)))))) {
    ctx.addIssue({ code: "custom", message: "Inconsistent metric observation" });
  }
  const values = datapoints.flatMap(item => item.value === null ? [] : [item.value]);
  if ((statistic === "Sum" && summary.value !== (values.length ? values.reduce((a, b) => a + b, 0) : null)) ||
      (statistic === "Maximum" && summary.value !== (values.length ? Math.max(...values) : null))) {
    ctx.addIssue({ code: "custom", message: "Inconsistent metric aggregate" });
  }
});

const event = z.object({ eventId: z.string().regex(/^-?\d{1,15}-[a-z-]+$/u), timestamp: utc, category: kind,
  durationMs: number.nullable(), initializationMs: number.nullable(), memoryUsedMb: uint.nullable() }).strict();
const rawEvent = event.extend({ rawMessage: z.string().max(600) }).strict();
export const LambdaLogsPayloadDto = z.object({ events: z.array(rawEvent).max(maxLambdaLogEvents), truncated: z.boolean() }).strict();
export const LambdaLogsOutputDto = evidence.extend({
  resource: identity, window: absolute, events: z.array(event).max(maxLambdaLogEvents), truncated: z.boolean()
}).strict().refine(value => value.events.every((item, index) =>
  item.eventId === `${Date.parse(item.timestamp)}-${item.category}` &&
  Date.parse(item.timestamp) >= Date.parse(value.window.start) && Date.parse(item.timestamp) < Date.parse(value.window.end) &&
  (index === 0 || [value.events[index - 1]!.timestamp, value.events[index - 1]!.eventId].join("/") < [item.timestamp, item.eventId].join("/"))));
export const LambdaLibraryAcknowledgementDto = z.object({ complete: z.literal(true) }).strict();
