import { describe, expect, it, vi } from "vitest";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { LambdaListOutputDto } from "@agentcontext/contracts/lambda-tools";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { canonicalJson, sha256, type ModelRequest, type ModelJsonObject, type ProviderModelOutcome } from "@agentcontext/domain";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";
import { investigationDecision } from "./scripted-investigation";

type Env = Awaited<ReturnType<typeof fixture>>;
const read = async (f: Env) => InvestigationReportDto.parse(await f.state.executionService.getResult(f.actor, workspace, f.record.id));
const records = (f: Env) => f.state.executionRepository.toolInvocations.listInvocations(f.scope);
const incident = { start: "2025-12-31T23:10:00.000Z", end: "2025-12-31T23:25:00.000Z" };
const baseline = { start: "2025-12-31T22:10:00.000Z", end: "2025-12-31T22:25:00.000Z" };
const duration = { question: "Why has checkout duration increased?", incident, baseline };
const finish = { kind: "structured", value: { action: "synthesize" } } as const;
const propose = (id: string, name: string, args: ModelJsonObject, version = 2) => ({ id, tool: { id: name, version }, arguments: args });
const inventory = propose("discover-eligible", "lambda-list", {});
function target(request: ModelRequest) {
  const result = request.messages.find(m => m.role === "tool" && m.toolCallId === inventory.id);
  if (result?.role !== "tool") throw new Error("Missing inventory result");
  const resource = LambdaListOutputDto.parse(result.value).functions.find(r => r.resource.name === "checkout")!.resource;
  return { resourceId: resource.resourceId, region: resource.region };
}

describe("bounded timeframes in the compiled investigator", () => {
  it.each([
    ["", 15], ["in the last 15 minutes", 15], ["over the past thirty minutes", 30],
    ["in the last hour", 60], ["in the last 60 minutes", 60], ["over the last two hours", 120],
    ["over the last 2 hrs", 120], ["for half an hour", 30], ["over the last 30m", 30]
  ] as const)("uses %s for live graph requests, report and charts (%d minutes)", async (expression, minutes) => {
    const data = new SyntheticLambdaData(), metric = vi.spyOn(data, "metrics");
    const f = await fixture({ investigation: { question: "Compare checkout duration " + expression }, normalEntry: true,
      lambdaData: data, configure: async (_, advance) => advance(172000) });
    await f.process();
    const report = await read(f);
    const anchor = Date.parse(f.record.createdAt);
    const end = Math.floor(anchor / 300000) * 300000;
    const start = end - minutes * 60000;
    const expected = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    const comparison = { start: new Date(start - minutes * 60000).toISOString(), end: expected.start };
    expect(report.incident).toEqual(expected);
    expect(report.baseline).toEqual(comparison);
    expect(metric.mock.calls.map(([, q]) => q.window)).toEqual([expected, comparison]);
    expect(report.charts.map(c => c.window)).toEqual([expected, comparison]);
    for (const c of report.charts) {
      expect(Date.parse(c.window.end)).toBeLessThanOrEqual(anchor);
      expect(c.points.length * c.periodSeconds).toBe(minutes * 60);
      expect(c.points.length).toBeLessThanOrEqual(24);
      expect(Date.parse(c.window.start) % (c.periodSeconds * 1000)).toBe(0);
    }
  });
  it.each(["over the last three hours", "over 121 minutes", "yesterday", "since noon", "in the last few minutes",
    "in the last 15 minutes or the past hour", "over the last 30 to 60 minutes", "over the last 30\u201360 minutes", "over 29 minutes"])(
    "clarifies %s before issuing a tool", async phrase => {
      const f = await fixture({ investigation: { question: "Compare checkout duration " + phrase }, normalEntry: true });
      await f.process();
      expect(await read(f)).toMatchObject({ status: "clarification", incident: null, baseline: null, charts: [] });
      expect(await records(f)).toEqual([]);
    });
  it("requires agreement with a structured incident including both endpoints", async () => {
    const question = "Compare checkout duration over the last 15 minutes";
    for (const [window, agrees] of [[incident, false],
      [{ start: "2025-12-31T23:45:00.000Z", end: "2026-01-01T00:00:00.000Z" }, true]] as const) {
      const f = await fixture({ investigation: { question, incident: window, baseline }, normalEntry: true });
      await f.process();
      const report = await read(f);
      expect(report.status === "clarification").toBe(!agrees);
      expect(report.incident).toEqual(agrees ? window : null);
      expect(report.baseline).toEqual(agrees ? baseline : null);
    }
  });
});

