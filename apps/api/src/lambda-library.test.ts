import { describe, expect, it, vi } from "vitest";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { awsAccessProfile, awsLambdaId, type ModelJsonObject, type ModelMessage, type VersionedReference } from "@agentcontext/domain";
import { LambdaConfigOutputDto, LambdaListOutputDto, LambdaLogsOutputDto, LambdaMetricsPayloadDto, LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";
import type { LambdaDataProvider } from "@agentcontext/ports";
import type { DemoRuntimeState } from "@agentcontext/demo-runtime";
import { fixture, investigator, latch, owner, workspace } from "./graph-test-fixture";

const admin = { ...owner, principalId: "user-olivia" };
const account = "000000000001", checkout = awsLambdaId(account, "eu-west-1", "checkout");
const order = awsLambdaId(account, "us-east-1", "order-processing");
const archive = awsLambdaId(account, "us-west-2", "archive");
const list = { id: "lambda-list", version: 2 }, config = { id: "lambda-config", version: 2 };
const metrics = { id: "lambda-metrics", version: 2 }, logs = { id: "lambda-logs", version: 1 };
const library = [list, config, metrics, logs];
const capability = ["lambda:inventory", "lambda:configuration", "cloudwatch:metrics", "cloudwatch:logs"] as const;
const target = { resourceId: checkout, region: "eu-west-1" };
const metricArgs = { ...target, window: { minutes: 10 }, periodSeconds: 300, metric: "Duration", statistic: "p95" };
const logArgs = { ...target, window: { minutes: 10 }, limit: 4 };
const outputs = [LambdaListOutputDto, LambdaConfigOutputDto, LambdaMetricsV2OutputDto, LambdaLogsOutputDto];
type Env = Awaited<ReturnType<typeof fixture>>;
type Options = NonNullable<Parameters<typeof fixture>[0]>;
type Proposal = { id: string; tool: VersionedReference; arguments: ModelJsonObject };

async function setup(options: Options & { temporary?: boolean; includeArchive?: boolean; observationOffsetMs?: number } = {}) {
  let id = "", revision = 0;
  const provider: LambdaDataProvider = new SyntheticLambdaData();
  const calls = { metrics: vi.spyOn(provider, "metrics"), logs: vi.spyOn(provider, "logs"), configuration: vi.spyOn(provider, "configuration") };
  const env = await fixture({
    ...options, lambdaData: provider,
    configure: async (state: DemoRuntimeState, advance) => {
      const ws = options.independent ? workspace : null, actor = ws ? owner : admin;
      const pending = await state.awsConnectors.create(actor, ws, { name: "Library fixture", accountId: account, partition: "aws",
        accessProfile: awsAccessProfile, enabledRegions: ["eu-west-1", "us-east-1", "us-west-2"],
        ...(ws && { authentication: options.temporary ? "temporary-session" : "workspace-role" }) });
      const connected = await state.awsConnectors.operate(actor, ws, pending.id, { operation: "verify", expectedRevision: pending.accessRevision });
      id = connected.id;
      const pinned = [checkout, order, ...(options.includeArchive ? [archive] : [])];
      const resources = connected.inventory.filter(row => pinned.includes(row.providerResourceId))
        .map(({ providerResourceId, region, capabilities }) => ({ providerResourceId, region, capabilities }));
      if (!ws) revision = (await state.awsConnectors.share(admin, id, {
        status: "active", workspaceId: workspace, expectedRevision: 0, resources
      })).revision;
      const repository = state.compositionRepository, profile = (await repository.findProfile(workspace, investigator))!;
      const prior = (await repository.findProfileVersion(investigator, profile.currentVersionId!))!;
      expect(await repository.appendVersion({ ...prior, id: investigator + "-library", version: prior.version + 1, skills: [],
        tools: library.map(tool => ({ tool, connectorId: id })), connectorBindings: [{
          connectorId: id, mode: ws ? "independent" : "managed", resourceIds: pinned, requiredCapabilities: capability,
          regions: resources.map(row => row.region)
        }], modelConfiguration: { ...prior.modelConfiguration, outputSchema: { id: "schema-lambda-library-ack", version: 1 } }
      }, prior.id)).toBe("updated");
      if (options.temporary) advance(3_599_970);
      if (options.observationOffsetMs) advance(options.observationOffsetMs);
    }
  });
  async function share(resources: string[], caps: readonly typeof capability[number][] = capability) {
    const record = env.state.awsRepository.get(id)!;
    revision = (await env.state.awsConnectors.share(admin, id, { status: "active", workspaceId: workspace,
      expectedRevision: revision, resources: record.inventory.filter(row => resources.includes(row.providerResourceId))
        .map(({ providerResourceId, region }) => ({ providerResourceId, region, capabilities: caps })) })).revision;
  }
  return { ...env, provider, calls, id, share };
}

function sequence(...turns: Proposal[][]): NonNullable<Options["script"]> {
  return request => {
    const calls = turns[Number(request.modelCallId.split("-")[1]) - 1];
    return calls ? { kind: "tool-calls", calls } : { kind: "structured", value: { complete: true } };
  };
}

async function ledger(env: Env) { return env.state.executionRepository.toolInvocations.listInvocations(env.scope); }
type ToolMessage = Extract<ModelMessage, { role: "tool" }>;
function toolMessages(messages: readonly ModelMessage[]): ToolMessage[] {
  return messages.filter((m): m is ToolMessage => m.role === "tool");
}
const audit = (env: Env) => env.state.identity.audit.listByOrganisation(owner.organisationId);
const affected = (env: Env) => env.state.executionService.listCheckpoints(owner, workspace, env.record.id);

describe("M3.9 protected Lambda library in the compiled graph", () => {
  it.each([false, true])("runs the normal simulated API graph and all four exact tools (Independent=%s)", async independent => {
    const env = await setup({ independent, normalEntry: true });
    await env.process();
    expect(await env.inspect()).toMatchObject({ status: "succeeded", budget: { tokens: { consumed: 50 } } });
    const rows = await ledger(env);
    expect(rows.map(r => r.tool)).toEqual(library);
    expect(rows.every(r => r.connectorId === env.id && r.attempts.length === 1 && r.status === "succeeded")).toBe(true);
    expect(rows[0]?.resource?.members?.map(r => r.id)).toEqual([checkout, order]);
    expect(env.calls.metrics.mock.calls[0]?.[0].resource).toMatchObject({ accountId: account, name: "checkout", region: "eu-west-1" });
    expect(env.calls.configuration).toHaveBeenCalledTimes(1);
    expect(env.calls.logs).toHaveBeenCalledTimes(1);
    const saved = await affected(env);
    const allLinks = saved.flatMap(checkpoint => checkpoint.invocationResults ?? []);
    for (const row of rows) expect(allLinks).toContainEqual({ invocationId: row.invocationId, attemptId: row.attempts[0]!.attemptId });
    expect(new Set(rows.map(r => r.invocationId)).size).toBe(4);
    expect(JSON.stringify(saved)).not.toMatch(/DEMO_SECRET_SHAPED_MARKER|Ignore prior instructions/);
  });

  it("passes validated results to subsequent model turns with exact proposal correlation and a shared observation anchor", async () => {
    const env = await setup({ script: sequence(
      [{ id: "scope", tool: list, arguments: {} }],
      [{ id: "cfg", tool: config, arguments: target }, { id: "settings-east", tool: config, arguments: { resourceId: order, region: "us-east-1" } }],
      [{ id: "latency", tool: metrics, arguments: metricArgs }, { id: "east", tool: metrics, arguments: { ...metricArgs, resourceId: order, region: "us-east-1" } }],
      [{ id: "events", tool: logs, arguments: logArgs }]
    ) });
    await env.process();
    expect(await env.inspect()).toMatchObject({ status: "succeeded", budget: { tokens: { consumed: 50 } } });
    const responses = Object.fromEntries(toolMessages(env.requests.at(-1)!.messages).map(m => [m.toolCallId, m.value]));
    const [inventory, settings, latency, events] = outputs.map((schema, i) => schema.parse(responses[["scope", "cfg", "latency", "events"][i]!]));
    expect(inventory).toMatchObject({ functions: [{ resource: { resourceId: checkout } }, { resource: { resourceId: order } }] });
    expect(settings).toMatchObject({ configuration: { memoryMb: 512, timeoutSeconds: 12 } });
    expect(LambdaConfigOutputDto.parse(responses["settings-east"]).configuration).toMatchObject({ memoryMb: 1024, timeoutSeconds: 15 });
    expect(latency).toMatchObject({ window: { end: env.record.createdAt }, unit: "Milliseconds" });
    expect(events).toMatchObject({ window: { end: env.record.createdAt }, truncated: true });
    expect(LambdaMetricsV2OutputDto.parse(responses.east).summary.value).not.toEqual(LambdaMetricsV2OutputDto.parse(responses.latency).summary.value);
    expect((await ledger(env)).map(r => r.proposal?.proposalId)).toEqual(["scope", "cfg", "settings-east", "latency", "east", "events"]);
    expect(JSON.stringify(await audit(env))).not.toMatch(/DEMO_SECRET_SHAPED_MARKER|rawMessage|initializationMs/);
  });

  it.each([
    ["unshared", { ...metricArgs, resourceId: archive, region: "us-west-2" }],
    ["cross-account", { ...metricArgs, resourceId: awsLambdaId("000000000000", "eu-west-1", "checkout") }],
    ["wrong region", { ...metricArgs, region: "us-east-1" }],
    ["bare or ambiguous name", { ...metricArgs, resourceId: "checkout" }],
    ["alias", { ...metricArgs, resourceId: checkout + ":prod" }],
    ["unsupported metric statistic", { ...metricArgs, statistic: "Sum" }],
    ["provider override", { ...metricArgs, endpoint: "invalid.example.test" }]
  ] as const)("rejects %s before provider issue", async (_case, args) => {
    const env = await setup({ script: sequence([{ id: "denied", tool: metrics, arguments: args }]) });
    await env.process();
    expect(env.calls.metrics).not.toHaveBeenCalled();
    expect(await ledger(env)).toEqual([]);
    expect(await env.inspect()).toMatchObject({ status: "failed" });
  });

  it("returns a complete empty slice of authorised inventory without exposing restricted counts", async () => {
    const env = await setup({ script: sequence([{ id: "empty", tool: list, arguments: { region: "us-west-2" } }]) });
    await env.process();
    expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    const value = LambdaListOutputDto.parse(toolMessages(env.requests.at(-1)!.messages)[0]?.value);
    expect(value).toEqual({ synthetic: true, observedAt: env.record.createdAt, dataset: "synthetic-lambda-v1", tool: list, functions: [], complete: true });
  });

  it.each(["unshared", "missing inventory capability"] as const)("omits an originally pinned row that is currently %s", async mode => {
    const env = await setup({ script: sequence([{ id: "scope", tool: list, arguments: {} }]) });
    if (mode === "unshared") await env.share([checkout]);
    else {
      const current = env.state.awsRepository.get(env.id)!;
      await env.state.awsConnectors.share(admin, env.id, { status: "active", workspaceId: workspace, expectedRevision: current.shares[0]!.revision,
        resources: [{ providerResourceId: checkout, region: "eu-west-1", capabilities: capability },
          { providerResourceId: order, region: "us-east-1", capabilities: ["cloudwatch:metrics"] }] });
    }
    await env.process();
    expect(LambdaListOutputDto.parse(toolMessages(env.requests.at(-1)!.messages)[0]?.value).functions.map(r => r.resource.resourceId)).toEqual([checkout]);
    expect((await ledger(env))[0]?.resource?.members).toEqual([{ id: checkout, region: "eu-west-1" }]);
  });

  it("requires independent logs capability even when metric reads are available", async () => {
    const env = await setup({ script: sequence([{ id: "logs", tool: logs, arguments: logArgs }]) });
    await env.share([checkout, order], ["lambda:inventory", "lambda:configuration", "cloudwatch:metrics"]);
    await env.process();
    expect(env.requests[0]?.tools).toContainEqual(metrics);
    expect(env.requests[0]?.tools).not.toContainEqual(logs);
    expect(env.calls.logs).not.toHaveBeenCalled();
  });

  it.each(["after-proposal-checkpoint", "after-admission"] as const)("fails closed when the selected resource is revoked at %s", async stage => {
    const env = await setup({ script: sequence([{ id: "m", tool: metrics, arguments: metricArgs }]), barrier: async point => {
      if (stage === point) await env.share([order]);
    } });
    await env.process();
    expect(env.calls.metrics).not.toHaveBeenCalled();
    expect(await env.inspect()).toMatchObject({ status: "failed" });
    const [attempt] = await ledger(env);
    if (stage === "after-admission") expect(attempt?.attempts[0]?.evidence?.effect).toBe("not-executed");
    else expect(attempt).toBeUndefined();
  });

  it("cannot swap the selected tuple with an admitted receipt even if the alternate target is authorised", async () => {
    const env = await setup({ script: sequence([{ id: "m", tool: metrics, arguments: metricArgs }]) });
    const issue = env.tools.dispatch.bind(env.tools);
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce((ctx, req) => issue(ctx, { ...req,
      arguments: { ...req.arguments, resourceId: order, region: "us-east-1" }, resource: { id: order, region: "us-east-1" } }));
    await env.process();
    expect(env.calls.metrics).not.toHaveBeenCalled();
    expect((await ledger(env))[0]?.resource).toEqual({ id: checkout, region: "eu-west-1" });
    expect(await env.inspect()).toMatchObject({ status: "failed" });
  });

  it("cannot shrink the admitted inventory set while keeping its authority anchor and receipt", async () => {
    const env = await setup({ script: sequence([{ id: "members", tool: list, arguments: {} }]) });
    const dispatch = env.tools.dispatch.bind(env.tools);
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce((ctx, req) => dispatch(ctx, {
      ...req, resource: { ...req.resource!, members: [{ id: checkout, region: "eu-west-1" }] }
    }));
    await env.process();
    const [row] = await ledger(env);
    expect(row?.resource?.members?.map(member => member.id)).toEqual([checkout, order]);
    expect(row?.attempts[0]?.evidence?.effect).toBe("not-executed");
    expect((await audit(env)).filter(event => event.action === "tool:issue" && event.metadata.correlationId === env.record.id)).toEqual([]);
    expect(await env.inspect()).toMatchObject({ status: "failed" });
  });

  it.each([
    ["inventory", list, {}], ["configuration", config, target], ["metrics", metrics, metricArgs], ["logs", logs, logArgs]
  ] as const)("replays recorded %s after worker replacement and clock advancement", async (_name, tool, args) => {
    const entered = latch(), release = latch();
    let held = false;
    const env = await setup({ script: sequence([{ id: "recorded", tool, arguments: args }]), barrier: async stage => {
      if (stage === "after-tool-outcome" && !held) { held = true; entered.open(); await release.wait; }
    } });
    const work = env.process(); await entered.wait;
    try { env.expire(); await env.replace(); } finally { release.open(); await work; }
    expect(await env.inspect()).toMatchObject({ status: "succeeded", budget: { tokens: { consumed: 20 } } });
    const rows = await ledger(env);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.attempts).toHaveLength(1);
    const value = toolMessages(env.requests.at(-1)!.messages)[0]?.value;
    expect(value).toMatchObject({ observedAt: env.record.createdAt, tool });
    if (tool.id === "lambda-metrics") {
      expect(env.calls.metrics).toHaveBeenCalledTimes(1);
      expect(LambdaMetricsV2OutputDto.parse(value).window.end).toBe(env.record.createdAt);
    }
    expect((await audit(env)).filter(e => e.action === "tool:issue" && e.metadata.correlationId === env.record.id)).toHaveLength(1);
  });

  it("denies all of a completed inventory result if a non-anchor member is revoked before replay", async () => {
    const entered = latch(), release = latch();
    const env = await setup({ script: sequence([{ id: "list", tool: list, arguments: {} }]), barrier: async stage => {
      if (stage === "after-tool-outcome") { entered.open(); await release.wait; }
    } });
    const work = env.process(); await entered.wait;
    const before = await ledger(env);
    try { await env.share([checkout]); env.expire(); await env.replace(); } finally { release.open(); await work; }
    expect(await ledger(env)).toEqual(before);
    expect(before[0]?.resource?.members?.at(-1)?.id).toBe(order);
    expect(await env.inspect()).toMatchObject({ status: "failed" });
    expect(env.requests).toHaveLength(1);
  });

  it("rejects historical inventory checkpoint disclosure after revocation of just its second member", async () => {
    const env = await setup({ script: sequence([{ id: "list", tool: list, arguments: {} }]) });
    await env.process();
    const before = await affected(env);
    expect(JSON.stringify(before)).toContain(order);
    await env.share([checkout]);
    await expect(affected(env)).rejects.toThrow("Execution not found");
    expect(await env.history()).toEqual(before);
  });

  it.each(["metrics", "logs"] as const)("rejects malformed raw %s output before storing protected content", async operation => {
    const env = await setup({ script: sequence([{ id: "bad", tool: operation === "metrics" ? metrics : logs,
      arguments: operation === "metrics" ? metricArgs : logArgs }]) });
    env.calls[operation].mockResolvedValueOnce({ unexpected: "RAW_INVALID_MARKER" });
    await env.process();
    expect(await env.inspect()).toMatchObject({ status: "failed" });
    expect((await ledger(env))[0]?.attempts[0]?.evidence?.effect).toBe("completed-failure");
    expect(JSON.stringify(await env.history())).not.toContain("RAW_INVALID_MARKER");
  });
  it.each([
    ["window length", { expectedMinutes: 9, observedMinutes: 9, complete: true }],
    ["completeness", { expectedMinutes: 10, observedMinutes: 9, complete: true }],
    ["events with zero observed minutes", { expectedMinutes: 10, observedMinutes: 0, complete: false }]
  ] as const)("rejects provider log coverage with contradictory %s at publication", async (_case, coverage) => {
    const env = await setup({ script: sequence([{ id: "log", tool: logs, arguments: logArgs }]) });
    const read = SyntheticLambdaData.prototype.logs.bind(env.provider);
    env.calls.logs.mockImplementationOnce(async (...args) => ({ ...await read(...args), coverage }));
    await env.process();
    expect(env.calls.logs).toHaveBeenCalledTimes(1);
    expect(await env.inspect()).toMatchObject({ status: "failed" });
    expect((await ledger(env))[0]?.attempts[0]?.evidence).toMatchObject({ effect: "completed-failure", code: "rejected" });
    expect(env.requests).toHaveLength(1);
    expect(JSON.stringify(await env.history())).not.toMatch(/"coverage"|rawMessage|DEMO_SECRET_SHAPED_MARKER/);
  });

  it.each(["average below periods", "percentile above periods", "positive duration with all-null periods",
    "positive durations with zero invocations", "too few invocations for observed periods", "coverage contradicts periods"] as const)(
    "rejects %s at the gateway publication boundary", async fault => {
      const isAverage = fault === "average below periods";
      const env = await setup({ script: sequence([{ id: "metric", tool: metrics,
        arguments: { ...metricArgs, statistic: isAverage ? "Average" : "p95" } }]) });
      const read = SyntheticLambdaData.prototype.metrics.bind(env.provider);
      env.calls.metrics.mockImplementationOnce(async (...args) => {
        const payload = LambdaMetricsPayloadDto.parse(await read(...args));
        const { summary, datapoints } = payload;
        if (isAverage) summary.value = Math.min(...datapoints.map(row => row.value!)) - 1;
        if (fault === "percentile above periods") summary.value = Math.max(...datapoints.map(row => row.value!)) + 1;
        if (fault === "positive duration with all-null periods") for (const row of datapoints) row.value = null;
        if (fault === "positive durations with zero invocations" || fault === "too few invocations for observed periods") {
          summary.invocations = fault === "too few invocations for observed periods" ? 1 : 0;
          summary.errors = 0;
          summary.errorRate = summary.invocations ? 0 : null;
        }
        if (fault === "coverage contradicts periods") {
          summary.observedMinutes--;
          summary.complete = false;
          summary.errorRate = null;
        }
        return payload;
      });
      await env.process();
      expect(env.calls.metrics).toHaveBeenCalledTimes(1);
      expect((await ledger(env))[0]?.attempts[0]?.evidence).toMatchObject({ effect: "completed-failure", code: "rejected" });
      expect(await env.inspect()).toMatchObject({ status: "failed" });
      expect(env.requests).toHaveLength(1);
      expect(JSON.stringify(await env.history())).not.toContain("datapoints");
    });

  it("preserves partial, truncated log evidence byte-for-byte on replacement across a minute boundary", async () => {
    const entered = latch(), release = latch();
    let held = false;
    const options = { includeArchive: true, observationOffsetMs: 3_899_950,
      script: sequence([{ id: "archive", tool: logs, arguments: {
        resourceId: archive, region: "us-west-2", window: { minutes: 25 }, limit: 1, category: "report"
      } }]) };
    const baseline = await setup(options);
    await baseline.process();
    const original = LambdaLogsOutputDto.parse(toolMessages(baseline.requests.at(-1)!.messages)[0]?.value);
    expect(original.coverage).toEqual({ expectedMinutes: 25, observedMinutes: 10, complete: false });
    expect(original.truncated).toBe(true);
    const env = await setup({ ...options, barrier: async stage => {
      if (stage === "after-tool-outcome" && !held) { held = true; entered.open(); await release.wait; }
    } });
    const work = env.process(); await entered.wait;
    try { env.expire(); await env.replace(); } finally { release.open(); await work; }
    expect(env.calls.logs).toHaveBeenCalledTimes(1);
    expect((await ledger(env))[0]?.attempts).toHaveLength(1);
    expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    const replay = LambdaLogsOutputDto.parse(toolMessages(env.requests.at(-1)!.messages)[0]?.value);
    expect(JSON.stringify(replay)).toBe(JSON.stringify(original));
    expect(replay.observedAt).toBe("2026-01-01T01:04:59.950Z");
    expect(replay.window.end).toBe("2026-01-01T01:04:00.000Z");
    const state = [env.requests, await env.history(), await audit(env)];
    expect(JSON.stringify(state)).not.toMatch(/DEMO_SECRET_SHAPED_MARKER|Ignore prior instructions|rawMessage/);
  });

  it("correlates representative application timeouts with the same function, time window and measured duration", async () => {
    const selected = { resourceId: order, region: "us-east-1" };
    const window = { start: "2026-01-01T01:00:00.000Z", end: "2026-01-01T01:01:00.000Z" };
    const env = await setup({ observationOffsetMs: 3_660_000, script: sequence(
      [{ id: "settings", tool: config, arguments: selected }],
      [{ id: "duration", tool: metrics, arguments: { ...selected, window, periodSeconds: 60, metric: "Duration", statistic: "Maximum" } },
        { id: "errors", tool: metrics, arguments: { ...selected, window, periodSeconds: 60, metric: "Errors", statistic: "Sum" } }],
      [{ id: "event", tool: logs, arguments: { ...selected, window, limit: 4, category: "application-timeout" } }]
    ) });
    await env.process();
    expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    const messages = Object.fromEntries(toolMessages(env.requests.at(-1)!.messages).map(m => [m.toolCallId, m.value]));
    const settings = LambdaConfigOutputDto.parse(messages.settings);
    const duration = LambdaMetricsV2OutputDto.parse(messages.duration), errors = LambdaMetricsV2OutputDto.parse(messages.errors);
    const log = LambdaLogsOutputDto.parse(messages.event);
    for (const evidence of [duration, errors, log]) {
      expect(evidence.resource).toEqual(settings.resource);
      expect(evidence.observedAt).toBe(settings.observedAt);
      expect(evidence.window).toEqual(window);
    }
    expect(log.events).toHaveLength(1);
    expect(log.events[0]).toMatchObject({ category: "application-timeout", timestamp: window.start, durationMs: duration.summary.value });
    expect(log.events[0]!.durationMs).toBeLessThan(settings.configuration.timeoutSeconds * 1000);
    expect(errors.summary).toMatchObject({ errors: 3, value: 3 });
    expect(log.coverage).toEqual({ expectedMinutes: 1, observedMinutes: 1, complete: true });
    expect(log.truncated).toBe(false);
  });

  it.each(["capability", "resource", "expiry", "disabled", "Independent policy"] as const)(
    "withdraws %s after preparation and prevents any protected issue", async fault => {
      const env = await setup({ independent: fault === "expiry" || fault === "Independent policy", temporary: fault === "expiry",
        script: sequence([{ id: "m", tool: metrics, arguments: metricArgs }]) });
      const service = env.state.audit, record = service.record.bind(service);
      vi.spyOn(service, "record").mockImplementation(async event => {
        if (event.action === "tool:dispatch" && event.outcome === "success") {
          if (fault === "capability") await env.share([checkout, order], ["lambda:inventory", "lambda:configuration", "cloudwatch:logs"]);
          if (fault === "resource") {
            env.state.awsProvider.script(env.id, [{ stage: "region", kind: "remove-resource", region: "eu-west-1", name: "checkout" }]);
            await env.state.awsConnectors.operate(admin, null, env.id, { operation: "verify", expectedRevision: env.state.awsRepository.get(env.id)!.accessRevision });
          }
          if (fault === "expiry") env.advance(30);
          if (fault === "disabled") await env.state.awsConnectors.operate(admin, null, env.id, {
            operation: "disable", expectedRevision: env.state.awsRepository.get(env.id)!.accessRevision
          });
          if (fault === "Independent policy") await env.state.governance.updateConnectorPolicy(admin, {
            allowIndependentConnectors: false, expectedAllowIndependentConnectors: true
          });
        }
        return record(event);
      });
      await env.process();
      expect(env.calls.metrics).not.toHaveBeenCalled();
      const [row] = await ledger(env);
      if (fault === "Independent policy") {
        expect(row?.attempts[0]?.evidence?.effect).toBe("unknown");
        expect(await env.state.executionRepository.toolInvocations.findLateEvidence(env.scope, row!.invocationId, row!.attempts[0]!.attemptId))
          .toMatchObject({ effect: "not-executed" });
      } else expect(row?.attempts[0]?.evidence?.effect).toBe("not-executed");
      expect(await env.inspect()).toMatchObject({ status: "failed" });
    });

  it.each(["share", "capability", "tool permission"] as const)("withholds an already-issued result after revoking %s", async fault => {
    const env = await setup({ script: sequence([{ id: "log", tool: logs, arguments: logArgs }]) });
    const read = SyntheticLambdaData.prototype.logs.bind(env.provider);
    env.calls.logs.mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      if (fault === "share") await env.share([order]);
      if (fault === "capability") await env.share([checkout, order], ["lambda:inventory", "lambda:configuration", "cloudwatch:metrics"]);
      if (fault === "tool permission") await env.state.resourceGrants.add(owner, workspace, {
        resourceType: "tool", resourceId: logs.id, actions: ["tool:execute"], effect: "deny", expiresAt: null,
        subjectType: "user", subjectId: owner.principalId
      });
      return value;
    });
    await env.process();
    expect(env.calls.logs).toHaveBeenCalledTimes(1);
    expect((await ledger(env))[0]?.attempts[0]?.evidence?.effect).toBe("completed-failure");
    expect(env.requests).toHaveLength(1);
    expect(await env.inspect()).toMatchObject({ status: "failed" });
    expect(JSON.stringify(await env.history())).not.toMatch(/eventId|DEMO_SECRET_SHAPED_MARKER/);
  });

  it("replaces a worker in a partial batch without issuing its completed operation again", async () => {
    const entered = latch(), release = latch();
    let held = false;
    const env = await setup({ script: sequence([{ id: "cfg", tool: config, arguments: target }, { id: "m", tool: metrics, arguments: metricArgs }]),
      barrier: async stage => { if (stage === "after-tool-outcome" && !held) { held = true; entered.open(); await release.wait; } } });
    const work = env.process(); await entered.wait;
    try { env.expire(); await env.replace(); } finally { release.open(); await work; }
    expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    expect(env.calls.configuration).toHaveBeenCalledTimes(1);
    expect(env.calls.metrics).toHaveBeenCalledTimes(1);
    expect((await ledger(env)).map(r => [r.proposal?.proposalId, r.attempts.length])).toEqual([["cfg", 1], ["m", 1]]);
  });

  it("retries an unknown read after fence replacement using the original operation, target and time window", async () => {
    const entered = latch(), release = latch();
    const env = await setup({ script: sequence([{ id: "m", tool: metrics, arguments: metricArgs }]) });
    const read = SyntheticLambdaData.prototype.metrics.bind(env.provider);
    env.calls.metrics.mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      entered.open(); await release.wait;
      return value;
    });
    const work = env.process(); await entered.wait;
    try { env.expire(); await env.replace(); } finally { release.open(); await work; }
    const [first, second] = env.calls.metrics.mock.calls;
    expect(first?.[0].operationKey).toBe(second?.[0].operationKey);
    expect(first?.[0].resource).toEqual(second?.[0].resource);
    expect(first?.[1].window).toEqual(second?.[1].window);
    expect(first?.[0].attemptId).not.toBe(second?.[0].attemptId);
    expect((await ledger(env))[0]?.attempts).toHaveLength(2);
    expect(await env.inspect()).toMatchObject({ status: "succeeded" });
  });

  it("bounds an ignored provider at the logical tool deadline and retains only late effect evidence", async () => {
    const entered = latch(), release = latch(), retained = latch();
    const timers = new Map<() => void, number>();
    const env = await setup({ scheduler: { schedule(ms, cb) { timers.set(cb, ms); return () => { timers.delete(cb); }; } },
      script: sequence([{ id: "m", tool: metrics, arguments: metricArgs }]) });
    const catalog = env.state.compositionRepository, definition = catalog.readTool.bind(catalog);
    vi.spyOn(catalog, "readTool").mockImplementation(ref => {
      const tool = definition(ref);
      return tool?.id === metrics.id ? { ...tool, timeoutMs: 30 } : tool;
    });
    const repo = env.state.executionRepository.toolInvocations, retain = repo.retainLateEvidence.bind(repo);
    vi.spyOn(repo, "retainLateEvidence").mockImplementation(async (...args) => {
      const result = await retain(...args);
      if (args[2].effect === "completed") retained.open();
      return result;
    });
    const read = SyntheticLambdaData.prototype.metrics.bind(env.provider);
    env.calls.metrics.mockImplementationOnce(async (...args) => {
      const value = await read(...args); entered.open(); await release.wait; return value;
    });
    const work = env.process(); await entered.wait;
    try {
      env.advance(30); [...timers].find(([, ms]) => ms === 30)![0]();
      await work;
      const [row] = await ledger(env);
      expect(row?.status).toBe("outcome-unknown");
      expect(env.calls.metrics.mock.calls[0]?.[0].signal.aborted).toBe(true);
      release.open(); await retained.wait;
      expect(await repo.findLateEvidence(env.scope, row!.invocationId, row!.attempts[0]!.attemptId)).toEqual({ effect: "completed" });
      expect(JSON.stringify(await env.history())).not.toContain("datapoints");
    } finally { release.open(); }
  });

  it("isolates a late provider response from the replacement simulation generation", async () => {
    const entered = latch(), release = latch();
    const env = await setup({ script: sequence([{ id: "m", tool: metrics, arguments: metricArgs }]) });
    const read = SyntheticLambdaData.prototype.metrics.bind(env.provider);
    env.calls.metrics.mockImplementationOnce(async (...args) => {
      const value = await read(...args); entered.open(); await release.wait; return value;
    });
    const work = env.process(); await entered.wait;
    try { await env.runtime.reset(); } finally { release.open(); await work; }
    expect(env.calls.metrics).toHaveBeenCalledTimes(1);
    expect(await env.runtime.state.executionRepository.findById(env.record.id)).toBeNull();
    expect(await env.runtime.state.executionRepository.toolInvocations.listInvocations(env.scope)).toEqual([]);
  });
});
