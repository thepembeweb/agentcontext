import { expect, it, vi } from "vitest";
import { ScoutInspectionDto } from "@agentcontext/contracts";
import { owner, workspace } from "./graph-test-fixture";
import { current, setupTrigger } from "./trigger-test-fixture";
import { trajectory } from "./trace-test-fixture";

const policy = { metric: "verified-minutes", unit: "Minutes", lookbackMinutes: 15, minSamples: 1, baseline: null,
  rule: { id: "coverage", kind: "threshold" as const, comparator: "gte" as const, threshold: 0 } };
async function fixture() {
  const f = await setupTrigger(undefined, false, "How many errors did checkout observe in the last 15 minutes?");
  const configure = (expectedVersion: number, triggerVersion = 1) => f.s.scouts.configure(owner, workspace, f.created.id,
    { generation: f.created.generation, triggerVersion, expectedVersion, policy }, current);
  await configure(0);
  const inspect = async () => ScoutInspectionDto.parse((await f.s.scouts.inspect(owner, workspace, f.created.id, current)).data);
  const due = async () => { f.advance(900_000); await f.s.triggers.tick(); await f.s.triggers.tick(); };
  return { ...f, configure, inspect, due };
}

it("consumes a native scheduled result and replay through the queue with one opening intent", async () => {
  const f = await fixture();
  await f.due();
  await f.s.executionWorker.processNext();
  const [done] = await f.rows();
  expect(done!.terminalOutcome?.status).toBe("succeeded");
  const original = done!.trigger!;
  await Promise.all(Array.from({ length: 3 }, () => f.s.scouts.consume(f.created.id, 1, original.occurrenceId, done!.id)));
  const state = await f.inspect();
  expect(state.readings).toHaveLength(1);
  expect(state.readings[0]).toMatchObject({ observation: { value: 15, samples: 15, complete: true, occurrenceId: original.occurrenceId,
    executionId: done!.id, refs: [expect.stringMatching(/^tool:/u)], window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T00:15:00.000Z" } },
    assessment: { verdict: "anomalous" } });
  expect(state.intents).toMatchObject([{ status: "pending", recipientId: owner.principalId, episodeId: state.episodes[0]!.id }]);
  expect(state.investigationIntents[0]).toMatchObject({ executionId: done!.id, principalId: owner.principalId, refs: state.intents[0]!.refs });
  expect(await f.history()).toHaveLength(1);
  expect(await f.rows()).toHaveLength(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(trajectory(f.s, done!).filter(e => e.detail.kind === "scout-observation")).toHaveLength(1);
  const logs = await f.s.identity.audit.listByOrganisation(owner.organisationId);
  expect(logs.filter(e => e.action === "scout:intent")).toHaveLength(1);
  expect(logs.filter(e => e.action === "scout:observe")).toHaveLength(1);
});
