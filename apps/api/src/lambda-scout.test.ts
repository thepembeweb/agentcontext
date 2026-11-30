import { expect, it } from "vitest";
import { lambdaScoutProfile, lambdaSignal, type LambdaScoutSignal } from "@agentcontext/domain";
import { current, setupTrigger } from "./trigger-test-fixture";
import { workspace } from "./graph-test-fixture";

async function monitoring(signal: LambdaScoutSignal = "Errors", threshold = 2) {
  const f = await setupTrigger({ kind: "webhook" });
  const grant = f.access.targets.find(t => t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":checkout"))!;
  const { data: consent } = await f.s.connectorGovernance.create(f.issuer, workspace, f.connectorId, {
    expectedRevision: f.access.revision, principalId: f.principal.principalId, target: grant, expiresAt: Date.UTC(2026, 0, 2),
    authorisation: { kind: "background-consent", agentProfileId: lambdaScoutProfile, agentProfileVersionId: lambdaScoutProfile + "-v2",
      selectionRevision: 0, delegationId: null } }, current);
  const input = { agentProfileId: lambdaScoutProfile, agentProfileVersionId: lambdaScoutProfile + "-v2", selectionRevision: 0,
    consentIds: [consent.grants.at(-1)!.id], schedule: { kind: "interval" as const, minutes: 15 as const },
    monitoring: { signal, periodSeconds: 60 as const, lookbackMinutes: 15 } };
  const { data: trigger } = await f.s.triggers.create(f.principal, workspace, input, current);
  await f.s.scouts.configure(f.principal, workspace, trigger.id, { generation: trigger.generation, triggerVersion: 1, expectedVersion: 0,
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
