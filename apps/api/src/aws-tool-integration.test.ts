import { describe, expect, it, vi } from "vitest";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";

const admin = { ...owner, principalId: "user-olivia" };
const connector = "connector-northstar-aws";
type Env = Awaited<ReturnType<typeof fixture>>;

async function revoke(env: Env) {
  const share = env.state.awsRepository.get(connector)!.shares.find(s => s.workspaceId === workspace)!;
  return env.state.awsConnectors.share(admin, connector, { workspaceId: workspace, expectedRevision: share.revision, status: "revoked" });
}
async function disable(env: Env) {
  return env.state.awsConnectors.operate(admin, null, connector, { operation: "disable",
    expectedRevision: env.state.awsRepository.get(connector)!.accessRevision });
}
async function remove(env: Env, kind: "resource" | "capability") {
  env.state.awsProvider.script(connector, [kind === "resource" ?
    { stage: "region", kind: "remove-resource", region: "eu-west-1", name: "checkout" } :
    { stage: "region", kind: "remove-capability", region: "eu-west-1", name: "checkout", capability: "cloudwatch:metrics" }]);
  const record = env.state.awsRepository.get(connector)!;
  const verified = await env.state.awsConnectors.operate(admin, null, connector, { operation: "verify", expectedRevision: record.accessRevision });
  expect(verified.status).toBe("connected");
}

