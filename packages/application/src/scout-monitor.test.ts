import { expect, it } from "vitest";
import { InMemoryScouts } from "@agentcontext/adapters-mock";
import { scoutLimits, scoutWindow, type AuditEvent, type ScoutDefinition, type ScoutVersion } from "@agentcontext/domain";
import { AuditService } from "./audit";
import { ScoutMonitor } from "./scout-monitor";

async function fixture() {
  const epoch = Date.UTC(2026, 0, 1), now = new Date(epoch + 86_400_000).toISOString();
  const clock = { now: () => new Date(now) }, log: AuditEvent[] = [];
  let seq = 0, before = () => {}, after = () => {};
  const audit = new AuditService({ append: async e => { log.push(e); }, listByOrganisation: async () => log }, clock,
    { next: prefix => prefix + "-" + ++seq });
  const repo = new InMemoryScouts(async (events, apply) => {
    before();
    if (!apply()) return false;
    log.push(...events);
    after();
    return true;
  });
  const s: ScoutDefinition = { id: "scout", triggerId: "trigger", version: 1, revision: 1, ownerId: "owner", principalId: "owner",
    workspaceId: "ws", organisationId: "org", generation: 1, createdAt: now, updatedAt: now };
  const v: ScoutVersion = { version: 1, triggerVersion: 1, occurrenceOffset: 0, archetype: { id: "scout", version: 1 },
    agentProfileId: "agent", agentProfileVersionId: "agent-v1", target: { connectorId: "machine", resourceId: "fridge", region: "depot" },
    metric: "temperature", unit: "C", lookbackMinutes: 15, minSamples: 1, baseline: null, rule: { id: "warm", kind: "threshold", comparator: "gt", threshold: 4 } };
  await repo.commit({ definition: s, versions: [v], readings: [], episodes: [], intents: [] }, 0, [], () => true);
  const monitor = new ScoutMonitor(repo, clock, audit);
  const read = (n: number, value: number | null | "failed", due = n, current = () => true) => {
    const dueAt = new Date(epoch + due * 60_000).toISOString(), window = scoutWindow(dueAt, 15);
    return monitor.accept(s, v, { occurrenceId: "occ-" + n, executionId: "run-" + n, dueAt, completedAt: dueAt },
      value === null || value === "failed" ? value : { window, target: v.target, metric: v.metric, unit: v.unit, observedAt: dueAt, samples: 1, complete: true, value,
        refs: ["ref-" + n] }, current);
  };
  return { read, state: () => repo.get(s.id)!, log, before: (fn: () => void) => { before = fn; }, after: (fn: () => void) => { after = fn; } };
}

it("persists the six unique readings and the two opening intents across a complete lifecycle", async () => {
  const f = await fixture();
  await f.read(1, 0);
  expect(f.state().intents).toHaveLength(0);
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => f.read(2, 5)));
  expect(new Set(concurrent.map(r => r.observation.id)).size).toBe(1);
  expect(f.state().readings).toHaveLength(2);
  const duplicate = await f.read(2, 0);
  expect(duplicate).toEqual(concurrent[0]);
  await f.read(3, 6);
  await f.read(4, null);
  expect(f.state().episodes).toMatchObject([{ state: "open", anomalousCount: 2 }]);
  expect(f.state().intents).toHaveLength(1);
  await f.read(5, 4);
  await f.read(6, 5);
  const row = f.state();
  expect(row.readings.map(r => r.assessment.verdict)).toEqual(["normal", "anomalous", "anomalous", "indeterminate", "normal", "anomalous"]);
  expect(row.episodes).toMatchObject([{ state: "recovered", recoveryObservationId: row.readings[4]!.observation.id }, { state: "open" }]);
  expect(row.intents.map(i => i.episodeId)).toEqual(row.episodes.map(e => e.id));
  expect(new Set(row.intents.map(i => i.id)).size).toBe(2);
  expect(f.log.filter(e => e.action === "scout:intent")).toHaveLength(2);
});

it("requires a fresh valid normal observation to recover an episode after failure", async () => {
  const f = await fixture();
  await f.read(1, 5);
  await f.read(3, "failed");
  await f.read(2, 0);
  expect(f.state().episodes).toMatchObject([{ state: "open", recoveryObservationId: null }]);
  const recovered = await f.read(4, 0);
  expect(f.state().episodes).toMatchObject([{ state: "recovered", recoveryObservationId: recovered.observation.id, anomalousCount: 1 }]);
  expect(f.state().intents).toHaveLength(1);
  expect(f.log.filter(e => e.action === "scout:recover")).toHaveLength(1);
});

it("retains late and equal-end assessments without revising a newer episode", async () => {
  const f = await fixture();
  await f.read(5, 8);
  await f.read(3, 0);
  await f.read(6, 0, 5);
  expect(f.state().readings.map(r => r.disposition)).toEqual(["current", "historical", "historical"]);
  expect(f.state().episodes).toMatchObject([{ state: "open", anomalousCount: 1 }]);
});

it("recovers on either side of atomic publication, including a lost acknowledgement", async () => {
  const f = await fixture();
  f.before(() => { throw Error("before commit"); });
  await expect(f.read(1, 8)).rejects.toThrow("before commit");
  expect(f.state()).toMatchObject({ readings: [], episodes: [], intents: [] });
  f.before(() => {});
  f.after(() => { throw Error("lost acknowledgement"); });
  await expect(f.read(1, 8)).rejects.toThrow("lost acknowledgement");
  f.after(() => {});
  await f.read(1, 8);
  const row = f.state();
  expect([row.readings.length, row.episodes.length, row.intents.length]).toEqual([1, 1, 1]);
});
it("rechecks authority at the joint episode and intent write", async () => {
  const f = await fixture();
  let allowed = true;
  f.before(() => { allowed = false; });
  await expect(f.read(1, 8, 1, () => allowed)).rejects.toThrow("unavailable");
  expect(f.state()).toMatchObject({ readings: [], episodes: [], intents: [] });
});
it("fails closed at capacity and continues to recognise the first observation", async () => {
  const f = await fixture();
  const first = await f.read(0, 8);
  for (let n = 1; n < scoutLimits.observations; n++) await f.read(n, 8);
  await expect(f.read(scoutLimits.observations, 8)).rejects.toThrow("full");
  expect(await f.read(0, 8)).toEqual(first);
  expect(f.state().readings).toHaveLength(scoutLimits.observations);
  expect(f.state().intents).toHaveLength(1);
});
