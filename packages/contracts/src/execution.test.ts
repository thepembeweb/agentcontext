import { describe, expect, it } from "vitest";
import { executionBudgetSnapshot } from "@agentcontext/domain/execution";
import { CreateExecutionInputDto, ExecutionBudgetDto, ExecutionQueueMessageDto, ExecutionRecordDto } from "./execution";

const timestamp = "2026-01-01T00:00:00.000Z";
const record = {
  id: "execution-1",
  organisationId: "org",
  workspaceId: "workspace",
  principalId: "user-1",
  agentProfileId: "agent",
  compositionSnapshot: {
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
  },
  status: "queued",
  createdAt: timestamp,
  queuedAt: timestamp,
  startedAt: null,
  updatedAt: timestamp,
  completedAt: null,
  cancellationRequestedAt: null,
  effectiveLimits: { maxSteps: 10, maxToolInvocations: 5, maxDurationMs: 1_000, maxRetries: 1 },
  budget: executionBudgetSnapshot({ maxSteps: 10, maxToolInvocations: 5, maxDurationMs: 1_000, maxRetries: 1 }, [], 0),
  workerAttempts: 0,
  correlationId: "correlation-1",
  simulationGeneration: 1,
  terminalOutcome: null,
  revision: 1
};

describe("execution contracts", () => {
  it("validates a queued execution with its canonical pinned composition", () => {
    expect(ExecutionRecordDto.parse(record)).toEqual(record);
  });

  it("requires an independent, nonnegative safe-integer budget revision", () => {
    const { revision: _, ...budget } = record.budget;
    expect(ExecutionBudgetDto.safeParse(budget).success).toBe(false);
    for (const revision of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(ExecutionBudgetDto.safeParse({ ...budget, revision }).success).toBe(false);
    }
    expect(ExecutionBudgetDto.parse({ ...budget, revision: Number.MAX_SAFE_INTEGER }).revision)
      .toBe(Number.MAX_SAFE_INTEGER);
  });

  it("rejects terminal outcome mismatch and unknown fields", () => {
    expect(ExecutionRecordDto.safeParse({
      ...record, status: "succeeded", completedAt: timestamp, terminalOutcome: null
    }).success).toBe(false);
    expect(ExecutionRecordDto.safeParse({ ...record, credentials: "not allowed" }).success).toBe(false);
  });

  it("accepts only a profile identifier for execution creation", () => {
    expect(CreateExecutionInputDto.parse({ agentProfileId: "agent" })).toEqual({ agentProfileId: "agent" });
    expect(CreateExecutionInputDto.safeParse({ agentProfileId: "agent", principalId: "untrusted" }).success).toBe(false);
  });

  it("validates queue messages without accepting extra fields", () => {
    const message = { executionId: "execution-1", simulationGeneration: 1 };
    expect(ExecutionQueueMessageDto.parse(message)).toEqual(message);
    expect(ExecutionQueueMessageDto.safeParse({ ...message, principalId: "untrusted" }).success).toBe(false);
  });
});
