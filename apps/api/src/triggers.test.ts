import { expect, it, vi } from "vitest";
import { createDemoRuntime } from "@agentcontext/demo-runtime";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import type { TriggerSchedule } from "@agentcontext/domain";
import { investigator, owner, workspace } from "./graph-test-fixture";
import { simulatedGraphHandler } from "./simulated-graph";

const current = () => true;
async function setup(schedule: TriggerSchedule = { kind: "interval", minutes: 15 }) {
  let time = Date.UTC(2026, 0, 1);
  const clock = { now: () => new Date(time) };
  const hasher = { hash: async (s: string) => s, verify: async (s: string, h: string) => s === h };
  const runtime = await createDemoRuntime({ clock, hasher, tokens: { ...hasher, issue: async () => "unused" },
    executionHandlerFactory: (catalog, tools, approvals) => simulatedGraphHandler(clock, catalog, tools, undefined, approvals) });
  await runtime.load("lambda-investigation");
  const s = runtime.state;
  await s.stopWorker(); // Manual deterministic driving of the same queue and native worker.
  const issuer = { ...owner, principalId: "user-olivia" };
  await s.workspaces.addMember(owner, workspace, "olivia@example.test", "editor");
  const profile = (await s.compositionRepository.findProfile(workspace, investigator))!;
  const v = (await s.compositionRepository.findProfileVersion(investigator, profile.currentVersionId!))!;
  const connectorId = v.connectorBindings[0]!.connectorId;
  let { data: access } = await s.connectorGovernance.inspect(issuer, workspace, connectorId, current);
  for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
    access = (await s.connectorGovernance.create(issuer, workspace, connectorId, { expectedRevision: access.revision, principalId: owner.principalId,
      authorisation: { kind: "background-consent", agentProfileId: investigator, agentProfileVersionId: v.id, selectionRevision: 0, delegationId: null },
      target, expiresAt: time + 86_400_000 }, current)).data;
  }
  const input = { agentProfileId: investigator, agentProfileVersionId: v.id, selectionRevision: 0,
    consentIds: access.grants.map(g => g.id), investigation: { question: "What is the configuration of checkout?" }, schedule };
  const created = (await s.triggers.create(owner, workspace, input, current)).data;
  const enqueue = vi.spyOn(s.executionQueue, "enqueue");
  const rows = () => s.executionRepository.listByWorkspace(workspace);
  const history = async () => (await s.triggers.history(owner, workspace, created.id, current)).data;
  const revoke = () => s.connectorGovernance.revoke(issuer, workspace, connectorId, access.grants[0]!.id, access.revision, current);
  return { runtime, s, created, input, enqueue, rows, history, revoke, advance: (ms: number) => { time += ms; } };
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
