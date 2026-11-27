import { describe, expect, it, vi } from "vitest";
import type { CompositionSnapshot } from "@agentcontext/domain";
import { executionBudgetSnapshot, type ExecutionRecord } from "@agentcontext/domain/execution";
import { InMemoryExecutionQueue, InMemoryExecutionRepository } from "./execution";

const timestamp = "2026-01-01T00:00:00.000Z";
const compositionSnapshot: CompositionSnapshot = {
  schemaVersion: 1, organisationId: "org", workspaceId: "workspace", agentProfileId: "agent",
  agentProfileVersionId: "agent-v1", agentProfileVersion: 1, graph: { id: "graph", version: 1 },
  archetype: { id: "workflow", version: 1 }, skills: [], tools: [],
  modelConfiguration: { providerId: "scripted", modelId: "test", maxOutputTokens: 10 },
  knowledgeScopes: [], connectorBindings: [], policyReferences: [],
  executionLimits: { maxSteps: 10, maxToolInvocations: 5, maxDurationMs: 1_000, maxRetries: 1 }
};
const execution: ExecutionRecord = {
  id: "execution-1", organisationId: "org", workspaceId: "workspace", principalId: "user-1", agentProfileId: "agent",
  compositionSnapshot, status: "queued", createdAt: timestamp, queuedAt: timestamp, startedAt: null, updatedAt: timestamp, completedAt: null,
  cancellationRequestedAt: null, effectiveLimits: compositionSnapshot.executionLimits, correlationId: "correlation-1",
  budget: executionBudgetSnapshot(compositionSnapshot.executionLimits, [], 0), workerAttempts: 0,
  simulationGeneration: 1, terminalOutcome: null, revision: 1
};
const scope = { executionId: execution.id, simulationGeneration: execution.simulationGeneration };
const authorise = () => true;
function repositoryFixture(clock = { now: () => new Date(timestamp) }) {
  let nextId = 0;
  return new InMemoryExecutionRepository({
    clock, generation: () => 1, modelResult: { safeParse: () => ({ success: false }) },
    ids: { next: (prefix) => `${prefix}-${++nextId}` }, checkpoint: { safeParse: () => ({ success: false }) }
  });
}

async function acquire(repository: InMemoryExecutionRepository) {
  const result = await repository.acquireLease(scope, "worker", 100, authorise);
  if (result.status !== "acquired") throw new Error("Execution lease was not acquired");
  return result.lease;
}

