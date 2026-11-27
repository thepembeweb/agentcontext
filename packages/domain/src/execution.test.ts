import { describe, expect, it } from "vitest";
import type { CompositionSnapshot } from "./agent-composition";
import {
  ExecutionCancellationPendingError, ExecutionStatuses, InvalidExecutionTransitionError, LegalExecutionTransitions,
  effectiveExecutionLimits, executionBudgetSnapshot, transitionExecutionRecord, type ExecutionRecord, type ExecutionStatus
} from "./execution";

const timestamp = "2026-01-01T00:00:00.000Z";
const compositionSnapshot: CompositionSnapshot = {
  schemaVersion: 1,
  organisationId: "org",
  workspaceId: "workspace",
  agentProfileId: "agent",
  agentProfileVersionId: "agent-v1",
  agentProfileVersion: 1,
  graph: { id: "graph", version: 1 },
  archetype: { id: "workflow", version: 1 },
  skills: [],
  tools: [],
  modelConfiguration: { providerId: "scripted", modelId: "test", maxOutputTokens: 10 },
  knowledgeScopes: [],
  connectorBindings: [],
  policyReferences: [],
  executionLimits: { maxSteps: 10, maxToolInvocations: 5, maxDurationMs: 1_000, maxRetries: 1 }
};

const initial: ExecutionRecord = {
  id: "execution-1",
  organisationId: "org",
  workspaceId: "workspace",
  principalId: "user-1",
  agentProfileId: "agent",
  compositionSnapshot,
  status: "queued",
  createdAt: timestamp,
  queuedAt: timestamp,
  startedAt: null,
  updatedAt: timestamp,
  completedAt: null,
  cancellationRequestedAt: null,
  effectiveLimits: compositionSnapshot.executionLimits,
  budget: executionBudgetSnapshot(compositionSnapshot.executionLimits, [], 0),
  workerAttempts: 0,
  correlationId: "correlation-1",
  simulationGeneration: 1,
  terminalOutcome: null,
  revision: 1
};

function inState(status: ExecutionStatus): ExecutionRecord {
  let current = initial;
  if (status === "running" || status === "waiting-human" || status === "waiting-tool") {
    current = transitionExecutionRecord(current, "running", timestamp);
  }
  if (status === "waiting-human" || status === "waiting-tool") {
    current = transitionExecutionRecord(current, status, timestamp);
  }
  return current;
}

function outcome(status: ExecutionStatus) {
  if (status === "succeeded") return { status, summary: "Done." } as const;
  if (status === "failed") return { status, code: "HANDLER_FAILED", message: "Failed." } as const;
  if (status === "cancelled") return { status } as const;
  return null;
}

describe("execution lifecycle domain", () => {
  it("accepts every specified nonterminal lifecycle transition", () => {
    const sources: ExecutionStatus[] = ["queued", "running", "waiting-human", "waiting-tool"];
    for (const from of sources) {
      for (const to of LegalExecutionTransitions[from]) {
        expect(() => transitionExecutionRecord(inState(from), to, timestamp, outcome(to))).not.toThrow();
      }
    }
  });

  it("makes terminal states immutable and blocks outcomes inconsistent with cancellation", () => {
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      const terminal = transitionExecutionRecord(inState(status === "cancelled" ? "queued" : "running"),
        status, timestamp, outcome(status));
      expect(() => transitionExecutionRecord(terminal, "queued", timestamp)).toThrow(InvalidExecutionTransitionError);
    }
    const running = inState("running");
    const cancellationRequested = { ...running, cancellationRequestedAt: timestamp, revision: running.revision + 1 };
    expect(() => transitionExecutionRecord(cancellationRequested, "succeeded", timestamp, outcome("succeeded")))
      .toThrow(ExecutionCancellationPendingError);
    expect(() => transitionExecutionRecord(cancellationRequested, "waiting-human", timestamp))
      .toThrow(ExecutionCancellationPendingError);
  });

  it("intersects requested limits with trusted ceilings, including optional budgets", () => {
    expect(effectiveExecutionLimits(
      { maxSteps: 20, maxToolInvocations: 10, maxDurationMs: 5_000, maxRetries: 3, maxTotalTokens: 8_000 },
      { maxSteps: 5, maxToolInvocations: 4, maxDurationMs: 2_000, maxRetries: 1, maxTotalTokens: 1_000, maxCostUsdMicros: 500 }
    )).toEqual({
      maxSteps: 5, maxToolInvocations: 4, maxDurationMs: 2_000, maxRetries: 1,
      maxTotalTokens: 1_000, maxCostUsdMicros: 500
    });
  });

  it("defines only the approved lifecycle vocabulary", () => {
    expect(ExecutionStatuses).toEqual([
      "queued", "running", "waiting-human", "waiting-tool", "succeeded", "failed", "cancelled"
    ]);
  });

  it("sets monotonic update and completion timestamps and counts worker claims only", () => {
    const started = "2026-01-01T00:00:01.000Z";
    const finished = "2026-01-01T00:00:02.000Z";
    const running = transitionExecutionRecord(initial, "running", started);
    expect(running).toMatchObject({ startedAt: started, updatedAt: started, revision: 2, workerAttempts: 1 });
    expect(() => transitionExecutionRecord(running, "succeeded", timestamp, outcome("succeeded"))).toThrow(/nondecreasing/u);
    expect(transitionExecutionRecord(running, "succeeded", finished, outcome("succeeded")))
      .toMatchObject({ startedAt: started, completedAt: finished, updatedAt: finished, revision: 3, workerAttempts: 1 });
  });
});
