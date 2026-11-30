import { expect, it, vi } from "vitest";
import { createDemoRuntime, VirtualClock } from "@agentcontext/demo-runtime";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { awsAccessProfile, defaultConnectorRestrictions, type TriggerSchedule } from "@agentcontext/domain";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { trajectory } from "./trace-test-fixture";
import { investigator, owner, workspace } from "./graph-test-fixture";
import { simulatedGraphHandler } from "./simulated-graph";

const current = () => true;
async function setup(schedule: TriggerSchedule = { kind: "interval", minutes: 15 }, personal = false) {
  const time = Date.UTC(2026, 0, 1);
  const clock = new VirtualClock(new Date(time));
  const hasher = { hash: async (s: string) => s, verify: async (s: string, h: string) => s === h };
  const provider = new SyntheticLambdaData();
  const configuration = vi.spyOn(provider, "configuration");
  const runtime = await createDemoRuntime({ clock, hasher, syntheticLambdaData: provider, tokens: { ...hasher, issue: async () => { throw new Error("Unused"); } },
    executionHandlerFactory: (catalog, tools, approvals) => simulatedGraphHandler(clock, catalog, tools, undefined, approvals) });
  await runtime.load("lambda-investigation");
  const s = runtime.state;
  await s.stopWorker(); // Manual deterministic driving of the same queue and native worker.
  const issuer = personal ? owner : { ...owner, principalId: "user-olivia" };
  const principal = personal ? { ...owner, principalId: "user-alex" } : owner;
  await s.workspaces.addMember(owner, workspace, "olivia@example.test", "editor");
  const profile = (await s.compositionRepository.findProfile(workspace, investigator))!;
  let v = (await s.compositionRepository.findProfileVersion(investigator, profile.currentVersionId!))!;
  if (personal) {
    const ws = (await s.identity.workspaces.findById(workspace))!;
    await s.workspaces.update(owner, workspace, { name: ws.name, description: "", connectorAccessMode: "independent" });
    const local = await s.awsConnectors.create(owner, workspace, { name: "Synthetic personal checkout", accountId: "000000000000",
      partition: "aws", authentication: "temporary-session", enabledRegions: ["eu-west-1"], accessProfile: awsAccessProfile });
    await s.awsConnectors.operate(owner, workspace, local.id, { operation: "verify", expectedRevision: local.accessRevision });
    const previous = v;
    v = { ...v, version: v.version + 1, id: investigator + "-personal", tools: v.tools.map(b => b.connectorId ? { ...b, connectorId: local.id } : b),
      connectorBindings: v.connectorBindings.map(b => ({ ...b, connectorId: local.id, mode: "independent", regions: ["eu-west-1"],
        resourceIds: b.resourceIds.filter(id => id.endsWith(":checkout")) })) };
    expect(await s.compositionRepository.appendVersion(v, previous.id)).toBe("updated");
  }
  const connectorId = v.connectorBindings[0]!.connectorId;
  let { data: access } = await s.connectorGovernance.inspect(issuer, workspace, connectorId, current);
  for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
    let delegationId: string | null = null;
    const expiresAt = time + (personal ? 3_000_000 : 86_400_000);
    if (personal) {
      access = (await s.connectorGovernance.create(issuer, workspace, connectorId, { expectedRevision: access.revision, principalId: principal.principalId,
        authorisation: { kind: "delegation", purposes: ["background"] }, target, expiresAt }, current)).data;
      delegationId = access.grants.at(-1)!.id;
    }
    access = (await s.connectorGovernance.create(issuer, workspace, connectorId, { expectedRevision: access.revision, principalId: principal.principalId,
      authorisation: { kind: "background-consent", agentProfileId: investigator, agentProfileVersionId: v.id, selectionRevision: 0, delegationId },
      target, expiresAt }, current)).data;
  }
  const input = { agentProfileId: investigator, agentProfileVersionId: v.id, selectionRevision: 0,
    consentIds: access.grants.filter(g => g.authorisation.kind === "background-consent").map(g => g.id), investigation: { question: "What is the configuration of checkout?" }, schedule };
  const created = (await s.triggers.create(principal, workspace, input, current)).data;
  const enqueue = vi.spyOn(s.executionQueue, "enqueue");
  const rows = () => s.executionRepository.listByWorkspace(workspace);
  const history = async () => (await s.triggers.history(principal, workspace, created.id, current)).data;
  const revoke = () => s.connectorGovernance.revoke(issuer, workspace, connectorId, access.grants[0]!.id, access.revision, current);
  return { runtime, s, created, input, enqueue, rows, history, revoke, configuration, issuer, principal, connectorId, access, v, advance: (ms: number) => clock.advance(ms) };
}
it("admits one due occurrence through the native Lambda graph and correlates eligible evidence", async () => {
  const f = await setup();
  await f.s.triggers.tick();
  expect(await f.rows()).toHaveLength(0);
  f.advance(900_000);
  await f.s.triggers.tick();
  await f.s.triggers.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  const [run] = await f.rows();
  expect(run).toMatchObject({ principalId: owner.principalId, trigger: { triggerId: f.created.id, version: 1 },
    compositionSnapshot: { agentProfileVersionId: investigator + "-v2" } });
  await f.s.executionWorker.processNext();
  const [done] = await f.rows();
  expect(done?.terminalOutcome?.status).toBe("succeeded");
  const result = InvestigationReportDto.parse(await f.s.executionService.getResult(owner, workspace, run!.id));
  expect(result.mode).toBe("simulated-graph");
  expect(result.evidence.map(e => e.tool.id)).toEqual(["lambda-list", "lambda-config"]);
  expect(done!.budget.tokens.consumed).toBeGreaterThan(0);
  expect(f.configuration).toHaveBeenCalledTimes(1);
  const trace = trajectory(f.s, done!).map(e => e.detail);
  expect(trace.filter(d => d.kind === "gateway" && d.stage === "adapter-entered")).toHaveLength(2);
  expect(trace).toContainEqual(expect.objectContaining({ kind: "trigger-dispatch", occurrenceId: run!.correlationId }));
  expect(trace).toContainEqual(expect.objectContaining({ kind: "connector", purpose: "background", consentIds: [expect.any(String)] }));
  expect(trace.filter(d => d.kind === "connector" && d.purpose === "interactive")).toEqual([]);
  expect(await f.history()).toMatchObject([{ id: run!.trigger!.occurrenceId, status: "dispatched", executionId: run!.id }]);
  await expect(f.s.executionService.getResult({ ...owner, principalId: "user-alex" }, workspace, run!.id)).rejects.toThrow();
  const events = await f.s.identity.audit.listByOrganisation(owner.organisationId);
  expect(events).toContainEqual(expect.objectContaining({ action: "trigger:dispatch", requestId: run!.correlationId, metadata: expect.objectContaining({ correlationId: run!.id }) }));
});
it("recovers queue publication with the reserved occurrence identity and coalesces overlaps", async () => {
  const f = await setup();
  f.advance(8 * 3_600_000);
  f.enqueue.mockRejectedValueOnce(new Error("queue offline"));
  await expect(f.s.triggers.tick()).rejects.toThrow();
  expect(await f.rows()).toHaveLength(1);
  await f.s.triggers.tick();
  expect(await f.rows()).toHaveLength(1);
  f.advance(900_000);
  await f.s.triggers.tick();
  expect((await f.history()).map(o => o.status)).toEqual(["dispatched", "skipped"]);
  f.advance(-3_600_000);
  await f.s.triggers.tick();
  expect(await f.rows()).toHaveLength(1);
});
it("blocks withdrawn consent before admission and queue publication", async () => {
  const f = await setup();
  await f.revoke(); f.advance(900_000);
  await f.s.triggers.tick();
  expect(await f.rows()).toHaveLength(0);
  expect(f.enqueue).not.toHaveBeenCalled();
  const audit = await f.s.identity.audit.listByOrganisation(owner.organisationId);
  expect(audit.filter(e => e.action === "trigger:blocked")).toHaveLength(1);
});