describe("in-memory execution adapters", () => {
  it("rejects duplicate IDs and returns detached execution snapshots", async () => {
    const repository = repositoryFixture();
    expect(await repository.create(execution)).toBe("created");
    expect(await repository.create(execution)).toBe("duplicate");
    const detached = await repository.findById(execution.id);
    if (!detached) throw new Error("Execution was not stored");
    Reflect.set(detached.compositionSnapshot.modelConfiguration, "modelId", "mutated");
    expect((await repository.findById(execution.id))?.compositionSnapshot.modelConfiguration.modelId).toBe("test");
  });

  it("uses compare-and-set revisions for competing transitions", async () => {
    const repository = repositoryFixture();
    await repository.create(execution);
    const fence = await acquire(repository);
    const command = {
      ...scope, expectedRevision: 1, status: "running", occurredAt: timestamp, terminalOutcome: null, fence, authorise
    } as const;
    const results = await Promise.all([repository.transition(command), repository.transition(command)]);
    expect(results.map(({ status }) => status).sort()).toEqual(["stale", "updated"]);
    const current = await repository.findById(execution.id);
    if (!current) throw new Error("Execution was not stored");
    const terminal = current.status === "running"
      ? await repository.transition({
        executionId: current.id, simulationGeneration: 1, expectedRevision: current.revision,
        status: "succeeded", occurredAt: timestamp, terminalOutcome: { status: "succeeded", summary: "Complete." }, fence, authorise
      })
      : { status: "updated" as const, execution: current };
    if (terminal.status !== "updated") throw new Error("Execution did not reach a terminal state");
    expect((await repository.transition({
      executionId: terminal.execution.id, simulationGeneration: 1, expectedRevision: terminal.execution.revision,
      status: "queued", occurredAt: timestamp, terminalOutcome: null
    })).status).toBe("stale_lease");
  });

  it.each([
    { phase: "initial claim", status: "running", outcome: null },
    { phase: "replacement claim", status: "running", outcome: null },
    { phase: "human wait", status: "waiting-human", outcome: null },
    { phase: "tool wait", status: "waiting-tool", outcome: null },
    { phase: "success", status: "succeeded", outcome: { status: "succeeded", summary: "Complete." } },
    { phase: "failure", status: "failed", outcome: { status: "failed", code: "EXECUTION_FAILED", message: "Failed." } },
    { phase: "worker cancellation", status: "cancelled", outcome: { status: "cancelled" } }
  ] as const)("rejects lease expiry at the final boundary for $phase", async ({ phase, status, outcome }) => {
    let now = Date.parse(timestamp);
    const clock = { now: vi.fn(() => new Date(now)) };
    const repository = repositoryFixture(clock);
    await repository.create(execution);
    let fence = await acquire(repository);
    if (phase !== "initial claim") {
      expect((await repository.transition({
        ...scope, expectedRevision: 1, status: "running", occurredAt: timestamp,
        terminalOutcome: null, fence, authorise
      })).status).toBe("updated");
      if (phase === "replacement claim") {
        now += 100;
        fence = await acquire(repository);
      }
    }
    const before = await repository.findById(execution.id);
    if (!before) throw new Error("Missing execution fixture");
    const leaseState: unknown = Reflect.get(repository, "leases");
    const beforeLease = structuredClone(leaseState);
    const occurredAt = new Date(now).toISOString();
    clock.now.mockImplementationOnce(() => new Date(now)).mockImplementationOnce(() => {
      now = Date.parse(fence.expiresAt);
      return new Date(now);
    });
    expect(await repository.transition({
      ...scope, expectedRevision: before.revision, occurredAt, status, terminalOutcome: outcome, fence,
      ...(status === "failed" || status === "cancelled" ? {} : { authorise })
    })).toEqual({ status: "stale_lease" });
    expect(await repository.findById(execution.id)).toEqual(before);
    expect(leaseState).toEqual(beforeLease);
    expect(await repository.isLeaseCurrent(fence)).toBe(false);
  });

  it.each(["waiting-human", "waiting-tool", "succeeded"] as const)("requires an IAM guard at the repository for %s", async (status) => {
    const repository = repositoryFixture();
    await repository.create(execution);
    const fence = await acquire(repository);
    const claimed = await repository.transition({
      ...scope, expectedRevision: 1, status: "running", occurredAt: timestamp, terminalOutcome: null, fence, authorise
    });
    if (claimed.status !== "updated") throw new Error("Execution was not claimed");
    const command = {
      ...scope, expectedRevision: claimed.execution.revision, occurredAt: timestamp, status, fence,
      terminalOutcome: status === "succeeded" ? { status: "succeeded", summary: "Complete." } as const : null
    };
    expect(await repository.transition(command)).toEqual({ status: "stale_authorisation" });
    expect(await repository.transition({ ...command, authorise: () => false })).toEqual({ status: "stale_authorisation" });
    expect(await repository.findById(execution.id)).toEqual(claimed.execution);
  });

  it("checks the reservation guard before changing the ledger or returning a replay", async () => {
    const repository = repositoryFixture();
    const allowance = { maxTotalTokens: 1, maxCostUsdMicros: 1 };
    await repository.create(execution);
    const fence = await acquire(repository);
    const claim = await repository.transition({
      ...scope, expectedRevision: 1, status: "running", occurredAt: timestamp, terminalOutcome: null, fence, authorise
    });
    if (claim.status !== "updated") throw new Error("Execution was not claimed");
    expect(await repository.reserveModelCall(scope, "call", allowance, () => false, fence)).toBe("stale_authorisation");
    expect(await repository.findById(execution.id)).toEqual(claim.execution);
    expect(await repository.reserveModelCall(scope, "call", allowance, authorise, fence)).toBe("reserved");
    const reserved = await repository.findById(execution.id);
    expect(reserved).toMatchObject({ revision: claim.execution.revision, budget: { revision: 1 } });
    expect(await repository.reserveModelCall(scope, "call", allowance, () => false, fence)).toBe("stale_authorisation");
    expect(await repository.findById(execution.id)).toEqual(reserved);
  });

  it("supports duplicate delivery, retry and acknowledgement", async () => {
    const queue = new InMemoryExecutionQueue();
    const message = { executionId: execution.id, simulationGeneration: 1 };
    await queue.enqueue(message);
    await queue.simulateDuplicate(message);
    const first = await queue.receive();
    const second = await queue.receive();
    expect(first?.message).toEqual(message);
    expect(second?.message).toEqual(message);
    if (!first || !second) throw new Error("Expected two deliveries");
    await queue.acknowledge(first.deliveryId);
    await queue.retry(second.deliveryId);
    const retried = await queue.receive();
    expect(retried?.attempt).toBe(2);
    if (!retried) throw new Error("Expected retry delivery");
    await queue.acknowledge(retried.deliveryId);
    expect(await queue.receive()).toBeNull();
  });

  it("commits only one terminal completion and rejects replays after atomic lease release", async () => {
    const repository = repositoryFixture();
    await repository.create(execution);
    const fence = await acquire(repository);
    const claim = await repository.transition({
      executionId: execution.id, simulationGeneration: 1, expectedRevision: 1,
      status: "running", occurredAt: timestamp, terminalOutcome: null, fence, authorise
    });
    if (claim.status !== "updated") throw new Error("Execution was not claimed");
    const completion = {
      executionId: execution.id, simulationGeneration: 1, expectedRevision: claim.execution.revision,
      status: "succeeded", occurredAt: timestamp, terminalOutcome: { status: "succeeded", summary: "Complete." }, fence, authorise
    } as const;
    const results = await Promise.all([repository.transition(completion), repository.transition(completion)]);
    expect(results.map(({ status }) => status).sort()).toEqual(["stale_lease", "updated"]);
    const terminal = await repository.findById(execution.id);
    expect((await repository.transition({ ...completion, expectedRevision: claim.execution.revision + 1 })).status).toBe("stale_lease");
    expect(await repository.findById(execution.id)).toEqual(terminal);
  });
});
