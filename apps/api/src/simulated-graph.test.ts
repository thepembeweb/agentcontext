import { trajectory } from "./trace-test-fixture";
import { describe, expect, it, vi } from "vitest";
import { ExecutionCheckpointSaver } from "@agentcontext/agent-framework";
import { InMemoryCompositionRepository, ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { canonicalJson, sha256 } from "@agentcontext/domain";
import { CheckpointJsonDto } from "@agentcontext/contracts/execution";
import type { ModelProviderAdapter } from "@agentcontext/ports";
import { simulatedGraphHandler } from "./simulated-graph";
import { fixture, latch, knowledge, investigator, owner, workspace } from "./graph-test-fixture";

const scriptedProvider: ModelProviderAdapter = ScriptedModelAdapter.prototype;

describe("M3.6 compiled graph through the execution worker", () => {
  it("passes the last millisecond to the provider after reservation, async preparation and dispatch authorisation", async () => {
    const preparing = latch(), resume = latch();
    const env = await fixture({ first: "structured", limits: { maxDurationMs: 70 }, barrier: async (stage) => {
      if (stage === "before-reservation") env.advance(24);
      if (stage === "after-reservation") env.advance(25);
      if (stage === "before-provider-issue") env.advance(10);
    } });
    const catalog = InMemoryCompositionRepository.prototype;
    const lookup = catalog.findModelCapabilities;
    const prepare = vi.spyOn(catalog, "findModelCapabilities").mockImplementationOnce(async function (
      this: InMemoryCompositionRepository, provider, model
    ) {
      preparing.open(); await resume.wait;
      return lookup.call(this, provider, model);
    });
    const provider = vi.spyOn(scriptedProvider, "invoke");
    const work = env.process();
    try {
      await preparing.wait;
      expect((await env.inspect())?.budget.revision).toBe(1);
      env.advance(10); resume.open();
      await work;
      expect(provider.mock.calls.map(([, controls]) => controls.timeoutMs)).toEqual([1]);
      expect(await env.inspect()).toMatchObject({ status: "succeeded", budget: { revision: 2 } });
    } finally { resume.open(); prepare.mockRestore(); provider.mockRestore(); }
  });

  it.each(["after-reservation", "before-provider-issue"])("denies provider issue at exclusive expiry during %s", async (point) => {
    const env = await fixture({ limits: { maxDurationMs: 60 }, barrier: async (stage) => {
      if (stage === point) env.advance(60);
    } });
    const provider = vi.spyOn(scriptedProvider, "invoke");
    try {
      await env.process();
      expect(provider).not.toHaveBeenCalled();
      expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "EXECUTION_TIMEOUT" },
        budget: { tokens: { consumed: 0, unknownUsage: true } } });
    } finally { provider.mockRestore(); }
  });

  it.each(["after-model-commit", "after-tool-outcome"])("replays %s within the original five steps and deadline", async (point) => {
    const reached = latch(), release = latch();
    let paused = false;
    const env = await fixture({ first: "single-tool", limits: { maxDurationMs: 140, maxSteps: 5 }, barrier: async (stage) => {
      if (stage === point && !paused) { paused = true; reached.open(); await release.wait; }
    } });
    const provider = vi.spyOn(scriptedProvider, "invoke");
    const work = env.process();
    try {
      await reached.wait; env.expire(); await env.replace();
      const details = trajectory(env.state, env.record).map(e => e.detail);
      expect(details.filter(d => d.kind === "model-entry")).toHaveLength(provider.mock.calls.length);
      expect(details.filter(d => d.kind === "model-settlement")).toHaveLength(2);
      if (point === "after-model-commit") expect(details).toContainEqual(expect.objectContaining({ kind: "model-replay", modelCallId: "turn-1" }));
      expect(provider.mock.calls.map(([, controls]) => controls.timeoutMs)).toEqual([140, 39]);
      expect(env.adapter.dispatchCount).toBe(1);
      expect(await env.inspect()).toMatchObject({ status: "succeeded", workerAttempts: 2, budget: { revision: 4 } });
      const final = NativeGraphEnvelopeDto.parse((await env.history()).at(-1)!.state);
      expect(RuntimeGraphStateDto.parse(final.checkpoint.channel_values.data)).toMatchObject({ steps: 5, turn: 2 });
    } finally { release.open(); await work; provider.mockRestore(); }
  });

  it("settles real model usage and reuses the original settlement after graph observation callbacks throw", async () => {
    const reached = latch(), release = latch(); let once = true;
    const env = await fixture({ first: "single-tool", barrier: async stage => {
      if (stage === "after-model-commit" && once) { once = false; reached.open(); await release.wait; }
    } });
    const record = env.state.traces.record.bind(env.state.traces);
    vi.spyOn(env.state.traces, "record").mockImplementation((scope, evidence, detail, at) => {
      if (["model-entry", "model-attempt", "checkpoint-read"].includes(detail.kind)) throw Error("Observer unavailable");
      record(scope, evidence, detail, at);
    });
    const provider = vi.spyOn(scriptedProvider, "invoke"), work = env.process();
    try {
      await Promise.race([reached.wait, work.then(() => { throw Error("Missing settlement barrier"); })]);
      env.expire(); await env.replace();
      const details = trajectory(env.state, env.record).map(e => e.detail);
      expect(details).toContainEqual(expect.objectContaining({ kind: "model-replay", modelCallId: "turn-1" }));
      expect(details.filter(d => d.kind === "model-entry")).toHaveLength(0);
      expect(details.filter(d => d.kind === "model-settlement")).toHaveLength(2);
      expect(env.state.traces.page(env.record, 0)?.lost).toBe(true);
      expect(provider).toHaveBeenCalledTimes(2);
      expect(env.adapter.dispatchCount).toBe(1);
      expect(await env.inspect()).toMatchObject({ status: "succeeded", budget: { revision: 4, tokens: { consumed: 20 } } });
    } finally { release.open(); await work; provider.mockRestore(); }
  });

  it("caps provider issue using the repository's last observed time when the clock moves backwards", async () => {
    const env = await fixture({ first: "structured", limits: { maxDurationMs: 60 }, barrier: async (stage) => {
      if (stage !== "before-provider-issue") return;
      env.advance(55);
      (await env.runs[0]!.graphAccess()).check();
      env.advance(-30);
    } });
    const provider = vi.spyOn(scriptedProvider, "invoke");
    try {
      await env.process();
      expect(provider.mock.calls.map(([, controls]) => controls.timeoutMs)).toEqual([5]);
      expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    } finally { provider.mockRestore(); }
  });

  it("denies synthetic tool issue when its original deadline expires after admission", async () => {
    const env = await fixture({ first: "single-tool", limits: { maxDurationMs: 60 } });
    const issue = env.tools.dispatch.bind(env.tools);
    const deadlines: number[] = [];
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce((context, request) => {
      deadlines.push(context.access.timeAllowance().deadlineMs);
      return issue(context, request);
    });
    const prepare = env.adapter.prepare.bind(env.adapter);
    vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async request => {
      env.advance(60);
      return prepare(request);
    });
    await env.process();
    expect(deadlines).toEqual([Date.parse((await env.inspect())!.startedAt!) + 60]);
    expect(env.adapter.dispatchCount).toBe(0);
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "EXECUTION_TIMEOUT" } });
  });

  it("bounds two interrupted entries of the same model occurrence before any node write or dispatch", async () => {
    const started = [latch(), latch()], release = latch();
    let entries = 0;
    const env = await fixture({ barrier: async (stage) => {
      if (stage === "before-reservation") {
        const entry = started[entries++];
        if (!entry) throw new Error("Unexpected extra model-node entry");
        entry.open(); await release.wait;
      }
    } });
    const work = [env.process()];
    try {
      await started[0]!.wait;
      const parent = (await env.history()).at(-1)!;
      const envelope = NativeGraphEnvelopeDto.parse(parent.state);
      expect(RuntimeGraphStateDto.parse(envelope.checkpoint.channel_values.data)).toMatchObject({ steps: 1, turn: 0 });
      env.expire(); work.push(env.replace());
      await started[1]!.wait;
      expect(env.runs[1]?.checkpoint?.id).toBe(parent.id);
      expect((await env.runs[1]!.graphAccess()).pending(parent.id)).toHaveLength(0);
      env.expire(); await env.replace();
      expect(await env.inspect()).toMatchObject({ workerAttempts: 3, terminalOutcome: { code: "GRAPH_RECOVERY_LIMIT" },
        budget: { revision: 0 } });
      expect((await env.history()).at(-1)?.id).toBe(parent.id);
      expect(entries).toBe(2);
    } finally { release.open(); await Promise.all(work); }
    expect(env.requests).toHaveLength(0);
    expect(env.adapter.dispatchCount).toBe(0);
    expect(await env.replace()).toBe("ignored");
  });

  it("settles a correlated response after terminal timeout without publishing output", async () => {
    const responded = latch(), release = latch(), reconciled = latch();
    const timers = new Map<() => void, number>();
    const env = await fixture({ first: "structured", limits: { maxDurationMs: 40 },
      scheduler: { schedule: (ms, callback) => {
        timers.set(callback, ms); return () => { timers.delete(callback); };
      } },
      barrier: async (stage) => { if (stage === "after-model-response") { responded.open(); await release.wait; } }
    });
    const repo = env.state.executionRepository;
    const settle = repo.reconcileModelCall.bind(repo);
    vi.spyOn(repo, "reconcileModelCall").mockImplementation(async (...args) => {
      const result = await settle(...args); reconciled.open(); return result;
    });
    const work = env.process();
    try {
      await responded.wait;
      env.advance(40);
      const deadlines = [...timers].filter(([, delay]) => delay === 40);
      expect(deadlines).toHaveLength(1);
      deadlines[0]![0]();
      await work;
      const terminal = await env.inspect();
      expect(terminal).toMatchObject({ terminalOutcome: { status: "failed", code: "EXECUTION_TIMEOUT" }, budget: { revision: 1 } });
      release.open(); await reconciled.wait;
      expect(await env.inspect()).toMatchObject({ terminalOutcome: terminal!.terminalOutcome, revision: terminal!.revision,
        completedAt: terminal!.completedAt, budget: { revision: 2, tokens: { consumed: 10 } } });
    } finally { release.open(); }
  });

  it.each([knowledge, investigator])("executes the simulated server workload for %s", async (profile) => {
    const env = await fixture({ profile, normalEntry: true });
    await env.process();
    expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    expect((await env.history()).length).toBeGreaterThan(3);
  });

  it("completes a batch with two distinct linked attempts and ordered, pinned model context", async () => {
    const env = await fixture();
    await env.process();
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { status: "succeeded" }, budget: { revision: 4, tokens: { consumed: 20 } } });
    expect(env.adapter.dispatchCount).toBe(2);
    expect(env.requests.map((r) => r.modelCallId)).toEqual(["turn-1", "turn-2"]);
    const request = env.requests[1]!;
    expect(request.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "tool"]);
    expect(request.messages[0]).toMatchObject({ text: expect.stringContaining("Cite the runbook and mark gaps.") });
    expect(JSON.stringify(request.messages)).not.toContain("error-rate context");
    expect(JSON.stringify(request.messages)).not.toContain("connector-northstar");
    expect(request.tools).toEqual([{ id: "lambda-metrics", version: 1 }]);
    expect(request.messages.slice(-2)).toMatchObject([{ toolCallId: "proposal-1", value: { minutes: 15 } },
      { toolCallId: "proposal-2", value: { minutes: 30 } }]);
    const history = await env.history();
    const linked = history.filter((c) => c.invocationResults?.length);
    const records = await env.state.executionRepository.toolInvocations.listInvocations(env.scope);
    expect(linked).toHaveLength(1);
    expect(records.map((r) => r.checkpointId)).toEqual([linked[0]!.parentId, linked[0]!.parentId]);
    expect(linked[0]!.invocationResults).toEqual(records.map((r) => ({ invocationId: r.invocationId, attemptId: r.attempts[0]!.attemptId })));
    const final = NativeGraphEnvelopeDto.parse(history.at(-1)!.state);
    expect(RuntimeGraphStateDto.parse(final.checkpoint.channel_values.data)).toMatchObject({ steps: 5, turn: 2, finished: true });
  });

  it.each([["refusal", "MODEL_REFUSAL"], ["truncated", "MODEL_INCOMPLETE"], ["permanent", "MODEL_FAILURE"]] as const)(
    "keeps %s as a distinct terminal outcome", async (first, code) => {
      const env = await fixture({ first });
      await env.process();
      expect(await env.inspect()).toMatchObject({ terminalOutcome: { status: "failed", code } });
    });

  it.each([
    [{ maxSteps: 2 }, "GRAPH_STEP_LIMIT"], [{ maxToolInvocations: 1 }, "TOOL_BUDGET_EXHAUSTED"],
    [{ maxTotalTokens: 1 }, "MODEL_BUDGET_EXHAUSTED"], [{ maxCostUsdMicros: 1 }, "MODEL_BUDGET_EXHAUSTED"]
  ] as const)("enforces cumulative limits %j", async (limits, code) => {
    const env = await fixture({ limits });
    await env.process();
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { status: "failed", code } });
  });

  it.each(["before-reservation", "after-model-commit", "after-proposal-checkpoint", "after-intent", "after-admission",
    "after-tool-effect", "after-tool-outcome", "after-pending-writes", "before-pending-writes", "after-checkpoint", "before-terminal"])("recovers the real graph across ownership loss at %s", async (point) => {
    const reached = latch(), release = latch();
    let paused = false;
    const env = await fixture({ first: "single-tool", barrier: async (stage) => {
      if (stage === point && !paused) { paused = true; reached.open(); await release.wait; }
    } });
    const first = env.process();
    await reached.wait;
    try {
      expect(await env.replace()).toBe("ignored");
      env.expire();
      expect(await env.replace()).toBe("processed");
      expect(await env.inspect()).toMatchObject({ status: "succeeded", workerAttempts: 2, budget: { revision: 4 } });
      expect(env.requests.map((request) => request.modelCallId)).toEqual(["turn-1", "turn-2"]);
      expect(env.adapter.dispatchCount).toBe(point === "after-tool-effect" ? 2 : 1);
      expect((await env.history()).at(-1)?.fencingToken).toBe(point === "before-terminal" ? 1 : 2);
    } finally { release.open(); await first; }
  });

  it.each(["after-reservation", "after-model-response"])("stops ambiguous model recovery at %s", async (point) => {
    const reached = latch(), release = latch();
    const env = await fixture({ barrier: async (stage) => {
      if (stage === point) { reached.open(); await release.wait; }
    } });
    const first = env.process();
    await reached.wait;
    try {
      env.expire();
      await env.replace();
      expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "RECOVERY_UNSETTLED_USAGE" }, budget: { revision: 1 } });
    } finally { release.open(); await first; }
    expect(env.requests).toHaveLength(point === "after-reservation" ? 0 : 1);
    expect((await env.inspect())?.budget.tokens.consumed).toBe(point === "after-reservation" ? 0 : 10);
  });

  it.each(["after-reservation", "before-provider-issue", "after-admission", "before-terminal"])("denies advancement on revocation at %s", async (point) => {
    const reached = latch(), release = latch();
    const env = await fixture({ restricted: true, barrier: async (stage) => {
      if (stage === point) { reached.open(); await release.wait; }
    } });
    const dispatch = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
    const work = env.process();
    try {
      await reached.wait;
      await env.revoke();
      release.open();
      await work;
      expect(await env.inspect()).toMatchObject({ terminalOutcome: { status: "failed", code: "AUTHORIZATION_REVOKED" } });
      if (point === "after-reservation" || point === "before-provider-issue") expect(dispatch).not.toHaveBeenCalled();
      if (point === "after-admission") expect(env.adapter.dispatchCount).toBe(0);
    } finally { dispatch.mockRestore(); release.open(); }
  });

  it("recovers pending tool task writes, links both successful attempts and preserves the cumulative step ceiling", async () => {
    const reached = latch(), release = latch();
    let toolsEnded = 0, paused = false;
    const env = await fixture({ limits: { maxSteps: 4 }, barrier: async (stage) => {
      if (stage === "after-tool-outcome") toolsEnded++;
      if (stage === "after-pending-writes" && toolsEnded === 2 && !paused) { paused = true; reached.open(); await release.wait; }
    } });
    const work = env.process();
    await reached.wait;
    try {
      env.expire();
      await env.replace();
      expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "GRAPH_STEP_LIMIT" }, budget: { revision: 4 } });
      expect(env.adapter.dispatchCount).toBe(2);
      expect((await env.history()).flatMap((c) => c.invocationResults ?? [])).toHaveLength(2);
    } finally { release.open(); await work; }
  });

  it("holds unsettled exposure during provider issue and accepts only late settlement from the old owner", async () => {
    const reached = latch(), release = latch();
    const original = ScriptedModelAdapter.prototype.invoke;
    const spy = vi.spyOn(ScriptedModelAdapter.prototype, "invoke").mockImplementation(async function (this: ScriptedModelAdapter, request, controls) {
      reached.open(); await release.wait;
      return original.call(this, request, controls);
    });
    const env = await fixture();
    const work = env.process();
    await reached.wait;
    try {
      env.expire();
      await env.replace();
      expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "RECOVERY_UNSETTLED_USAGE" }, budget: { revision: 1 } });
    } finally { release.open(); await work; spy.mockRestore(); }
    expect(await env.inspect()).toMatchObject({ budget: { revision: 2, tokens: { consumed: 10 } } });
  });

  it("stops at settlement-only recovery if the prior model response cannot be recovered", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ barrier: async (stage) => {
      if (stage === "after-model-response") { reached.open(); await release.wait; throw new Error("lost response"); }
    } });
    const work = env.process();
    await reached.wait;
    env.expire();
    release.open();
    await work;
    await env.replace();
    expect(env.requests).toHaveLength(1);
    expect(await env.inspect()).toMatchObject({ budget: { revision: 2 }, terminalOutcome: { code: "MODEL_OUTCOME_UNAVAILABLE" } });
  });

  it("rejects exact graph and skill mismatches before inference", async () => {
    const env = await fixture();
    const { findArchetype } = env.state.compositionRepository;
    const catalog = env.state.compositionRepository;
    const find = vi.spyOn(catalog, "findArchetype").mockImplementation(async (ref) => {
      const item = await findArchetype.call(catalog, ref);
      return item && { ...item, graph: { ...item.graph, version: 2 } };
    });
    await env.process();
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "UNSUPPORTED_GRAPH" } });
    expect(env.requests).toHaveLength(0);
    find.mockRestore();
    const other = await fixture();
    const original = other.state.compositionRepository.findSkill.bind(other.state.compositionRepository);
    vi.spyOn(other.state.compositionRepository, "findSkill").mockImplementation(async (ref) => original({ ...ref, version: 2 }));
    await other.process();
    expect(await other.inspect()).toMatchObject({ terminalOutcome: { code: "INVALID_GRAPH_STATE" } });
    expect(other.requests).toHaveLength(0);
  });

  it("rechecks the admitted argument hash at the synthetic issue boundary", async () => {
    const env = await fixture();
    const issue = env.tools.dispatch.bind(env.tools);
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce((context, request) => issue(context, {
      ...request, arguments: { ...request.arguments, minutes: 59 }
    }));
    await env.process();
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "INVALID_TOOL_RESPONSE" } });
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it("stops a malformed tool response and retains uncertain-effect evidence", async () => {
    const env = await fixture();
    vi.spyOn(env.tools, "dispatch").mockResolvedValue({ effect: "completed", resultRef: "" });
    await env.process();
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "INVALID_TOOL_RESPONSE" } });
    expect((await env.state.executionRepository.toolInvocations.listInvocations(env.scope))[0]).toMatchObject({ status: "outcome-unknown" });
    expect(env.requests).toHaveLength(1);
  });

  it("rejects an unknown graph identity or version without substituting another factory", async () => {
    const env = await fixture();
    const handler = simulatedGraphHandler({ now: () => new Date(0) }, env.state.compositionRepository, env.tools);
    await env.process();
    const input = env.runs[0]!;
    for (const graph of [{ id: "unknown", version: 1 }, { id: "graph-investigator", version: 2 }]) {
      expect(await handler.execute({ ...input, execution: { ...input.execution,
        compositionSnapshot: { ...input.execution.compositionSnapshot, graph } } })).toMatchObject({ status: "failed", code: "UNSUPPORTED_GRAPH" });
    }
  });

  it("recovers a partially completed batch and retains the original operation keys and ordinals", async () => {
    const reached = latch(), release = latch();
    let completed = 0;
    const env = await fixture({ barrier: async (stage) => {
      if (stage === "after-tool-outcome" && ++completed === 1) { reached.open(); await release.wait; }
    } });
    const issue = vi.spyOn(env.tools, "dispatch");
    const work = env.process(); await reached.wait;
    try {
      env.expire(); await env.replace();
      expect(await env.inspect()).toMatchObject({ status: "succeeded" });
      const ledger = await env.state.executionRepository.toolInvocations.listInvocations(env.scope);
      expect(ledger.map((entry) => entry.occurrence.ordinal)).toEqual([0, 1]);
      expect(issue.mock.calls.map(([, req]) => req.idempotencyKey)).toEqual(ledger.map((entry) => entry.idempotencyKey));
      expect(env.adapter.dispatchCount).toBe(2);
    } finally { release.open(); await work; }
  });

  it("denies protected result retrieval after revocation and fences a callback after generation reset", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ restricted: true, first: "single-tool", barrier: async (stage) => {
      if (stage === "after-tool-outcome") { reached.open(); await release.wait; }
    } });
    const work = env.process(); await reached.wait;
    const access = await env.runs[0]!.graphAccess();
    try {
      const [entry] = await env.state.executionRepository.toolInvocations.listInvocations(env.scope);
      const id = entry!.invocationId, ref = "tool:" + entry!.attempts[0]!.attemptId;
      access.checkResult(id, ref);
      expect(() => access.checkResult(id, ref + "other")).toThrow();
      await env.revoke();
      expect(() => access.checkResult(id, ref)).toThrow();
    } finally { release.open(); await work; }
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "AUTHORIZATION_REVOKED" } });
    await env.runtime.reset();
    expect(() => access.check()).toThrow();
    expect(await env.runtime.state.executionRepository.findById(env.record.id)).toBeNull();
  });

  it("denies write-class metadata, leaves the tool unavailable to the model and preserves zero dispatches", async () => {
    const env = await fixture();
    const catalog = env.state.compositionRepository;
    const original = catalog.findTool.bind(catalog);
    vi.spyOn(catalog, "findTool").mockImplementation(async (ref) => {
      const item = await original(ref);
      return item && ref.id === "lambda-metrics" ? { ...item, sideEffect: "non-idempotent", maxAttempts: 1, capabilities: ["external-write"] } : item;
    });
    await env.process();
    expect(env.requests[0]?.tools).toEqual([]);
    expect(env.adapter.dispatchCount).toBe(0);
    expect(await env.inspect()).toMatchObject({ status: "failed" });
  });

  it("stops a compiled graph at the defensive per-invocation recursion ceiling", async () => {
    const env = await fixture({ recursionCeiling: 2 });
    await env.process();
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "GRAPH_STEP_LIMIT" } });
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it("requires a current receipt and lease even after a synthetic operation has been scheduled", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ first: "single-tool" });
    const issue = env.tools.dispatch.bind(env.tools);
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce(async (context, request) => {
      reached.open(); await release.wait;
      return issue(context, request);
    });
    const work = env.process();
    await reached.wait;
    try {
      env.expire(); await env.replace();
      expect(await env.inspect()).toMatchObject({ status: "succeeded" });
    } finally { release.open(); await work; }
    expect(env.adapter.dispatchCount).toBe(1);
    expect((await env.state.executionRepository.toolInvocations.listInvocations(env.scope))[0]?.attempts).toHaveLength(2);
  });

  it("prevents duplicate or conflicting model outcome replacement and keeps the budget revision stable", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ barrier: async (stage) => { if (stage === "after-model-commit") { reached.open(); await release.wait; } } });
    const work = env.process(); await reached.wait;
    try {
      const request = env.requests[0]!;
      const fingerprint = await sha256(canonicalJson(CheckpointJsonDto.parse(JSON.parse(JSON.stringify(request)))));
      const id = request.modelCallId;
      const access = await env.runs[0]!.graphAccess();
      const result = access.modelOutcome(id, fingerprint);
      if (!result) throw new Error("Expected committed outcome");
      access.completeModel(id, fingerprint, result);
      expect(access.modelOutcome(id, fingerprint)).toEqual(result);
      expect(() => access.modelOutcome(id, "0".repeat(64))).toThrow();
      expect(() => access.completeModel(id, fingerprint, { ...result, outcome: { kind: "refusal" } })).toThrow();
      expect(access.budget().revision).toBe(2);
    } finally { release.open(); await work; }
  });

  it("rejects checkpoint publication when permission changes inside the native persistence callback", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ restricted: true, barrier: async (point) => {
      if (point === "before-checkpoint") { reached.open(); await release.wait; }
    } });
    const work = env.process(); await reached.wait;
    await env.revoke(); release.open(); await work;
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "AUTHORIZATION_REVOKED" } });
    expect(await env.history()).toHaveLength(0);
    expect(env.requests).toHaveLength(0);
  });

  it("preserves the retry ceiling after ambiguous read-only effects", async () => {
    const env = await fixture();
    const dispatch = vi.spyOn(env.tools, "dispatch").mockResolvedValue({ effect: "unknown", code: "unobserved" });
    await env.process();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(await env.inspect()).toMatchObject({ terminalOutcome: { code: "TOOL_RETRY_EXHAUSTED" } });
    expect(await env.state.executionRepository.toolInvocations.invocationBudget(env.scope)).toMatchObject({ retries: 1, dispatchAttempts: 2 });
    expect(env.requests).toHaveLength(1);
  });

  it("returns cancellation while a node is paused and rejects its delayed callbacks", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ barrier: async (stage) => {
      if (stage === "after-intent") { reached.open(); await release.wait; }
    } });
    const work = env.process();
    await reached.wait;
    await env.state.executionService.cancel(owner, workspace, env.record.id);
    release.open();
    await work;
    expect(await env.inspect()).toMatchObject({ status: "cancelled" });
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it("round trips scoped native tuples, metadata and pending writes in their task ordering", async () => {
    const reached = latch(), release = latch();
    const env = await fixture({ barrier: async (stage) => { if (stage === "before-reservation") { reached.open(); await release.wait; } } });
    const work = env.process();
    await reached.wait;
    try {
      const run = env.runs[0]!;
      const saver = new ExecutionCheckpointSaver(run);
      const config = { configurable: { thread_id: run.execution.id } };
      const tuple = (await saver.getTuple(config))!;
      const list = [];
      for await (const item of saver.list(config, { limit: 2 })) list.push(item);
      expect(list[0]?.checkpoint).toEqual(tuple.checkpoint);
      expect(tuple.parentConfig).toEqual(list[1]?.config);
      expect(tuple.checkpoint.channel_versions.data).toBeGreaterThan(0);
      expect(tuple.metadata?.source).toBe("loop");
      const current = (await env.history()).at(-1)!;
      const stored = NativeGraphEnvelopeDto.parse(current.state);
      expect(await saver.put(tuple.parentConfig!, tuple.checkpoint, tuple.metadata!, stored.newVersions)).toEqual(tuple.config);
      await expect(saver.put(tuple.parentConfig!, { ...tuple.checkpoint, v: 3 }, tuple.metadata!, stored.newVersions))
        .rejects.toMatchObject({ code: "INCOMPATIBLE_CHECKPOINT" });
      await expect(saver.put(tuple.parentConfig!, tuple.checkpoint, { ...tuple.metadata!, step: 400 }, stored.newVersions))
        .rejects.toMatchObject({ code: "CHECKPOINT_PERSISTENCE_FAILED" });
      for (const [task, path] of [["task-b", "b"], ["task-a", "a"]] as const) {
        await saver.putWrites(tuple.config, [["test", 42]], task, path);
        await saver.putWrites(tuple.config, [["test", 42]], task, path);
      }
      expect((await saver.getTuple(tuple.config))?.pendingWrites).toEqual([["task-a", "test", 42], ["task-b", "test", 42]]);
      await expect(saver.putWrites(tuple.config, [["test", 43]], "task-a", "a")).rejects.toThrow();
      await expect(saver.getTuple({ configurable: { thread_id: "other" } })).rejects.toThrow();
      await expect(saver.getTuple({ configurable: { thread_id: run.execution.id, checkpoint_ns: "other" } })).rejects.toThrow();
      env.expire();
      await expect(saver.getTuple(config)).rejects.toThrow();
      await expect(saver.putWrites(tuple.config, [["test", 43]], "task-c")).rejects.toThrow();
    } finally { release.open(); await work; }
  });
});

