import { expect, it } from "vitest";
import { lambdaScoutProfile, lambdaSignal, type LambdaScoutSignal } from "@agentcontext/domain";
import { current, setupTrigger } from "./trigger-test-fixture";
import { workspace } from "./graph-test-fixture";

async function monitoring(signal: LambdaScoutSignal = "Errors", threshold = 2, handoff = false, resource = "checkout") {
  const f = await setupTrigger({ kind: "webhook" });
  const grant = f.access.targets.find(t => t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":" + resource))!;
  const { data: consent } = await f.s.connectorGovernance.create(f.issuer, workspace, f.connectorId, {
    expectedRevision: f.access.revision, principalId: f.principal.principalId, target: grant, expiresAt: Date.UTC(2026, 0, 15),
    authorisation: { kind: "background-consent", agentProfileId: lambdaScoutProfile, agentProfileVersionId: lambdaScoutProfile + "-v2",
      selectionRevision: 0, delegationId: null } }, current);
  const input = { agentProfileId: lambdaScoutProfile, agentProfileVersionId: lambdaScoutProfile + "-v2", selectionRevision: 0,
    consentIds: [consent.grants.at(-1)!.id], schedule: { kind: "interval" as const, minutes: 15 as const },
    monitoring: { signal, periodSeconds: 60 as const, lookbackMinutes: 15 } };
  const { data: trigger } = await f.s.triggers.create(f.principal, workspace, input, current);
  await f.s.scouts.configure(f.principal, workspace, trigger.id, { generation: trigger.generation, triggerVersion: 1, expectedVersion: 0,
    ...(handoff && { destination: { agentProfileId: f.input.agentProfileId, agentProfileVersionId: f.v.id, consentIds: f.input.consentIds, selectionRevision: 0 } }),
    policy: { metric: signal, unit: lambdaSignal(signal).unit, lookbackMinutes: 15, minSamples: 1, baseline: null,
      rule: { id: "limit", kind: "threshold", comparator: "gt", threshold } } }, current);
  const tick = async (ms = 900000) => {
    f.advance(ms);
    await f.s.triggers.tick();
    await f.s.executionWorker.processNext();
    return (await f.s.scouts.inspect(f.principal, workspace, trigger.id, current, "current")).data;
  };
  return { ...f, tick, trigger, consent, monitorInput: input };
}

