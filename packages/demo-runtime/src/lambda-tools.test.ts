import { ScenarioControls } from "./scenario-controls";
import { describe, expect, it, vi } from "vitest";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import {
  anchoredLambdaWindow, awsLambdaId, lambdaResource, type LambdaMetricQuery, type LambdaWindow
} from "@agentcontext/domain";
import {
  LambdaConfigPayloadDto, LambdaListInputDto, LambdaListOutputDto, LambdaLogsInputDto, LambdaLogsPayloadDto, LambdaMetricsPayloadDto, LambdaMetricsV2InputDto,
  LambdaMetricsV2OutputDto
} from "@agentcontext/contracts/lambda-tools";
import type { LambdaReadContext } from "@agentcontext/ports";
import { modelFixtureSchemas } from "./model-gateway";
import { compositionSeed } from "./agent-composition";

const provider = new SyntheticLambdaData();
const observedAt = "2026-01-01T02:00:00.000Z";
const from = (start: string, end: string): LambdaWindow =>
  ({ start: "2026-01-01T" + start + ":00.000Z", end: "2026-01-01T" + end + ":00.000Z" });
function context(capability: LambdaReadContext["capability"], name = "checkout", region: "eu-west-1" | "us-east-1" | "us-west-2" = "eu-west-1",
  account = "000000000000"): LambdaReadContext {
  return { capability, resource: lambdaResource(awsLambdaId(account, region, name), region)!, connectorId: "fixture",
    observedAt, timeoutMs: 100, attemptId: "attempt", operationKey: "operation", signal: new AbortController().signal };
}
const args = { resourceId: awsLambdaId("000000000000", "eu-west-1", "checkout"), region: "eu-west-1", periodSeconds: 300,
  window: { minutes: 15 }, metric: "Duration", statistic: "p95" };
const query: LambdaMetricQuery = { metric: "Duration", statistic: "p95", periodSeconds: 300, window: from("00:45", "01:15") };

describe("M3.9 canonical Lambda tool versions and bounds", () => {
  it.each([["lambda-list", 2], ["lambda-config", 2], ["lambda-metrics", 1], ["lambda-metrics", 2], ["lambda-logs", 1]] as const)(
    "resolves the exact schema references for %s@%i", (id, version) => {
      const tool = compositionSeed.tools.find(t => t.id === id && t.version === version)!;
      expect(modelFixtureSchemas.resolve(tool.inputSchema)).not.toBeNull();
      expect(modelFixtureSchemas.resolve(tool.outputSchema)).not.toBeNull();
      expect(modelFixtureSchemas.resolve({ ...tool.inputSchema, version: 99 })).toBeNull();
    });

  it.each([
    { metric: "Duration", statistic: "Sum" }, { metric: "Errors", statistic: "Average" },
    { metric: "Invocations", statistic: "p95" }, { metric: "ConcurrentExecutions", statistic: "Sum" },
    { periodSeconds: 10 }, { window: { minutes: 121 } }, { window: { minutes: 4 } }, { window: { minutes: 60 }, periodSeconds: 60 },
    { window: from("00:01", "00:11") }, { window: from("01:00", "00:55") }, { namespace: "AnyNamespace" }, { dimensions: {} }
  ])("rejects an unsupported metric request %j", change => {
    expect(LambdaMetricsV2InputDto.safeParse({ ...args, ...change }).success).toBe(false);
  });

  it("rejects an inventory output above the pinned scope bound", () => {
    const resource = context("lambda:configuration").resource;
    const row = { resource, kind: "lambda-function", eligibleCapabilities: ["lambda:inventory"], inventoryRevision: 3 };
    const evidence = { synthetic: true, dataset: "synthetic-lambda-v1", observedAt, tool: { id: "lambda-list", version: 2 }, complete: true };
    expect(LambdaListOutputDto.safeParse({ ...evidence, functions: [row] }).success).toBe(true);
    expect(LambdaListOutputDto.safeParse({ ...evidence, functions: Array.from({ length: 9 }, () => row) }).success).toBe(false);
  });

  it("rejects arbitrary log group, query, credential and inventory scope overrides", () => {
    const log = { resourceId: args.resourceId, region: args.region, window: args.window, limit: 4 };
    expect(LambdaLogsInputDto.safeParse(log).success).toBe(true);
    for (const change of [{ logGroup: "/foreign" }, { query: "fields @message" }, { sessionToken: "demo" }, { limit: 13 }]) {
      expect(LambdaLogsInputDto.safeParse({ ...log, ...change }).success).toBe(false);
    }
    expect(LambdaListInputDto.safeParse({ connectorId: "other" }).success).toBe(false);
  });
});