describe("historical observations and current settings", () => {
  it("compares a measured peak with current reserved concurrency and preserves the missing configuration history", async () => {
    const provider = new SyntheticLambdaData();
    const modified = "2025-12-31T23:50:00.000Z";
    const f = await fixture({ investigation: { question: "Why was archive throttling?", incident }, normalEntry: true,
      lambdaData: { metrics: provider.metrics.bind(provider), logs: provider.logs.bind(provider), configuration: async context => ({
        ...await provider.configuration(context), lastModified: modified, memoryMb: 2048, timeoutSeconds: 75, runtime: "nodejs22.x"
      }) } });
    await f.process();
    const report = await read(f);
    expect(report.status).toBe("partial");
    const historical = report.charts.find(c => c.metric === "Throttles")!;
    expect(historical.window).toEqual(incident);
    expect(report.observations.some(o => o.evidence.includes("incident0") && o.text.includes("Throttles Sum"))).toBe(true);
    const configurationFact = report.observations.find(o => o.evidence.includes("config0"))!.text;
    for (const field of [f.record.createdAt, "2048 MB", "75 s timeout", "nodejs22.x", modified]) expect(configurationFact).toContain(field);
    expect(report.observations.some(o => o.text.includes("after the incident interval ended"))).toBe(true);
    expect(report.hypotheses).toHaveLength(1);
    const hypothesis = report.hypotheses[0]!;
    expect(hypothesis.evidence).toEqual(["incident0", "concurrency0", "config0"]);
    expect(hypothesis.text).toContain("If that limit applied during the incident");
    expect(report.evidenceGaps.join(" ")).toContain("do not establish previous values");
    expect(report.observations.map(fact => fact.text).join(" ")).not.toMatch(/caused|previous limit was|reached its configured|changed from/i);
  });
  it("can answer a current configuration question without asserting a historical change", async () => {
    const f = await fixture({ investigation: { question: "What is the current runtime, memory and timeout configuration of checkout?" }, normalEntry: true });
    await f.process();
    const report = await read(f);
    expect(report.status).toBe("observed");
    expect(report.observations).toHaveLength(1);
    expect(report.observations[0]?.text).toContain("configuration at " + f.record.createdAt);
    expect(report.hypotheses).toEqual([]);
    expect(report.charts).toEqual([]);
  });
});

it("replays the exact model fingerprint and anchored timeframe across a five-minute boundary", async () => {
  const hold = latch(), release = latch();
  let committed = 0;
  const f = await fixture({ investigation: { question: "Compare checkout duration over the last hour" },
    configure: async (_, advance) => advance(299950), script: investigationDecision, barrier: async stage => {
      if (stage === "after-model-commit" && ++committed === 2) { hold.open(); await release.wait; }
    } });
  const work = f.process();
  await Promise.race([hold.wait, work.then(() => { throw new Error("Worker exited before the second model commit"); })]);
  try {
    const frame = [...f.requests[1]!.messages].reverse().find(m => m.role === "system");
    if (frame?.role !== "system") throw new Error("Missing trusted observation frame");
    expect(JSON.parse(frame.text).observation).toMatchObject({ valid: true, periodSeconds: 300,
      incident: { start: "2025-12-31T23:00:00.000Z", end: "2026-01-01T00:00:00.000Z" } });
    const fingerprint = await sha256(canonicalJson(JSON.parse(JSON.stringify(f.requests[1]))));
    const access = await f.runs[0]!.graphAccess();
    expect(access.modelOutcome("turn-2", fingerprint)?.outcome.kind).toBe("tool-calls");
    expect(() => access.modelOutcome("turn-2", "0".repeat(64))).toThrow();
    f.expire();
    await f.replace();
  } finally { release.open(); await work; }
  const report = await read(f);
  expect(f.requests.filter(r => r.modelCallId === "turn-2")).toHaveLength(1);
  expect(report.incident).toEqual({ start: "2025-12-31T23:00:00.000Z", end: "2026-01-01T00:00:00.000Z" });
  expect(report.baseline?.end).toBe(report.incident?.start);
  expect(report.charts.map(c => c.window)).toEqual([report.incident, report.baseline]);
  expect((await records(f)).every(i => i.attempts.length === 1)).toBe(true);
  expect((await f.inspect())?.budget.tokens.consumed).toBe(f.requests.length * 10);
});