it("rejects the entire two-call proposal against a one-invocation allowance", async () => {
  const f = await fixture({ first: "multiple-tools", limits: { maxToolInvocations: 1 } });
  await f.process();
  expect(await f.inspect()).toMatchObject({ terminalOutcome: { code: "TOOL_BUDGET_EXHAUSTED" }, budget: { tokens: { consumed: 10 } } });
  expect(f.requests).toHaveLength(1);
  expect(f.adapter.dispatchCount).toBe(0);
  expect(await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).toEqual([]);
});

it.each([{ maxTotalTokens: 1 }, { maxCostUsdMicros: 1 }])("stops at the exposure check before a provider or tool call for %j", async limits => {
  const provider = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
  try {
    const f = await fixture({ limits });
    await f.process();
    expect(await f.inspect()).toMatchObject({ terminalOutcome: { code: "MODEL_BUDGET_EXHAUSTED" },
      budget: { tokens: { consumed: 0 }, costUsdMicros: { consumed: 0 } } });
    expect(provider).not.toHaveBeenCalled();
    expect(f.adapter.dispatchCount).toBe(0);
  } finally { provider.mockRestore(); }
});

it("settles a withheld model response once across worker replacement without retaining its text", async () => {
  const provider = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
  const entered = latch(), release = latch();
  let pause = true;
  try {
    const f = await fixture({ script: () => ({ kind: "text", text: "AC_CANARY_GENERATED" }), barrier: async stage => {
      if (pause && stage === "after-model-commit") { pause = false; entered.open(); await release.wait; }
    } });
    const running = f.process();
    await Promise.race([entered.wait, running.then(() => { throw Error("Missing model commit"); })]);
    f.expire();
    await f.replace();
    release.open();
    await running;
    expect(await f.inspect()).toMatchObject({ terminalOutcome: { code: "OUTPUT_WITHHELD" },
      budget: { revision: 2, tokens: { consumed: 10 }, costUsdMicros: { consumed: 9 } } });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(f.adapter.dispatchCount).toBe(0);
    expect(JSON.stringify([await f.inspect(), await f.history(), await f.state.identity.audit.listByOrganisation(owner.organisationId)]))
      .not.toContain("AC_CANARY_GENERATED");
  } finally { release.open(); provider.mockRestore(); }
});