it.each(["profile", "private selection", "expiry", "credential", "agent permission", "principal departed", "organisation restriction", "tool policy", "delegation", "credential owner departed"])(
  "denies admission and publication after %s changes", async fault => {
    const f = await setup(undefined, ["delegation", "credential owner departed", "credential"].includes(fault));
    const { s, issuer, principal, connectorId, access, v } = f;
    if (fault === "profile") await s.compositionRepository.appendVersion({ ...v, version: v.version + 1, id: v.id + "-new" }, v.id);
    if (fault === "private selection") await s.management.select(principal, workspace, investigator, { expectedVersionId: v.id, expectedRevision: 0, skill: null });
    if (fault === "expiry") f.advance(86_400_000);
    if (fault === "credential") await s.connectorGovernance.revoke(issuer, workspace, connectorId, null, access.revision, current);
    if (fault === "delegation") await f.revoke();
    if (fault === "principal departed" || fault === "credential owner departed") {
      const substitute = { ...owner, principalId: "user-olivia" };
      const member = (await s.identity.memberships.findByWorkspaceAndUser(workspace, substitute.principalId))!;
      await s.workspaces.changeMemberRole(owner, workspace, member.id, "owner");
      await s.workspaces.removeMember(substitute, workspace, (await s.identity.memberships.findByWorkspaceAndUser(workspace, owner.principalId))!.id);
    }
    if (fault === "agent permission") await s.resourceGrants.add(owner, workspace, { subjectType: "user", subjectId: principal.principalId,
      resourceType: "agent", resourceId: investigator, actions: ["agent:execute"], effect: "deny", expiresAt: null });
    if (fault === "organisation restriction") await s.governance.updateConnectorPolicy(issuer, { allowIndependentConnectors: true,
      expectedAllowIndependentConnectors: true, expectedRevision: 0, restrictions: { ...defaultConnectorRestrictions, allowBackground: false } });
    if (fault === "tool policy") await s.toolPolicies.save(owner, workspace, { name: "Block configuration reads", subject: { kind: "members" },
      tool: { kind: "exact", id: "lambda-config", version: 2 }, agentProfileId: investigator, scope: { kind: "any" },
      effect: "deny", status: "active", expiresAt: null }, current);
    f.advance(900_000); await s.triggers.tick();
    expect(await f.rows()).toHaveLength(0);
    expect(f.enqueue).not.toHaveBeenCalled();
    expect((await s.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "trigger:blocked")).toHaveLength(1);
    if (fault === "organisation restriction") {
      await s.governance.updateConnectorPolicy(issuer, { allowIndependentConnectors: true, expectedAllowIndependentConnectors: true,
        expectedRevision: 1, restrictions: defaultConnectorRestrictions });
      await s.triggers.tick(); expect(await f.rows()).toHaveLength(0);
      const restored = (await s.triggers.inspect(owner, workspace, f.created.id, current)).data;
      expect(restored.status).toBe("blocked");
      await s.triggers.change(owner, workspace, restored.id, "resume", restored.revision, restored.generation, current);
      f.advance(900_000); await s.triggers.tick(); expect(await f.rows()).toHaveLength(1);
    }
  });

