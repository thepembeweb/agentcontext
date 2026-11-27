import { describe, expect, it, vi } from "vitest";
import { metricsScope } from "@agentcontext/demo-runtime/agent-composition";
import type { SyntheticConnectorScope } from "@agentcontext/adapters-mock/execution";
import type { ModelJsonObject } from "@agentcontext/domain";
import type { ToolGateway, ToolGatewayContext } from "@agentcontext/ports/execution";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";

const tool = { id: "lambda-metrics", version: 1 };
const admin = { ...owner, principalId: "user-olivia" };
const connectorId = metricsScope.connector.id;
type Env = Awaited<ReturnType<typeof fixture>>;
type Dispatch = Parameters<ToolGateway["dispatch"]>[1];

async function deny(env: Env, type: "tool" | "connector" = "tool") {
  return env.state.resourceGrants.add(owner, workspace, { resourceType: type, resourceId: type === "tool" ? tool.id : connectorId,
    actions: [type === "tool" ? "tool:execute" : "connector:read"], effect: "deny", expiresAt: null,
    subjectId: env.actor.principalId, subjectType: "user" });
}
async function ledger(env: Env) { return env.state.executionRepository.toolInvocations.listInvocations(env.scope); }
const revokeShare = (env: Env) => env.state.compositionConnectors.replace({ ...metricsScope, shares: [] });

function timeoutFixture(env: Env, timeoutMs: number) {
  const catalog = env.state.compositionRepository;
  const find = catalog.readTool.bind(catalog);
  vi.spyOn(catalog, "readTool").mockImplementation(ref => {
    const def = find(ref);
    return def?.id === tool.id ? { ...def, timeoutMs } : def;
  });
}