describe("M3.8 AWS lifecycle through the protected graph", () => {
  it.each([false, true])("issues checkout metrics using a verified connector (Independent=%s)", async independent => {
    const env = await fixture({ first: "single-tool", independent });
    const binding = env.record.compositionSnapshot.connectorBindings[0]!;
    const record = env.state.awsRepository.get(binding.connectorId)!;
    expect(record.status).toBe("connected");
    expect(record.probes.find(p => p.region === "eu-west-1" && p.capability === "cloudwatch:metrics")?.outcome).toBe("verified");
    await env.process();
    expect(env.adapter.dispatchCount).toBe(1);
    expect((await env.inspect())?.status).toBe("succeeded");
  });
  it.each(["share", "resource", "capability", "disable", "policy", "workspace mode", "pending setup"] as const)(
    "denies issue when %s changes between admission and the prepared adapter call", async fault => {
      const env = await fixture({ first: "single-tool", independent: fault === "policy" });
      const reached = latch(), resume = latch(), prepare = env.adapter.prepare.bind(env.adapter);
      vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async req => { reached.open(); await resume.wait; return prepare(req); });
      const work = env.process(); await reached.wait;
      try {
        if (fault === "share") await revoke(env);
        if (fault === "resource" || fault === "capability") await remove(env, fault);
        if (fault === "disable") await disable(env);
        if (fault === "policy") await env.state.governance.updateConnectorPolicy(admin, { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
        if (fault === "workspace mode") await env.state.workspaces.update(owner, workspace, { name: "Platform", description: "", connectorAccessMode: "independent" });
        if (fault === "pending setup") await env.state.awsConnectors.operate(admin, null, connector, { operation: "configure",
          expectedRevision: env.state.awsRepository.get(connector)!.accessRevision, settings: { name: "Reconfigure", enabledRegions: ["us-east-1"] } });
      } finally { resume.open(); await work; }
      expect(env.adapter.dispatchCount).toBe(0);
      expect((await env.inspect())?.status).toBe("failed");
      await expect(env.state.compositionValidator.pin(env.record.agentProfileId, workspace, owner)).rejects.toThrow();
      expect((await env.inspect())?.compositionSnapshot).toEqual(env.record.compositionSnapshot);
    });
  it.each(["disable", "revoke"] as const)("withholds a returned result after %s despite an already-issued operation", async fault => {
    const env = await fixture({ first: "single-tool" }), reached = latch(), resume = latch();
    const prepare = env.adapter.prepare.bind(env.adapter);
    vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async request => {
      const op = await prepare(request);
      return async (ms, signal) => { const value = await op(ms, signal); reached.open(); await resume.wait; return value; };
    });
    const work = env.process(); await reached.wait;
    try { if (fault === "disable") await disable(env); else await revoke(env); } finally { resume.open(); await work; }
    expect(env.adapter.dispatchCount).toBe(1);
    expect(env.requests).toHaveLength(1);
    expect(JSON.stringify(await env.history())).not.toContain("p95Ms");
    expect((await env.inspect())?.status).toBe("failed");
  });
  it("withholds protected replay on a replacement worker after share revocation", async () => {
    const reached = latch(), resume = latch();
    const env = await fixture({ first: "single-tool", barrier: async point => {
      if (point === "after-tool-outcome") { reached.open(); await resume.wait; }
    } });
    const work = env.process(); await reached.wait;
    try { await revoke(env); env.expire(); await env.replace(); } finally { resume.open(); await work; }
    expect(env.requests).toHaveLength(1);
    expect(env.adapter.dispatchCount).toBe(1);
    expect((await env.inspect())?.status).toBe("failed");
    expect((await env.state.executionRepository.toolInvocations.listInvocations(env.scope))[0]?.status).toBe("succeeded");
  });
  it("keeps a Managed checkout available for a new invocation when Independent connectors are prohibited", async () => {
    const env = await fixture({ first: "single-tool" }), oldRevision = env.state.compositionConnectors.revision();
    await env.state.governance.updateConnectorPolicy(admin, { expectedAllowIndependentConnectors: true, allowIndependentConnectors: false });
    expect(env.state.compositionConnectors.revision()).toBeGreaterThan(oldRevision);
    await env.process();
    expect(env.adapter.dispatchCount).toBe(1);
    expect((await env.inspect())?.status).toBe("succeeded");
  });
  it("retains historical records while denying disclosure through a revoked connector", async () => {
    const env = await fixture({ first: "single-tool" });
    await env.process();
    const read = () => env.state.executionService.listCheckpoints(owner, workspace, env.record.id);
    const before = await read(), record = await env.inspect();
    expect(JSON.stringify(before)).toContain("p95Ms");
    await disable(env);
    await expect(read()).rejects.toThrow("Execution not found");
    expect(await env.history()).toEqual(before);
    expect(await env.inspect()).toEqual(record);
  });

  it("denies issue at exclusive session expiry while the worker's lease and deadline are still current", async () => {
    const env = await fixture({ first: "single-tool", independent: true, sessionRemainingMs: 40 });
    const prepare = env.adapter.prepare.bind(env.adapter);
    vi.spyOn(env.adapter, "prepare").mockImplementationOnce(async (...args) => {
      const operation = await prepare(...args);
      env.advance(40);
      return operation;
    });
    await env.process();
    expect(env.adapter.dispatchCount).toBe(0);
    expect((await env.inspect())?.status).toBe("failed");
    expect(await env.state.awsConnectors.discover(owner, workspace)).toEqual([]);
    await expect(env.state.compositionValidator.pin(env.record.agentProfileId, workspace, owner)).rejects.toThrow();
  });

  it("denies protected replay on replacement after session expiry and preserves the original ledger outcome", async () => {
    const entered = latch(), release = latch();
    const env = await fixture({ first: "single-tool", independent: true, sessionRemainingMs: 100,
      barrier: async stage => { if (stage === "after-tool-outcome") { entered.open(); await release.wait; } } });
    const work = env.process(); await entered.wait;
    try { env.expire(); await env.replace(); } finally { release.open(); await work; }
    expect(env.requests).toHaveLength(1);
    expect(env.adapter.dispatchCount).toBe(1);
    expect((await env.inspect())?.status).toBe("failed");
    expect((await env.state.executionRepository.toolInvocations.listInvocations(env.scope))[0]?.status).toBe("succeeded");
  });

  it("denies historical checkpoint disclosure after expiry and rollback without altering stored content", async () => {
    const env = await fixture({ first: "single-tool", independent: true, sessionRemainingMs: 20 });
    await env.process();
    const read = () => env.state.executionService.listCheckpoints(owner, workspace, env.record.id);
    const before = await read();
    expect(JSON.stringify(before)).toContain("p95Ms");
    env.advance(20);
    await expect(read()).rejects.toThrow("Execution not found");
    env.advance(-10);
    await expect(read()).rejects.toThrow("Execution not found");
    expect(await env.history()).toEqual(before);
    expect((await env.inspect())?.status).toBe("succeeded");
  });
});