it("reauthorises inside the Tool Gateway after preparation and before provider issue", async () => {
  const f = await setup();
  f.advance(900_000); await f.s.triggers.tick();
  const audit = f.s.audit.record.bind(f.s.audit);
  let withdrew = false;
  vi.spyOn(f.s.audit, "record").mockImplementation(async event => {
    await audit(event);
    if (!withdrew && event.action === "tool:dispatch" && event.resourceId === "lambda-config") {
      withdrew = true; await f.revoke();
    }
  });
  await f.s.executionWorker.processNext();
  expect(withdrew).toBe(true);
  expect(f.configuration).not.toHaveBeenCalled();
  const [done] = await f.rows(); expect(done?.status).toBe("failed");
  await expect(f.s.executionService.observation(owner, workspace, done!.id, undefined, current).then(read => read())).rejects.toThrow();
});

it("fences a failed preparation with an immutable update, pause, resume and cancel", async () => {
  const f = await setup();
  const { s, created, input } = f;
  const inspect = async () => (await s.triggers.inspect(owner, workspace, created.id, current)).data;
  f.advance(900_000);
  vi.spyOn(s.executionRepository, "create").mockRejectedValueOnce(new Error("admission interrupted"));
  await expect(s.triggers.tick()).rejects.toThrow();
  expect(await f.rows()).toHaveLength(0);
  await expect(s.triggers.change(owner, workspace, created.id, "pause", created.revision, created.generation, current)).rejects.toThrow();
  await s.triggers.change(owner, workspace, created.id, "version", (await inspect()).revision, created.generation, current,
    { ...input, schedule: { kind: "interval", minutes: 60 } });
  expect((await f.history())[0]).toMatchObject({ status: "skipped", reason: "CONFIGURATION_CHANGED", version: 1 });
  await s.triggers.change(owner, workspace, created.id, "pause", (await inspect()).revision, created.generation, current);
  f.advance(3_600_000); await s.triggers.tick(); expect(await f.rows()).toHaveLength(0);
  await s.triggers.change(owner, workspace, created.id, "resume", (await inspect()).revision, created.generation, current);
  f.advance(3_600_000); await s.triggers.tick(); expect(await f.rows()).toHaveLength(1);
  await s.triggers.change(owner, workspace, created.id, "cancel", (await inspect()).revision, created.generation, current);
  f.advance(3_600_000); await s.triggers.tick(); expect(await f.rows()).toHaveLength(1);
  await f.runtime.reset(); expect(await f.runtime.state.triggers.list(owner, workspace, current)).toMatchObject({ data: [] });
  await expect(s.triggers.inspect(owner, workspace, created.id, current)).rejects.toThrow();
});
it("completes a one-time occurrence once and refuses resumption", async () => {
  const f = await setup({ kind: "once", at: "2026-01-01T00:01:00.000Z" });
  f.advance(59_999); await f.s.triggers.tick(); expect(await f.rows()).toHaveLength(0);
  f.advance(1); await f.s.triggers.tick(); await f.s.triggers.tick();
  const completed = (await f.s.triggers.inspect(owner, workspace, f.created.id, current)).data;
  expect(completed.status).toBe("completed"); expect(f.enqueue).toHaveBeenCalledTimes(1);
  await expect(f.s.triggers.change(owner, workspace, completed.id, "resume", completed.revision, completed.generation, current)).rejects.toThrow();
});
it("replays an interrupted dispatch audit without a second logical execution or provider read", async () => {
  const f = await setup();
  const commit = f.s.identity.commitTrigger.bind(f.s.identity);
  let fail = true;
  vi.spyOn(f.s.identity, "commitTrigger").mockImplementation((event, apply) => {
    if (fail && event.action === "trigger:dispatch") { fail = false; throw new Error("dispatch acknowledgement lost"); }
    return commit(event, apply);
  });
  f.advance(900_000);
  await expect(f.s.triggers.tick()).rejects.toThrow();
  await f.s.triggers.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(2);
  expect(await f.rows()).toHaveLength(1);
  await f.s.executionWorker.processNext(); await f.s.executionWorker.processNext();
  expect(f.configuration).toHaveBeenCalledTimes(1);
  expect(await f.history()).toHaveLength(1);
  const [done] = await f.rows(); expect(done?.workerAttempts).toBe(1);
});
it("limits each tick to sixteen occurrences", async () => {
  const f = await setup();
  for (let i = 0; i < 16; i++) await f.s.triggers.create(owner, workspace, f.input, current);
  f.advance(900_000);
  expect(await f.s.triggers.tick()).toBe(0);
  expect(await f.rows()).toHaveLength(16);
  await f.s.triggers.tick(); expect(await f.rows()).toHaveLength(17);
});
it("rejects interactive-only grants, missing consent, and a revoked grant even if a replacement exists", async () => {
  const f = await setup(undefined, true);
  const target = f.access.grants[0]!.target;
  const delegated = (await f.s.connectorGovernance.create(f.issuer, workspace, f.connectorId, {
    expectedRevision: f.access.revision, principalId: f.principal.principalId, target, expiresAt: Date.UTC(2026, 0, 1) + 3_000_000,
    authorisation: { kind: "delegation", purposes: ["interactive"] } }, current)).data;
  for (const ids of [[], [delegated.grants.at(-1)!.id]]) {
    await expect(f.s.triggers.create(f.principal, workspace, { ...f.input, consentIds: ids }, current)).rejects.toThrow();
  }
  const old = delegated.grants.find(g => g.authorisation.kind === "background-consent")!;
  const revoked = (await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, old.id, delegated.revision, current)).data;
  await f.s.connectorGovernance.create(f.issuer, workspace, f.connectorId, { expectedRevision: revoked.revision,
    authorisation: old.authorisation, expiresAt: old.expiresAt, principalId: old.principalId, target: old.target }, current);
  f.advance(900_000); await f.s.triggers.tick();
  expect(await f.rows()).toHaveLength(0); expect(f.enqueue).not.toHaveBeenCalled();
  const read = await f.s.triggers.inspect(f.principal, workspace, f.created.id, current);
  expect(read.data).toMatchObject({ status: "blocked", input: null });
  expect(JSON.stringify(read.data)).not.toContain(old.id);
});

it("rejects the native Jira write profile at trigger creation", async () => {
  const f = await setup();
  await f.runtime.load("jira-follow-up");
  const s = f.runtime.state;
  const profile = (await s.compositionRepository.findProfile(workspace, "agent-checkout-follow-up"))!;
  await expect(s.triggers.create(owner, workspace, { ...f.input, agentProfileId: profile.id,
    agentProfileVersionId: profile.currentVersionId! }, current)).rejects.toThrow();
  expect(s.executionQueue.pendingCount()).toBe(0);
  expect(await s.executionRepository.listByWorkspace(workspace)).toHaveLength(0);
});