function alternative(request: ModelRequest): ProviderModelOutcome {
  if (request.modelCallId === "turn-1") return { kind: "tool-calls", calls: [inventory] };
  if (request.modelCallId === "turn-4") return finish;
  const resource = target(request);
  const metric = (id: string, name: string, window: typeof incident) => propose(id, "lambda-metrics", {
    ...resource, window, periodSeconds: 60, metric: name, statistic: name === "Duration" ? "p95" : "Sum"
  });
  // Collect an optional denominator and a baseline first, then the incident p95.
  return { kind: "tool-calls", calls: request.modelCallId === "turn-2" ? [
    metric("extra-context", "Invocations", incident), metric("earlier", "Duration", baseline)
  ] : [metric("later", "Duration", incident), propose("configuration", "lambda-config", resource)] };
}

describe("independent evidence policy and recovered model outcomes", () => {
  it("accepts an alternative sequence with opaque proposal IDs and an optional metric", async () => {
    const f = await fixture({ investigation: duration, script: alternative });
    await f.process();
    const r = await read(f);
    expect(r.evidence.map(e => e.id)).toEqual(["inventory", "denominator0", "baseline0", "incident0", "config0"]);
    expect(r.charts.map(c => c.metric)).toEqual(["Invocations", "Duration", "Duration"]);
    const [delta] = r.comparisons;
    expect(delta?.change).toBeGreaterThan(0);
    expect(delta?.change).toBe(delta!.incident - delta!.baseline);
    expect(delta?.evidence).toEqual(["baseline0", "incident0"]);
    expect(r.hypotheses).toEqual([]);
    const invocations = await records(f);
    expect(r.evidence.every(e => invocations.some(i => i.invocationId === e.invocationId && i.status === "succeeded" &&
      i.attempts.some(a => a.attemptId === e.attemptId)))).toBe(true);
  });

  it.each(["undeclared tool", "wrong version", "wrong resource", "wrong window", "wrong objective", "unrelated search", "duplicate role", "reused proposal id", "fabricated reference"] as const)(
    "rejects %s without exposing a report", async fault => {
      const f = await fixture({ investigation: duration, script: request => {
        if (request.modelCallId === "turn-1") return { kind: "tool-calls", calls: [inventory] };
        const resource = target(request);
        const metric = propose("observe", "lambda-metrics", { ...resource, window: incident, periodSeconds: 60, metric: "Duration", statistic: "p95" });
        switch (fault) {
          case "undeclared tool": return { kind: "tool-calls", calls: [propose("x", "invoke-lambda", {})] };
          case "wrong version": return { kind: "tool-calls", calls: [propose("x", "lambda-metrics", metric.arguments, 1)] };
          case "wrong resource": return { kind: "tool-calls", calls: [propose("x", "lambda-config", {
            resourceId: "arn:aws:lambda:us-west-2:000000000000:function:archive", region: "us-west-2" })] };
          case "wrong window": return { kind: "tool-calls", calls: [{ ...metric, arguments: { ...metric.arguments,
            window: { start: "2025-12-31T23:05:00.000Z", end: "2025-12-31T23:20:00.000Z" } } }] };
          case "wrong objective": return { kind: "tool-calls", calls: [{ ...metric, arguments: { ...metric.arguments, metric: "Throttles", statistic: "Sum" } }] };
          case "unrelated search": return { kind: "tool-calls", calls: [propose("lookup", "search-published", { query: "checkout cafeteria hours" })] };
          case "duplicate role": return { kind: "tool-calls", calls: [metric, { ...metric, id: "other-id" }] };
          case "reused proposal id": return { kind: "tool-calls", calls: [{ ...metric, id: inventory.id }] };
          case "fabricated reference": return { kind: "structured", value: { action: "synthesize", evidence: ["unrecorded"] } };
        }
      } });
      await f.process();
      expect((await f.inspect())?.status).toBe("failed");
      expect(await records(f)).toHaveLength(1);
      await expect(read(f)).rejects.toThrow();
    });

  it("refuses an unrelated successful invocation at final evidence lookup", async () => {
    let turns = 0;
    const f = await fixture({ investigation: duration, script: alternative, barrier: async stage => {
      if (stage === "after-model-commit" && ++turns === 4) {
        const ledger = f.runs[0]!.toolLedger, lookup = ledger.recordedIntent.bind(ledger);
        vi.spyOn(ledger, "recordedIntent").mockImplementation(occ => lookup(occ.occurrence === "turn-3" && occ.ordinal === 0 ?
          { ...occ, occurrence: "turn-2", ordinal: 1 } : occ));
      }
    } });
    await f.process();
    expect((await records(f)).filter(i => i.status === "succeeded")).toHaveLength(5);
    expect((await f.inspect())?.terminalOutcome).toMatchObject({ status: "failed", code: "INVALID_GRAPH_STATE" });
    await expect(read(f)).rejects.toThrow();
  });
  it("rejects tool access revoked after the model selected its declaration", async () => {
    let revoked = false;
    const f = await fixture({ investigation: duration, script: alternative, barrier: async point => {
      if (point === "after-model-commit" && !revoked) {
        revoked = true;
        await f.state.resourceGrants.add(owner, workspace, { resourceType: "tool", resourceId: "lambda-list",
          actions: ["tool:execute"], effect: "deny", subjectType: "user", subjectId: owner.principalId, expiresAt: null });
      }
    } });
    await f.process();
    expect(revoked).toBe(true);
    expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "AUTHORIZATION_REVOKED" });
    expect(await records(f)).toEqual([]);
    await expect(read(f)).rejects.toThrow();
  });
  it("uses the current model allowance and the actual provider exposure", async () => {
    for (const total of [2, 6]) {
      const f = await fixture({ investigation: { question: "Inspect checkout configuration" },
        limits: { maxTotalTokens: total, maxCostUsdMicros: total },
        modelUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsdMicros: 1, provenance: "scripted" },
        modelExposure: { maxInputTokens: 1, maxBaseCostUsdMicros: 0, maxOutputTokenCostUsdMicros: 1 },
        script: request => request.modelCallId === "turn-1" ? { kind: "tool-calls", calls: [inventory] } :
          request.modelCallId === "turn-2" ? { kind: "tool-calls", calls: [propose("config", "lambda-config", target(request))] } : finish });
      await f.process();
      expect((await f.inspect())?.budget.tokens.consumed).toBe(total);
      if (total === 2) {
        expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "MODEL_BUDGET_EXHAUSTED" });
        expect(await records(f)).toEqual([]);
      } else expect((await read(f)).status).toBe("observed");
    }
  });
  it.each(["graph steps", "replan rounds"])("bounds otherwise relevant extra work by %s", async bound => {
    const f = await fixture({ investigation: duration, limits: { maxSteps: bound === "graph steps" ? 6 : 12 }, script: request => {
      if (request.modelCallId === "turn-1") return { kind: "tool-calls", calls: [inventory] };
      const resource = target(request);
      const evidence = request.modelCallId === "turn-2" ? propose("settings", "lambda-config", resource) :
        request.modelCallId === "turn-3" ? propose("events", "lambda-logs", { ...resource, window: incident, limit: 2, category: "initialization" }, 1) :
        propose("guidance", "search-published", { query: "checkout duration runbook" });
      return { kind: "tool-calls", calls: [evidence] };
    } });
    await f.process();
    expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "INVALID_TOOL_RESPONSE" });
    expect((await records(f)).length).toBe(bound === "graph steps" ? 1 : 3);
    await expect(read(f)).rejects.toThrow();
  });
  it("rejects an otherwise valid batch exceeding the remaining logical allowance", async () => {
    const f = await fixture({ investigation: duration, limits: { maxToolInvocations: 2 }, script: alternative });
    await f.process();
    expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_BUDGET_EXHAUSTED" });
    expect(await records(f)).toHaveLength(1);
  });
});
