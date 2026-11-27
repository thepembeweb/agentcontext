import { describe, expect, it } from "vitest";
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
function repositoryFixture() {
  let nextId = 0;
  return new InMemoryExecutionRepository({
    clock: { now: () => new Date(timestamp) }, generation: () => 1,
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
        status: "succeeded", occurredAt: timestamp, terminalOutcome: { status: "succeeded", summary: "Complete." }, fence
      })
      : { status: "updated" as const, execution: current };
    if (terminal.status !== "updated") throw new Error("Execution did not reach a terminal state");
    expect((await repository.transition({
      executionId: terminal.execution.id, simulationGeneration: 1, expectedRevision: terminal.execution.revision,
      status: "queued", occurredAt: timestamp, terminalOutcome: null
    })).status).toBe("stale_lease");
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
      status: "succeeded", occurredAt: timestamp, terminalOutcome: { status: "succeeded", summary: "Complete." }, fence
    } as const;
    const results = await Promise.all([repository.transition(completion), repository.transition(completion)]);
    expect(results.map(({ status }) => status).sort()).toEqual(["stale_lease", "updated"]);
    const terminal = await repository.findById(execution.id);
    expect((await repository.transition({ ...completion, expectedRevision: claim.execution.revision + 1 })).status).toBe("stale_lease");
    expect(await repository.findById(execution.id)).toEqual(terminal);
  });
});
