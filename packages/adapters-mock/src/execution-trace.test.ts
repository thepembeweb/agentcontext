import { expect, it } from "vitest";
import { executionTraceId, traceLimits, type TraceDetail } from "@agentcontext/domain/execution";
import { InMemoryExecutionTraces } from "./execution-trace";

const scope = { id: "execution", organisationId: "org", workspaceId: "ws", simulationGeneration: 1 };
const start: TraceDetail = { kind: "execution", state: "queued", workerAttempt: 0, revision: 1 };

it("isolates scopes, copies observations and reports lost prefixes, clock rollback, capacity and exhaustion", () => {
  let now = 20;
  const store = new InMemoryExecutionTraces({ now: () => new Date(now) }, () => 1, () => true);
  store.record(scope, "committed", start);
  store.record(scope, "committed", start);
  expect(store.page(scope, 0)?.head).toBe(1);
  now = 5;
  for (let i = 1; i <= traceLimits.events + 1; i++) store.record(scope, "diagnostic", { kind: "delivery", deliveryId: "d", workerId: "w", attempt: i });
  const page = store.page(scope, 0)!;
  expect(page.floor).toBe(2);
  expect(page.events).toHaveLength(traceLimits.page);
  expect(page.events.every(e => Date.parse(e.observedAt) === 20)).toBe(true);
  page.events.length = 0;
  expect(store.page(scope, page.floor)?.events).toHaveLength(traceLimits.page);
  expect(store.page({ ...scope, workspaceId: "other" }, 0)?.available).toBe(false);
  expect(store.page({ ...scope, simulationGeneration: 2 }, 0)).toBeNull();
  for (let i = 1; i <= traceLimits.executions; i++) store.record({ ...scope, id: String(i) }, "committed", start);
  expect(store.page({ ...scope, id: String(traceLimits.executions) }, 0)?.available).toBe(false);
  store["traces"].get(executionTraceId(scope))!.head = Number.MAX_SAFE_INTEGER;
  store.record(scope, "committed", start);
  expect(store.page(scope, 0)).toMatchObject({ head: Number.MAX_SAFE_INTEGER, lost: true });
});

it("keeps original disclosure dependencies across truncation and fails closed at their bound", () => {
  const store = new InMemoryExecutionTraces({ now: () => new Date(20) }, () => 1, () => true);
  const connector = { kind: "connector", stage: "issue", decision: "allowed", purpose: "interactive", provider: "aws",
    invocationId: "tool", attemptId: "receipt", connectorId: "connector", credentialVersion: 1, accessRevision: 0,
    shareRevision: null, delegationIds: ["original"] } as const;
  for (let i = 0; i <= traceLimits.events; i++) {
    store.record(scope, "diagnostic", { ...connector, credentialVersion: i + 1, delegationIds: [...connector.delegationIds] });
  }
  const page = store.page(scope, 0)!;
  expect(page.floor).toBe(1);
  expect(page.authorities[0]?.credentialVersion).toBe(1);
  expect(page.authorities).toHaveLength(traceLimits.events);
  expect(page.authoritiesComplete).toBe(false);
});

it("retains each actual provider entry even if a provider receives a duplicated call identity", () => {
  const store = new InMemoryExecutionTraces({ now: () => new Date(20) }, () => 1, () => true);
  const entry = { kind: "model-entry", modelCallId: "turn-1", ordinal: 1 } as const;
  store.record(scope, "provider-action", entry);
  store.record(scope, "provider-action", entry);
  expect(store.page(scope, 0)?.retainedCounts.modelEntries).toBe(2);
});

it("rejects unsafe metadata before persistence and keeps failed observations out of counts", () => {
  const store = new InMemoryExecutionTraces({ now: () => new Date(20) }, () => 1, () => true);
  store.record(scope, "committed", start);
  store.record(scope, "provider-action", { kind: "model-entry", modelCallId: "AC_CANARY_PROVIDER_SECRET", ordinal: 1 });
  expect(store.page(scope, 0)).toMatchObject({ head: 1, lost: true, retainedCounts: { modelEntries: 0 } });
  expect(JSON.stringify(store.page(scope, 0))).not.toContain("AC_CANARY");
});