it.each(["structured", "proposal"] as const)("withholds an older settled %s carrying a pinned instruction during native recovery", async kind => {
  const entered = latch(), release = latch();
  const f = await fixture({ first: "single-tool", barrier: async stage => {
    if (stage === "after-model-commit") { entered.open(); await release.wait; }
  } });
  const provider = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
  const work = f.process();
  try {
    await Promise.race([entered.wait, work.then(() => { throw Error("Missing settled model call"); })]);
    const request = f.requests[0]!;
    const skill = await f.state.compositionRepository.findSkill(f.record.compositionSnapshot.skills[0]!);
    const instructions = skill!.instructions;
    const key = JSON.stringify([f.record.id, f.record.simulationGeneration, request.modelCallId]);
    const history = f.state.executionRepository["modelOutcomes"];
    const original = history.get(key)!;
    expect(original.fingerprint).toBe(await sha256(canonicalJson(CheckpointJsonDto.parse(JSON.parse(JSON.stringify(request))))));
    const outcome = original.result.outcome;
    if (outcome.kind !== "tool-calls") throw Error("Expected the original settled proposal");
    // Load a pre-guardrail record into the durable fixture; retain its real identity, fingerprint, attempts and usage.
    const legacy = { ...original, result: { ...original.result, outcome: kind === "proposal"
      ? { ...outcome, text: instructions } : { kind: "structured" as const, schema: {id:"fixture", version:1}, value: {note: instructions} } } };
    history.set(key, structuredClone(legacy));
    const budget = (await f.inspect())!.budget;
    f.expire(); await f.replace();
    expect(await f.inspect()).toMatchObject({ workerAttempts: 2, terminalOutcome: {code:kind === "proposal" ? "TOOL_PAYLOAD_BLOCKED" : "OUTPUT_WITHHELD"}, budget });
    expect(budget).toMatchObject({ revision:2, tokens:{consumed:10}, costUsdMicros:{consumed:9} });
    expect(history.get(key)).toEqual(legacy);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(1);
    expect(f.adapter.dispatchCount).toBe(0);
    expect(await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).toEqual([]);
    expect(f.state.executionRepository.waitingApprovals()).toEqual([]);
    expect(JSON.stringify([(await f.inspect())?.terminalOutcome, await f.state.identity.audit.listByOrganisation(owner.organisationId)]))
      .not.toContain(instructions);
  } finally { release.open(); await work; provider.mockRestore(); }
});