it("uses a native read-only graph for the original occurrence even on late dispatch", async () => {
  const f = await monitoring();
  const state = await f.tick(19 * 60000);
  const [run] = await f.rows();
  expect(run?.terminalOutcome).toMatchObject({ status: "succeeded" });
  expect(state.latestMeasurement).toMatchObject({ metric: "Errors", unit: "Count", samples: 15,
    refs: [expect.stringMatching(/^tool:/u)], window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:15:00.000Z" } });
  expect(state.latestAssessment?.verdict).toBe("normal");
  expect(state.episodes).toHaveLength(0);
  expect(state.intents).toHaveLength(0);
  expect(await f.rows()).toHaveLength(1);
});

it("investigates each opening with separate Insights consent and preserves the opening across redelivery", async () => {
  const f = await monitoring("Duration", 400, true);
  for (let i = 0; i < 4; i++) expect((await f.tick()).latestAssessment?.verdict).toBe("normal");
  const opened = await f.tick();
  expect(opened.handoffs).toMatchObject([{ state: "admitted", executionStatus: "queued" }]);
  await f.s.executionWorker.processNext();
  const follow = (await f.rows()).find(r => r.agentProfileId === f.input.agentProfileId)!;
  expect(follow.terminalOutcome).toMatchObject({ status: "succeeded" });
  const report = await f.s.executionService.getResult(f.principal, workspace, follow.id, "investigation");
  expect(report).toMatchObject({ incident: opened.latestMeasurement!.window,
    resources: [{ resourceId: opened.latestMeasurement!.target.resourceId }], mode: "simulated-graph" });
  const original = (await f.rows()).find(r => r.id === opened.latestAttempt!.executionId)!;
  await f.s.scouts.terminal(original);
  expect((await f.tick()).episodes).toMatchObject([{ state: "open", anomalousCount: 2 }]);
  expect((await f.tick()).episodes).toMatchObject([{ state: "recovered" }]);
  for (let i = 0; i < 5; i++) await f.tick();
  const recur = await f.tick();
  expect(recur.episodes).toHaveLength(2);
  expect(recur.intents).toHaveLength(2);
  await f.s.executionWorker.processNext();
  const rows = await f.rows();
  expect(rows.filter(r => r.agentProfileId === f.input.agentProfileId && r.status === "succeeded")).toHaveLength(2);
  expect(rows.filter(r => r.agentProfileId === lambdaScoutProfile)).toHaveLength(13);
});

it("keeps the episode when independently reviewed Insights authority is revoked", async () => {
  const f = await monitoring("Errors", -1, true);
  await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, f.input.consentIds[0]!, f.consent.revision, current);
  const opened = await f.tick();
  expect(opened.handoffs).toMatchObject([{ state: "blocked", executionId: null }]);
  expect(opened.intents).toHaveLength(1);
  expect(await f.rows()).toHaveLength(1);
  expect(f.configuration).not.toHaveBeenCalled();
});

it("recovers interrupted investigation queue publication with its original reserved identity", async () => {
  const f = await monitoring("Errors", -1, true);
  f.advance(900000);
  await f.s.triggers.tick();
  f.enqueue.mockRejectedValueOnce(Error("Interrupted publication"));
  await expect(f.s.executionWorker.processNext()).rejects.toThrow("published to the queue");
  const follow = (await f.rows()).find(r => r.agentProfileId === f.input.agentProfileId)!;
  expect(follow.status).toBe("queued");
  await f.s.executionWorker.processNext();
  await f.s.executionWorker.processNext();
  expect((await f.rows()).filter(r => r.agentProfileId === f.input.agentProfileId)).toMatchObject([{ id: follow.id, status: "succeeded" }]);
});

it.each(["ErrorRate","Duration"] as const)("treats absent %s on the archive as indeterminate and retains the previous observation", async signal => {
  const f = await monitoring(signal, -1, false, "archive");
  await f.tick(); await f.tick();
  const before = await f.tick();
  expect(before.latestMeasurement?.complete).toBe(true);
  const missing = await f.tick();
  expect(missing.latestAssessment?.verdict).toBe("indeterminate");
  expect(missing.latestMeasurement?.id).toBe(before.latestMeasurement?.id);
  expect(missing.episodes).toMatchObject([{ state:"open" }]);
  expect(missing.intents).toHaveLength(1);
});
it("summarises retained measurements without inventing missing or overlapping totals", async () => {
  const f = await monitoring("Errors", -1);
  await f.tick();
  const state = await f.tick(45 * 60000);
  const report = state.reports![0]!;
  expect(report).toMatchObject({ cadence:"daily", eligible:2, expected:4, missing:2, coveredMinutes:30, complete:false,
    completeObservations:2, total:null, opened:1, ongoing:1 });
  const again = await f.s.scouts.inspect(f.principal,workspace,f.trigger.id,current,"current");
  expect(again.data.reports).toEqual(state.reports);
  expect(state.reports![2]).toMatchObject({ cadence:"weekly", complete:false, periodMinutes:10080 });
});

it("coalesces calendar rollovers and commits one daily and weekly report receipt per closed period", async () => {
  const f = await monitoring();
  await f.tick();
  const result = await f.tick(4 * 86400000);
  await f.s.triggers.tick();
  const scheduled = result.reports!.filter(r => r.scheduled);
  expect(scheduled.map(r => r.cadence)).toEqual(["daily", "weekly"]);
  expect(scheduled.every(r => !r.complete && r.total === null)).toBe(true);
  const audits = await f.s.identity.audit.listByOrganisation(f.principal.organisationId);
  expect(audits.filter(a => a.action === "scout:report").map(a => a.metadata.correlationId).sort()).toEqual(scheduled.map(r => r.id).sort());
});