describe("synthetic Lambda evidence", () => {
  it("bounds lab latency, cancels held reads and fences delayed dispatch after replacement", async () => {
    let current = true;
    const controls = new ScenarioControls("healthy", 1, {now: () => new Date(observedAt)}, "simulated", () => current);
    const activate = () => controls.change({operation: "activate", rule: {id:"metrics-latency", remaining:1},
      expectedGeneration:1, expectedRevision:controls.controlRevision});
    const cancel = vi.fn();
    let finish = () => {};
    const native = new SyntheticLambdaData(), metrics = vi.spyOn(native, "metrics");
    const wrapped = controls.lambda(native, {schedule(delay, cb) { expect(delay).toBe(100); finish=cb; return cancel; }});
    const controller = new AbortController();
    const ctx = {...context("cloudwatch:metrics"), timeoutMs:1000, signal:controller.signal};
    activate();
    const held = wrapped.metrics(ctx, query);
    controller.abort();
    await expect(held).rejects.toThrow("cancelled");
    expect(cancel).toHaveBeenCalledOnce();
    expect(controls.snapshot().activeFaults).toEqual([]);
    activate();
    const retired = wrapped.metrics({...ctx,signal:new AbortController().signal}, query);
    current = false; finish();
    await expect(retired).rejects.toThrow("Retired");
    expect(metrics).not.toHaveBeenCalled();
  });
  it("uses one deterministic window distribution for percentiles and respects aligned periods", async () => {
    const request = context("cloudwatch:metrics");
    const metrics = LambdaMetricsPayloadDto.parse(await provider.metrics(request, query));
    const values = metrics.datapoints.map(row => row.value!);
    expect(metrics.summary.value).not.toEqual(values.reduce((a, b) => a + b, 0) / values.length);
    expect(metrics.datapoints.map(row => row.start)).toEqual(["00:45", "00:50", "00:55", "01:00", "01:05", "01:10"]
      .map(time => "2026-01-01T" + time + ":00.000Z"));
    expect(metrics.summary).toMatchObject({ complete: true, expectedMinutes: 30, observedMinutes: 30 });
    expect(metrics).toEqual(await provider.metrics(request, query));
    expect(metrics).not.toEqual(await provider.metrics(context("cloudwatch:metrics", "checkout", "eu-west-1", "000000000001"), query));
    expect(values[0]).toBeLessThan(values.at(-1)!);
    const sameWindow = await provider.metrics(request, { ...query, periodSeconds: 900 });
    expect(sameWindow.summary.value).toEqual(metrics.summary.value);
  });

  it.each(["Average", "p50", "p95", "p99", "Maximum"] as const)("computes valid duration %s with millisecond observations", async statistic => {
    const q = { ...query, statistic };
    const scope = context("cloudwatch:metrics");
    const payload = await provider.metrics(scope, q);
    const output = {
      ...q, ...payload, tool: { id: "lambda-metrics", version: 2 }, resource: scope.resource,
      synthetic: true, dataset: "synthetic-lambda-v1", observedAt, unit: "Milliseconds"
    };
    expect(LambdaMetricsV2OutputDto.safeParse(output).success).toBe(true);
    expect(LambdaMetricsV2OutputDto.safeParse({ ...output, unit: "Count" }).success).toBe(false);
    expect(LambdaMetricsV2OutputDto.safeParse({ ...output, summary: { ...payload.summary, value: Infinity } }).success).toBe(false);
  });

  it("computes window error rate from the observed invocation denominator and uses count units", async () => {
    const args = { ...query, metric: "Errors", statistic: "Sum", window: from("01:00", "01:15") } as const;
    const scope = context("cloudwatch:metrics", "order-processing", "us-east-1");
    const payload = await provider.metrics(scope, args);
    expect(payload.summary.errors).toBe(45);
    expect(payload.summary.errorRate).toBe(payload.summary.errors / payload.summary.invocations);
    expect(payload.summary.value).toBe(payload.summary.errors);
    expect(LambdaMetricsV2OutputDto.safeParse({ ...args, ...payload, tool: { id: "lambda-metrics", version: 2 },
      resource: scope.resource, synthetic: true, dataset: "synthetic-lambda-v1", observedAt, unit: "Count" }).success).toBe(true);
  });

  it.each([
    ["count sum", "Throttles", "Sum"],
    ["maximum", "ConcurrentExecutions", "Maximum"],
    ["denominator", "Errors", "Sum"],
    ["unsafe count", "Invocations", "Sum"]
  ] as const)("preserves exact %s validation alongside duration bounds", async (fault, metric, statistic) => {
    const scope = context("cloudwatch:metrics", "order-processing", "us-east-1");
    const request = { ...query, metric, statistic, window: from("01:00", "01:15") };
    const payload = await provider.metrics(scope, request);
    const output = { ...request, ...payload, tool: { id: "lambda-metrics", version: 2 }, resource: scope.resource,
      synthetic: true, dataset: "synthetic-lambda-v1", observedAt, unit: "Count" };
    expect(LambdaMetricsV2OutputDto.safeParse(output).success).toBe(true);
    if (fault === "denominator") output.summary.errorRate = 0;
    else if (fault === "unsafe count") output.datapoints[0]!.value = Number.MAX_SAFE_INTEGER + 1;
    else output.summary.value = output.summary.value! + 1;
    expect(LambdaMetricsV2OutputDto.safeParse(output).success).toBe(false);
  });

  it("distinguishes missing from observed zero and exposes archive concurrency pressure", async () => {
    const scope = context("cloudwatch:metrics", "archive", "us-west-2");
    const invoke = { ...query, metric: "Invocations", statistic: "Sum", window: from("00:55", "01:05") } as const;
    expect(await provider.metrics(scope, invoke)).toMatchObject({ datapoints: [{ value: null, observedMinutes: 0 }, { value: 0, observedMinutes: 5 }],
      summary: { value: 0, invocations: 0, errorRate: null, complete: false } });
    expect(await provider.metrics(scope, { ...invoke, window: from("01:00", "01:10") })).toMatchObject({ summary: {
      value: 0, errorRate: null, complete: true } });
    expect(await provider.metrics(scope, { ...invoke, metric: "ConcurrentExecutions", statistic: "Maximum",
      window: from("01:10", "01:20") })).toMatchObject({ summary: { value: 9 } });
    expect(await provider.metrics(scope, { ...invoke, metric: "Throttles", window: from("01:10", "01:20") }))
      .toMatchObject({ summary: { value: 40 } });
  });

  it("anchors relative windows to completed periods and returns source-scoped ordered logs", async () => {
    expect(anchoredLambdaWindow({ minutes: 15 }, "2026-01-01T01:04:59.000Z", 300)).toEqual(from("00:45", "01:00"));
    const window = from("01:00", "01:15");
    const order = context("cloudwatch:logs", "order-processing", "us-east-1");
    const actual = LambdaLogsPayloadDto.parse(await provider.logs(order, { window, limit: 2, category: "application-timeout" }));
    expect(actual).toMatchObject({ truncated: true, events: [
      { timestamp: "2026-01-01T01:00:00.000Z", category: "application-timeout" }, { timestamp: "2026-01-01T01:05:00.000Z", category: "application-timeout" }
    ] });
    expect(actual.events[0]?.rawMessage).toContain("DEMO_SECRET_SHAPED_MARKER");
    const archive = context("cloudwatch:logs", "archive", "us-west-2");
    expect(await provider.logs(archive, { window: from("01:00", "01:10"), limit: 3 })).toEqual({
      events: [], truncated: false, coverage: { expectedMinutes: 10, observedMinutes: 10, complete: true }
    });
  });

  it.each([
    ["complete with matching events", "00:00", "00:01", 12, undefined, 1, true, 3, false],
    ["complete with observed zero", "01:00", "01:10", 12, undefined, 10, true, 0, false],
    ["entirely missing", "00:45", "01:00", 12, undefined, 0, false, 0, false],
    ["partial with zero matches", "00:55", "01:05", 12, undefined, 5, false, 0, false],
    ["complete with a filter excluding all events", "00:00", "00:04", 12, "application-timeout", 4, true, 0, false],
    ["complete with a limit reached early", "00:00", "00:10", 1, "report", 10, true, 1, true],
    ["partially observed with a limit reached early", "00:40", "01:05", 1, "report", 10, false, 1, true]
  ] as const)("reports log coverage for %s", async (_case, start, end, limit, category, observed, complete, count, truncated) => {
    const scope = context("cloudwatch:logs", "archive", "us-west-2");
    const window = from(start, end);
    const request = { window, limit, category };
    const result = LambdaLogsPayloadDto.parse(await provider.logs(scope, request));
    expect(result.coverage).toEqual({
      expectedMinutes: (Date.parse(window.end) - Date.parse(window.start)) / 60_000, observedMinutes: observed, complete
    });
    expect(result.events).toHaveLength(count);
    expect(result.truncated).toBe(truncated);
    expect(await provider.logs(scope, request)).toEqual(result);
  });

  it.each([
    ["observed zero", "01:00", "01:10", 10, true, [null, null]],
    ["missing", "00:50", "01:00", 0, false, [null, null]],
    ["partial", "00:40", "00:50", 5, false, [expect.any(Number), null]]
  ] as const)("preserves %s duration observations", async (_case, start, end, observedMinutes, complete, values) => {
    const scope = context("cloudwatch:metrics", "archive", "us-west-2");
    const request = { ...query, window: from(start, end) };
    const payload = await provider.metrics(scope, request);
    const { summary, datapoints } = LambdaMetricsV2OutputDto.parse({
      ...request, ...payload, synthetic: true, dataset: "synthetic-lambda-v1", observedAt,
      tool: { id: "lambda-metrics", version: 2 }, resource: scope.resource, unit: "Milliseconds"
    });
    expect(summary).toMatchObject({ expectedMinutes: 10, observedMinutes, complete });
    expect(datapoints.map(row => row.value)).toEqual(values);
    expect(summary.value === null).toBe(summary.invocations === 0);
  });

  it("supplies per-resource configuration, explicit gaps and a time-correlated fixture change", async () => {
    const archive = LambdaConfigPayloadDto.parse(await provider.configuration(context("lambda:configuration", "archive", "us-west-2")));
    expect(archive).toMatchObject({ memoryMb: 1536, runtime: null, architecture: null, ephemeralStorageMb: null, lastModified: null });
    const checkout = context("lambda:configuration");
    const earlier = await provider.configuration({ ...checkout, observedAt: "2026-01-01T01:01:00.000Z" });
    expect(earlier).toMatchObject({ memoryMb: 768, lastModified: "2026-01-01T01:00:00.000Z" });
    expect(await provider.configuration(checkout)).toMatchObject({ memoryMb: 512 });
    expect(JSON.stringify(earlier)).not.toMatch(/environment|executionRole|secret/i);
  });
});
