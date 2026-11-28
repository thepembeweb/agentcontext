import { expect, test } from "@playwright/test";
import { executionCursor, ExecutionEventDto, type RunPage, type RunSummary } from "@agentcontext/contracts";
import { applyPage, type RunTrace } from "../src/run-events";

const at = "2026-01-01T00:00:00.000Z";
const dim = { limit: null, reserved: 0, consumed: 0, available: null, unknownUsage: false, overflow: false };
const run: RunSummary = {
  id: "run",
  agentProfileId: "profile",
  simulationGeneration: 2,
  status: "running",
  revision: 2,
  createdAt: at,
  startedAt: at,
  completedAt: null,
  cancellationRequestedAt: null,
  workerAttempts: 1,
  budget: { tokens: dim, costUsdMicros: dim, revision: 0, usageOverflow: false },
  profileVersion: 1,
  kind: "investigation",
  failureCode: null
};
const first: RunTrace = { sequence: 0, events: [], truncated: false, run };
const event = (n: number) =>
  ExecutionEventDto.parse({
    executionId: run.id,
    generation: 2,
    sequence: n,
    eventId: executionCursor(run.id, 2, n),
    occurredAt: at,
    type: "checkpoint",
    ordinal: n
  });
const page = (...seq: number[]): RunPage => ({ run, events: seq.map(event), more: false, floor: 0, reset: false });
test("reduces overlapping replay and reconnect without duplicates and rejects gaps or another scope", () => {
  const state = applyPage(first, page(1, 2));
  expect(applyPage(state, page(1, 2))).toEqual(state);
  expect(applyPage(state, page(2, 3)).events.map((e) => e.sequence)).toEqual([1, 2, 3]);
  expect(() => applyPage(state, page(4, 3))).toThrow("gap");
  expect(() => applyPage(state, { ...page(3), run: { ...run, id: "other" } })).toThrow("scope");
  expect(() => applyPage(state, { ...page(3), events: [{ ...event(3), generation: 1 }] })).toThrow("identity");
  expect(ExecutionEventDto.safeParse({ ...event(3), arguments: { question: "private" } }).success).toBe(false);
});
test("records lost history, bounds client memory and preserves newer terminal state", () => {
  let state = applyPage(first, { ...page(31), reset: true, floor: 30 });
  expect(state.truncated).toBe(true);
  for (let i = 32; i < 170; i++) state = applyPage(state, page(i));
  expect(state.events).toHaveLength(128);
  const end = applyPage(state, { ...page(170), run: { ...run, status: "cancelled", revision: 3, completedAt: at } });
  expect(applyPage(end, page(1, 2))).toBe(end);
});