describe("M3.7 compiled graph and protected Tool Gateway", () => {
  it.each([
    ["workspace owner", {}, true], ["editor", { principal: "user-alex" }, true],
    ["viewer without tool grant", { restricted: true, toolGrant: false }, false],
    ["viewer with both grants", { restricted: true }, true], ["Independent owner", { independent: true }, true]
  ] as const)("applies current discovery and execution permissions for %s", async (_name, options, allowed) => {
    const env = await fixture({ first: "single-tool", ...options });
    await env.process();
    expect(env.requests[0]?.tools).toEqual(allowed ? [tool] : []);
    expect(env.adapter.dispatchCount).toBe(allowed ? 1 : 0);
    expect((await ledger(env)).length).toBe(allowed ? 1 : 0);
    expect((await env.inspect())?.status).toBe(allowed ? "succeeded" : "failed");
  });

  it("denies an organisation administrator without workspace membership", async () => {
    const env = await fixture();
    await expect(env.state.executionService.create(admin, workspace, { agentProfileId: env.record.agentProfileId })).rejects.toThrow();
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it.each(["tool", "connector"] as const)("respects explicit %s deny for an editor before discovery", async type => {
    const env = await fixture({ principal: "user-alex" });
    await deny(env, type); await env.process();
    expect(env.requests[0]?.tools).toEqual([]);
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it.each(["after-proposal-checkpoint", "after-intent", "after-admission"])("rechecks tool permission following %s", async point => {
    const env = await fixture({ first: "single-tool", barrier: async stage => { if (stage === point) await deny(env); } });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(0);
    expect((await env.inspect())?.terminalOutcome).toMatchObject({ status: "failed", code: "TOOL_ACCESS_DENIED" });
    expect((await ledger(env))[0]?.attempts.at(-1)?.evidence).toMatchObject({ effect: "not-executed" });
  });

  it.each(["removed member", "inactive identity", "archived workspace"] as const)("rejects %s after claim", async point => {
    const env = await fixture({ principal: "user-alex", first: "single-tool", barrier: async stage => {
      if (stage !== "after-admission") return;
      if (point === "removed member") await env.state.workspaces.removeMember(owner, workspace, "membership-workspace-platform-alex");
      if (point === "inactive identity") await env.state.users.update(admin, "user-alex", { status: "suspended" });
      if (point === "archived workspace") await env.state.workspaces.archive(owner, workspace);
    } });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(0);
    expect((await env.inspect())?.status).toBe("failed");
  });

  it("rejects a disabled catalog entry after the provider proposal", async () => {
    const env = await fixture({ first: "single-tool", barrier: async stage => {
      if (stage === "after-proposal-checkpoint") env.state.compositionRepository.setToolStatus(tool, "disabled");
    } });
    await env.process();
    expect(env.requests[0]?.tools).toEqual([tool]);
    expect(env.adapter.dispatchCount).toBe(0);
    expect((await env.inspect())?.status).toBe("failed");
  });

  it.each(["provider-idempotent", "reconcilable", "non-idempotent", "unknown", "contradictory"])(
    "denies %s effect at dispatch for an owner with a current admitted receipt", async effect => {
      const env = await fixture({ first: "single-tool" });
      const issue = env.tools.dispatch.bind(env.tools);
      vi.spyOn(env.tools, "dispatch").mockImplementationOnce(async (ctx, req) => {
        const catalog = env.state.compositionRepository, find = catalog.readTool.bind(catalog);
        vi.spyOn(catalog, "readTool").mockImplementation(ref => {
          const def = find(ref);
          if (!def) return null;
          return { ...def, sideEffect: effect === "contradictory" ? "read-only" : effect,
            capabilities: ["external-write"] } as typeof def;
        });
        return issue(ctx, req);
      });
      await env.process();
      expect(env.adapter.dispatchCount).toBe(0);
      expect((await ledger(env))[0]?.attempts[0]?.evidence).toMatchObject({ effect: "not-executed" });
    });

  it.each([["tool", 1000, 40, 7, 33], ["execution", 60, 500, 19, 41]] as const)(
    "clamps the adapter timeout to the remaining %s allowance after preparation", async (_bound, executionMs, toolMs, used, remaining) => {
      const env = await fixture({ first: "single-tool", limits: { maxDurationMs: executionMs } });
      timeoutFixture(env, toolMs);
      const prepare = env.adapter.prepare.bind(env.adapter);
      const observed: number[] = [];
      vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async request => {
        const issue = await prepare(request);
        env.advance(used);
        return (ms, signal) => { observed.push(ms); return issue(ms, signal); };
      });
      await env.process();
      expect(observed).toEqual([remaining]);
      expect((await env.inspect())?.status).toBe("succeeded");
    });

  it("keeps the logical tool deadline across replacement before either worker can issue", async () => {
    const reached = latch(), release = latch();
    let first = true;
    const env = await fixture({ first: "single-tool", barrier: async stage => {
      if (stage === "after-admission" && first) { first = false; reached.open(); await release.wait; }
    } });
    timeoutFixture(env, 90);
    const work = env.process(); await reached.wait;
    try {
      env.expire(); await env.replace();
      expect((await env.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_TIMEOUT" });
    } finally { release.open(); await work; }
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it("retains correlated late completion after tool timeout and never publishes it", async () => {
    const timers = new Map<() => void, number>();
    const env = await fixture({ first: "single-tool", scheduler: { schedule(ms, cb) {
      timers.set(cb, ms); return () => { timers.delete(cb); };
    } } });
    timeoutFixture(env, 38);
    const reached = latch(), release = latch(), retained = latch();
    const repo = env.state.executionRepository.toolInvocations;
    const retain = repo.retainLateEvidence.bind(repo);
    vi.spyOn(repo, "retainLateEvidence").mockImplementation(async (...args) => {
      const result = await retain(...args); if (args[2].effect === "completed") retained.open(); return result;
    });
    let signal: AbortSignal | undefined;
    vi.spyOn(env.adapter, "prepare").mockResolvedValueOnce(async (_ms, s) => {
      signal = s; reached.open(); await release.wait; return { synthetic: true, minutes: 60, p95Ms: 620 };
    });
    const work = env.process(); await reached.wait;
    try {
      env.advance(38);
      const timer = [...timers].find(([, ms]) => ms === 38);
      expect(timer).toBeDefined(); timer![0]();
      await work;
      expect(signal?.aborted).toBe(true);
      expect((await env.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_TIMEOUT" });
      expect((await ledger(env))[0]?.status).toBe("outcome-unknown");
      release.open(); await retained.wait;
      const record = (await ledger(env))[0]!;
      expect(await repo.findLateEvidence(env.scope, record.invocationId, record.attempts[0]!.attemptId)).toEqual({ effect: "completed" });
      expect(env.requests).toHaveLength(1);
    } finally { release.open(); }
  });

  it("keeps confirmed completion when the adapter returns at exclusive expiry before the timer fires", async () => {
    const env = await fixture({ first: "single-tool" });
    timeoutFixture(env, 38);
    const prepare = env.adapter.prepare.bind(env.adapter);
    vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async request => {
      const issue = await prepare(request);
      return async (ms, signal) => {
        const value = await issue(ms, signal);
        env.advance(ms);
        return value;
      };
    });
    await env.process();
    const row = (await ledger(env))[0]!;
    expect(row.status).toBe("outcome-unknown");
    expect(await env.state.executionRepository.toolInvocations.findLateEvidence(env.scope,
      row.invocationId, row.attempts[0]!.attemptId)).toEqual({ effect: "completed" });
    expect((await env.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_TIMEOUT" });
    expect(env.requests).toHaveLength(1);
  });

  it("preserves a completed failure when publication expires after an in-time adapter response", async () => {
    const env = await fixture({ first: "single-tool" });
    timeoutFixture(env, 38);
    const audit = env.state.audit.record.bind(env.state.audit);
    vi.spyOn(env.state.audit, "record").mockImplementation(async event => {
      if (event.action === "tool:result" && event.outcome === "success") env.advance(38);
      return audit(event);
    });
    await env.process();
    const row = (await ledger(env))[0]!;
    expect(row.attempts[0]?.evidence).toEqual({ effect: "completed-failure", code: "rejected" });
    expect(await env.state.executionRepository.toolInvocations.findLateEvidence(env.scope,
      row.invocationId, row.attempts[0]!.attemptId)).toBeNull();
    expect(env.requests).toHaveLength(1);
  });

  it.each(["cancellation", "lease loss", "execution timeout"] as const)(
    "refines the original attempt's stored observation after %s without changing terminal accounting", async interruption => {
      const timers = new Map<() => void, number>();
      const env = await fixture({ first: "single-tool", limits: { maxDurationMs: interruption === "execution timeout" ? 60 : 1000 },
        scheduler: { schedule(ms, cb) { timers.set(cb, ms); return () => { timers.delete(cb); }; } } });
      const issued = latch(), release = latch(), unknown = latch(), confirmed = latch();
      const repo = env.state.executionRepository.toolInvocations;
      const retain = repo.retainLateEvidence.bind(repo);
      vi.spyOn(repo, "retainLateEvidence").mockImplementation(async (...args) => {
        const result = await retain(...args);
        if (args[2].effect === "unknown") unknown.open();
        if (args[2].effect === "completed") confirmed.open();
        return result;
      });
      const prepare = env.adapter.prepare.bind(env.adapter);
      vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async request => {
        const op = await prepare(request);
        return async (ms, signal) => {
          const value = await op(ms, signal);
          issued.open(); await release.wait;
          return value;
        };
      });
      const work = env.process();
      await issued.wait;
      try {
        if (interruption === "cancellation") await env.state.executionService.cancel(owner, workspace, env.record.id);
        else {
          const delay = interruption === "lease loss" ? 100 : 60;
          env.advance(delay);
          // The worker's lease expiry and execution deadline are scheduled before tool dispatch.
          const timer = [...timers].find(([, ms]) => ms === delay);
          expect(timer).toBeDefined(); timer![0]();
        }
        await work;
        await unknown.wait;
        const first = (await ledger(env))[0]!.attempts[0]!;
        const evidence = () => repo.findLateEvidence(env.scope, first.invocationId, first.attemptId);
        expect(await evidence()).toMatchObject({ effect: "unknown" });
        if (interruption === "lease loss") await env.replace();
        const execution = await env.inspect(), rows = await ledger(env), budget = await repo.invocationBudget(env.scope);
        const history = await env.history();
        expect(execution?.terminalOutcome).toMatchObject(interruption === "lease loss" ? { status: "succeeded" } :
          interruption === "cancellation" ? { status: "cancelled" } : { status: "failed", code: "EXECUTION_TIMEOUT" });
        expect(rows[0]?.attempts[0]?.evidence?.effect).toBe("unknown");
        if (interruption === "lease loss") expect(rows[0]?.attempts[1]?.evidence?.effect).toBe("completed");
        release.open(); await confirmed.wait;
        expect(await evidence()).toEqual({ effect: "completed" });
        expect(await env.inspect()).toEqual(execution);
        expect(await ledger(env)).toEqual(rows);
        expect(await repo.invocationBudget(env.scope)).toEqual(budget);
        expect(await env.history()).toEqual(history);
        expect(env.adapter.dispatchCount).toBe(interruption === "lease loss" ? 2 : 1);
      } finally { release.open(); }
    });

  it("stores only schema-validated allowlisted fields and audits safe correlations", async () => {
    const env = await fixture({ first: "single-tool" });
    const marker = "synthetic-private-provider-detail";
    vi.spyOn(env.adapter, "prepare").mockResolvedValueOnce(async () => ({
      synthetic: true, minutes: 60, p95Ms: 620, providerDiagnostic: marker
    }));
    await env.process();
    const rows = await ledger(env);
    expect(env.requests[1]?.messages.find(m => m.role === "tool")).toMatchObject({
      value: { synthetic: true, minutes: 60, p95Ms: 620 } });
    expect(JSON.stringify([env.requests, await env.history(), rows])).not.toContain(marker);
    expect(JSON.stringify(rows)).not.toContain("p95Ms");
    expect((await env.inspect())?.terminalOutcome).toEqual({ status: "succeeded", summary: "Execution completed with protected tool evidence." });
    const events = (await env.state.identity.audit.listByOrganisation(owner.organisationId)).filter(event => event.action.startsWith("tool:"));
    expect(events.map(event => event.action)).toEqual(expect.arrayContaining(["tool:dispatch", "tool:issue", "tool:result", "tool:retrieve"]));
    expect(events.every(event => event.metadata.invocationId === rows[0]!.invocationId)).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/p95Ms|providerDiagnostic|functionName|private-provider/);
  });

  it.each(["missing field", "unknown field", "accessor", "nonfinite", "oversized"])(
    "preserves issued-effect evidence for %s in a malformed output", async point => {
      const env = await fixture({ first: "single-tool" });
      let issued = 0;
      vi.spyOn(env.adapter, "prepare").mockResolvedValueOnce(async () => {
        issued++;
        const result: Record<string, unknown> = { synthetic: true, minutes: 60, p95Ms: 620 };
        if (point === "missing field") delete result.minutes;
        if (point === "unknown field") result.authorization = "private";
        if (point === "accessor") Object.defineProperty(result, "minutes", { get() { throw new Error("Getter invoked"); } });
        if (point === "nonfinite") result.p95Ms = Infinity;
        if (point === "oversized") result.providerDiagnostic = "x".repeat(70_000);
        return result;
      });
      await env.process();
      expect(issued).toBe(1);
      expect(env.requests).toHaveLength(1);
      expect((await ledger(env))[0]?.attempts[0]?.evidence).toMatchObject({ effect: "completed-failure" });
      expect((await env.inspect())?.terminalOutcome).toMatchObject({ code: "INVALID_TOOL_RESPONSE" });
    });

  it.each(["connector revoked", "tool revoked", "cancellation", "lease lost"] as const)(
    "withholds publication when %s follows adapter issue", async point => {
      const env = await fixture({ first: "single-tool" });
      const issued = latch(), release = latch(), returned = latch();
      const original = env.adapter.prepare.bind(env.adapter);
      vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async req => {
        const op = await original(req);
        return async (ms, s) => { const output = await op(ms, s); issued.open(); await release.wait; returned.open(); return output; };
      });
      const work = env.process(); await issued.wait;
      try {
        if (point === "connector revoked") revokeShare(env);
        if (point === "tool revoked") await deny(env);
        if (point === "cancellation") await env.state.executionService.cancel(owner, workspace, env.record.id);
        if (point === "lease lost") env.expire();
      } finally { release.open(); await returned.wait; await work; }
      expect(env.adapter.dispatchCount).toBe(1);
      expect(env.requests).toHaveLength(1);
      expect(JSON.stringify(await env.history())).not.toContain('"p95Ms":620');
      expect((await ledger(env))[0]?.status).not.toBe("succeeded");
    });

  it.each(["after-tool-outcome", "after-pending-writes", "before-terminal"] as const)(
    "prevents replacement from replaying protected state after revocation at %s", async point => {
      const reached = latch(), release = latch();
      let arm = false, paused = false;
      const env = await fixture({ first: "single-tool", barrier: async stage => {
        if (stage === "after-tool-outcome") arm = true;
        if (arm && !paused && stage === point) { paused = true; reached.open(); await release.wait; }
      } });
      const work = env.process(); await reached.wait;
      try {
        const calls = env.requests.length;
        revokeShare(env); env.expire(); await env.replace();
        expect((await env.inspect())?.status).toBe("failed");
        expect(env.requests).toHaveLength(calls);
        expect(env.adapter.dispatchCount).toBe(1);
        expect((await ledger(env))[0]?.status).toBe("succeeded");
      } finally { release.open(); await work; }
    });

  it.each(["tool", "connector"] as const)("denies stored-result retrieval after %s permission revocation", async type => {
    const env = await fixture({ first: "single-tool", barrier: async stage => {
      if (stage === "after-tool-outcome") await deny(env, type);
    } });
    await env.process();
    expect((await env.inspect())?.status).toBe("failed");
    expect(env.requests).toHaveLength(1);
    expect(env.adapter.dispatchCount).toBe(1);
    expect((await ledger(env))[0]?.status).toBe("succeeded");
  });

  it("rejects a completed reference presented through another active execution's real capability", async () => {
    const env = await fixture({ first: "single-tool" });
    await env.process();
    const record = (await ledger(env))[0]!;
    const ref = "tool:" + record.attempts[0]!.attemptId;
    const original = env.tools.dispatch.bind(env.tools);
    let checked = false;
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce(async (ctx, req) => {
      await expect(env.tools.retrieve(ctx, record.invocationId, ref)).rejects.toThrow();
      checked = true;
      return original(ctx, req);
    });
    await env.state.executionService.create(owner, workspace, { agentProfileId: env.record.agentProfileId });
    await env.process();
    expect(checked).toBe(true);
    expect(env.adapter.dispatchCount).toBe(2);
  });

  it.each(["tool:dispatch", "tool:issue", "tool:result"] as const)("handles audit failure at %s without blind redispatch", async point => {
    const env = await fixture({ first: "single-tool" });
    const record = env.state.audit.record.bind(env.state.audit);
    vi.spyOn(env.state.audit, "record").mockImplementation(async event => {
      if (event.action === point) throw new Error("Private audit failure");
      return record(event);
    });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(point === "tool:dispatch" ? 0 : 1);
    if (point === "tool:issue") expect((await env.inspect())?.status).toBe("succeeded");
    else expect((await env.inspect())?.status).toBe("failed");
    expect(JSON.stringify(await env.inspect())).not.toContain("Private audit failure");
  });

  it("binds the prepared adapter request to the immutable hashed arguments and resource", async () => {
    const env = await fixture({ first: "single-tool" });
    const prepare = env.adapter.prepare.bind(env.adapter);
    vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async req => {
      expect(Object.isFrozen(req)).toBe(true);
      expect(Reflect.set(req.arguments, "minutes", 59)).toBe(false);
      expect(Reflect.set(req.resource, "region", "us-east-1")).toBe(false);
      return prepare(req);
    });
    await env.process();
    expect((await env.inspect())?.status).toBe("succeeded");
  });

  describe("historical checkpoint disclosure", () => {
    const history = (env: Env, actor = env.actor, scope = workspace) =>
      env.state.executionService.listCheckpoints(actor, scope, env.record.id);

    it("returns eligible tool-derived checkpoints only to the initiator in the execution scope", async () => {
      const env = await fixture({ first: "single-tool" });
      await env.process();
      const records = await history(env);
      expect(JSON.stringify(records)).toContain("p95Ms");
      expect(records).toEqual(await env.history());
      const editor = { ...env.actor, principalId: "user-alex" };
      expect((await env.state.executionService.get(editor, workspace, env.record.id)).id).toBe(env.record.id);
      await expect(history(env, editor)).rejects.toThrow("Execution not found");
      await expect(history(env, env.actor, "workspace-cloud")).rejects.toThrow("Execution not found");
      await expect(history(env, { ...env.actor, organisationId: "other" })).rejects.toThrow("Execution not found");
    });

    it.each(["tool", "connector", "share", "resource", "capability", "Independent policy"] as const)(
      "withholds checkpoint content after losing %s access and preserves metadata and history", async change => {
        const env = await fixture({ first: "single-tool", independent: change === "Independent policy" });
        await env.process();
        const stored = await history(env);
        expect(JSON.stringify(stored)).toContain("p95Ms");
        if (change === "tool" || change === "connector") await deny(env, change);
        if (change === "share") revokeShare(env);
        if (change === "resource") env.state.compositionConnectors.replace({ ...metricsScope, inventory: [] });
        if (change === "capability") env.state.compositionConnectors.replace({ ...metricsScope,
          inventory: metricsScope.inventory.map(resource => ({ ...resource, capabilities: ["read"] })) });
        if (change === "Independent policy") await env.state.governance.updateConnectorPolicy(admin,
          { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
        await expect(history(env)).rejects.toThrow("Execution not found");
        expect(await env.history()).toEqual(stored);
        const service = env.state.executionService;
        const record = await service.get(env.actor, workspace, env.record.id);
        expect(record.status).toBe("succeeded");
        expect(await service.list(env.actor, workspace)).toContainEqual(record);
        expect(JSON.stringify(record)).not.toContain("p95Ms");
      });

    it("withholds history when agent-read changes after the final IAM evaluation", async () => {
      const env = await fixture({ first: "structured" });
      await env.process();
      const repo = env.state.executionRepository, read = repo.listCheckpoints.bind(repo);
      vi.spyOn(repo, "listCheckpoints").mockImplementationOnce(async (...args) => {
        const rows = await read(...args);
        const iam = env.state.authorisation, evaluate = iam.evaluateWithValidity.bind(iam);
        vi.spyOn(iam, "evaluateWithValidity").mockImplementationOnce(async request => {
          const proof = await evaluate(request);
          await env.state.resourceGrants.add(owner, workspace, { resourceType: "agent", resourceId: env.record.agentProfileId,
            actions: ["agent:read"], effect: "deny", subjectType: "user", subjectId: env.actor.principalId, expiresAt: null });
          return proof;
        });
        return rows;
      });
      await expect(history(env)).rejects.toThrow("Execution not found");
    });

    it.each(["grant expiry", "share revocation", "runtime reset"] as const)(
      "rechecks %s after an asynchronous checkpoint read", async change => {
        const env = await fixture({ first: "single-tool", restricted: true, grantDuration: 70 });
        await env.process();
        expect(JSON.stringify(await history(env))).toContain("p95Ms");
        const repo = env.state.executionRepository, read = repo.listCheckpoints.bind(repo);
        const loaded = latch(), release = latch();
        vi.spyOn(repo, "listCheckpoints").mockImplementationOnce(async (...args) => {
          const rows = await read(...args);
          loaded.open(); await release.wait; return rows;
        });
        const response = history(env);
        await loaded.wait;
        try {
          if (change === "grant expiry") env.advance(70);
          if (change === "share revocation") revokeShare(env);
          if (change === "runtime reset") await env.runtime.reset();
        } finally { release.open(); }
        await expect(response).rejects.toThrow("Execution not found");
      });
  });

  const managedDenials: [string, (s: SyntheticConnectorScope) => SyntheticConnectorScope][] = [
    ["missing share", s => ({ ...s, shares: [] })],
    ["revoked share", s => ({ ...s, shares: s.shares.map(row => ({ ...row, status: "revoked" })) })],
    ["another organisation", s => ({ ...s, connector: { ...s.connector, ownership: { type: "organisation", organisationId: "other" } } })],
    ["another workspace share", s => ({ ...s, shares: s.shares.map(row => ({ ...row, workspaceId: "elsewhere" })) })],
    ["resource removed", s => ({ ...s, inventory: [] })],
    ["resource removed from share", s => ({ ...s, shares: s.shares.map(row => ({ ...row, resources: [] })) })],
    ["capability removed from share", s => ({ ...s, shares: s.shares.map(row => ({ ...row,
      resources: row.resources.map(r => ({ ...r, capabilities: ["read"] })) })) })],
    ["upstream capability removed", s => ({ ...s, inventory: s.inventory.map(r => ({ ...r, capabilities: ["read"] })) })],
    ["wrong resource and region pairing", s => ({ ...s, inventory: s.inventory.flatMap(r => [
      { ...r, regions: ["us-east-1"] }, { ...r, providerResourceId: "another-resource" }]) })],
    ["workspace-owned connector", s => ({ ...s, connector: { ...s.connector, ownership: {
      type: "workspace", organisationId: owner.organisationId, workspaceId: workspace } } })],
    ["disabled connector", s => ({ ...s, connector: { ...s.connector, status: "disabled" } })],
    ["personal connection", s => ({ ...s, connection: "personal" })]
  ];
  it.each(managedDenials)("denies Managed access on %s", async (_name, change) => {
    const env = await fixture({ first: "single-tool", barrier: async stage => {
      if (stage === "after-admission") env.state.compositionConnectors.replace(change(metricsScope));
    } });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(0);
    expect((await env.inspect())?.terminalOutcome).toMatchObject({ status: "failed", code: "TOOL_ACCESS_DENIED" });
  });

  it.each(["organisation policy", "workspace mode", "different workspace", "shared connector", "personal credential"] as const)(
    "denies Independent use after a change to %s", async point => {
      const env = await fixture({ independent: true, first: "single-tool", barrier: async stage => {
        if (stage !== "after-admission") return;
        if (point === "organisation policy") await env.state.governance.updateConnectorPolicy(admin, {
          allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
        else if (point === "workspace mode") await env.state.workspaces.update(owner, workspace, {
          name: "Platform", description: "", connectorAccessMode: "managed" });
        else {
          const id = "synthetic-independent-aws";
          env.state.compositionConnectors.replace({ ...metricsScope, connection: point === "personal credential" ? "personal" : "synthetic",
            connector: { ...metricsScope.connector, id, ownership: point === "shared connector" ? metricsScope.connector.ownership : {
              type: "workspace", organisationId: owner.organisationId, workspaceId: point === "different workspace" ? "other" : workspace } },
            inventory: metricsScope.inventory.map(r => ({ ...r, connectorId: id })),
            shares: metricsScope.shares.map(s => ({ ...s, connectorId: id })) });
        }
      } });
      await env.process();
      expect(env.adapter.dispatchCount).toBe(0);
      expect((await env.inspect())?.status).toBe("failed");
      expect((await env.inspect())?.compositionSnapshot.connectorBindings[0]?.mode).toBe("independent");
    });

  it.each(["tool deny", "share revoked", "capability removed", "grant expiry", "lease expiry", "cancellation", "reset"] as const)(
    "prevents issue when %s occurs during asynchronous preparation", async point => {
      const env = await fixture({ restricted: true, grantDuration: 70, first: "single-tool" });
      const reached = latch(), release = latch();
      const prepare = env.adapter.prepare.bind(env.adapter);
      vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async req => {
        reached.open(); await release.wait; return prepare(req);
      });
      const work = env.process(); await reached.wait;
      try {
        if (point === "tool deny") await deny(env);
        if (point === "share revoked") revokeShare(env);
        if (point === "capability removed") env.state.compositionConnectors.replace({ ...metricsScope, inventory: [] });
        if (point === "grant expiry") env.advance(70);
        if (point === "lease expiry") env.expire();
        if (point === "cancellation") await env.state.executionService.cancel(owner, workspace, env.record.id);
        if (point === "reset") await env.runtime.reset();
      } finally { release.open(); await work; }
      expect(env.adapter.dispatchCount).toBe(0);
    });

  it("rejects a share revision changed during resolution before the prepared request is used", async () => {
    const env = await fixture({ first: "single-tool" });
    const dir = env.state.compositionConnectors;
    const select = dir.listSharedResources.bind(dir);
    let armed = false;
    const dispatch = env.tools.dispatch.bind(env.tools);
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce((ctx, req) => { armed = true; return dispatch(ctx, req); });
    vi.spyOn(dir, "listSharedResources").mockImplementation(async (ws, id) => {
      const prior = await select(ws, id);
      if (armed) revokeShare(env);
      return prior;
    });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(0);
  });

  it.each(["hash", "operation key", "receipt", "cross-execution fence", "tool version", "resource", "forged context"] as const)(
    "rejects tampered %s at issue", async point => {
      const env = await fixture({ first: "single-tool" });
      const issue = env.tools.dispatch.bind(env.tools);
      vi.spyOn(env.tools, "dispatch").mockImplementationOnce((ctx, orig) => {
        const r = structuredClone(orig);
        const req: Dispatch = { ...r, ...(point === "hash" && { arguments: { ...r.arguments, minutes: 59 } }),
          ...(point === "operation key" && { idempotencyKey: "f".repeat(64) }),
          ...(point === "receipt" && { receipt: { ...r.receipt, ordinal: 4 } }),
          ...(point === "cross-execution fence" && { receipt: { ...r.receipt, fence: { ...r.receipt.fence, executionId: "other" } } }),
          ...(point === "tool version" && { tool: { ...tool, version: 2 } }),
          ...(point === "resource" && { resource: { id: "other" } }) };
        return issue(point === "forged context" ? { ...ctx, access: { ...ctx.access } } : ctx, req);
      });
      await env.process();
      expect(env.adapter.dispatchCount).toBe(0);
      expect((await env.inspect())?.status).toBe("failed");
    });

  it("claims a receipt once under concurrent issue and rejects it after completion", async () => {
    const env = await fixture({ first: "single-tool" });
    const issue = env.tools.dispatch.bind(env.tools);
    const failures: string[] = [];
    let captured: { ctx: ToolGatewayContext; req: Dispatch } | undefined;
    vi.spyOn(env.tools, "dispatch").mockImplementationOnce(async (ctx, req) => {
      captured = { ctx, req };
      const attempts = await Promise.allSettled([issue(ctx, req), issue(ctx, req)]);
      const success = attempts.find(r => r.status === "fulfilled");
      for (const item of attempts) if (item.status === "rejected") failures.push(item.reason.reason);
      if (success?.status !== "fulfilled") throw new Error("Missing valid issue");
      return success.value;
    });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(1);
    expect(failures).toEqual(["INVALID_RECEIPT"]);
    await expect(issue(captured!.ctx, captured!.req)).rejects.toThrow();
    expect(env.adapter.dispatchCount).toBe(1);
  });

  it.each(["missing field", "wrong type", "accessor", "prototype", "NaN", "oversized", "override", "deep"] as const)(
    "refuses %s arguments before adapter preparation", async point => {
      const env = await fixture({ first: "single-tool" });
      const issue = env.tools.dispatch.bind(env.tools), prepare = vi.spyOn(env.adapter, "prepare");
      vi.spyOn(env.tools, "dispatch").mockImplementationOnce((ctx, req) => {
        let args: ModelJsonObject = { ...req.arguments };
        if (point === "missing field") args = {};
        if (point === "wrong type") args = { ...args, minutes: "60" };
        if (point === "accessor") Object.defineProperty(args, "minutes", { enumerable: true, get() { throw new Error("Accessor executed"); } });
        if (point === "prototype") Object.setPrototypeOf(args, { minutes: 1 });
        if (point === "NaN") args = { ...args, minutes: NaN };
        if (point === "oversized") args = { ...args, functionName: "x".repeat(70_000) };
        if (point === "override") args = { ...args, endpoint: "https://invalid.test", credentialReference: "forbidden" };
        if (point === "deep") for (let i = 0; i < 40; i++) args = { child: args };
        return issue(ctx, { ...req, arguments: args });
      });
      await env.process();
      expect(prepare).not.toHaveBeenCalled();
      expect((await env.inspect())?.terminalOutcome).toMatchObject({ code: "INVALID_TOOL_RESPONSE" });
    });
});