it("rejects a protected instruction in an older proposal checkpoint before the replacement can create an intent", async () => {
  const reached = latch(), release = latch();
  let once = true;
  const f = await fixture({first:"single-tool", barrier:async point => {
    if (once && point === "after-proposal-checkpoint") { once = false; reached.open(); await release.wait; }
  }});
  const work = f.process();
  try {
    await Promise.race([reached.wait, work.then(() => {throw Error("Missing native proposal checkpoint");})]);
    const stored = f.state.executionRepository["checkpoints"].get(f.record.id)!.get("")!.history.at(-1)!;
    const native = NativeGraphEnvelopeDto.parse(stored.state);
    const state = RuntimeGraphStateDto.parse(native.checkpoint.channel_values.data);
    const skill = await f.state.compositionRepository.findSkill(f.record.compositionSnapshot.skills[0]!);
    if (state.outcome?.kind !== "tool-calls") throw Error("Expected committed native proposal");
    const protectedProposal = {...state.outcome, text:skill!.instructions};
    native.checkpoint.channel_values.data = CheckpointJsonDto.parse({...state,outcome:protectedProposal});
    Object.assign(stored,{state:native});
    await expect(f.state.executionService.listCheckpoints(owner,workspace,f.record.id)).rejects.toThrow("Execution not found");
    f.expire(); await f.replace();
    expect(await f.inspect()).toMatchObject({terminalOutcome:{code:"TOOL_PAYLOAD_BLOCKED"},budget:{revision:2,tokens:{consumed:10},costUsdMicros:{consumed:9}}});
    expect(f.requests).toHaveLength(1);
    expect(f.adapter.dispatchCount).toBe(0);
    expect(await f.state.executionRepository.toolInvocations.listInvocations(f.scope)).toEqual([]);
  } finally { release.open(); await work; }
});
