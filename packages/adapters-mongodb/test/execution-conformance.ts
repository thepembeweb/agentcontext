import { expect } from "vitest";
import { executionBudgetSnapshot, type ExecutionFence, type ExecutionRecord } from "@agentcontext/domain/execution";
import { actor,timestamp } from "./fixtures";
export const executionLimits = { maxSteps: 10,maxDurationMs: 2000,maxToolInvocations: 3,maxRetries: 2,maxTotalTokens: 100,maxCostUsdMicros: 100 };
export function executionFixture(): ExecutionRecord {
  return { id: "execution-1",organisationId: actor.organisationId,workspaceId: actor.workspaceId,principalId: actor.principalId,agentProfileId: "agent",
    compositionSnapshot: { schemaVersion: 1,organisationId: actor.organisationId,workspaceId: actor.workspaceId,agentProfileId: "agent",agentProfileVersionId: "version",
      agentProfileVersion: 1,graph: { id: "graph-knowledge",version: 1 },archetype: { id: "knowledge",version: 1 },tools: [],skills: [],connectorBindings: [],
      knowledgeScopes: [],policyReferences: [],executionLimits,modelConfiguration: { providerId: "controlled",modelId: "fixture",maxOutputTokens: 40 } },
    effectiveLimits: executionLimits,budget: executionBudgetSnapshot(executionLimits,[],0),status: "queued",createdAt: timestamp,queuedAt: timestamp,
    updatedAt: timestamp,startedAt: null,completedAt: null,cancellationRequestedAt: null,simulationGeneration: 1,workerAttempts: 0,
    revision: 1,terminalOutcome: null,correlationId: "test" };
}
export interface ExecutionFixturePorts {
  create(input: string): Promise<unknown>;
  acquire(worker: string): Promise<{ status: string; lease?: ExecutionFence }>;
  claim(f: ExecutionFence,revision: number): Promise<{ status: string }>;
  reserve(f: ExecutionFence,id: string): Promise<string>;
  release(f: ExecutionFence): Promise<boolean>;
  renew(f: ExecutionFence): Promise<unknown>;
  cancel(revision: number): Promise<{ status: string }>;
  read(): Promise<ExecutionRecord | null>;
}
export async function executionConformance(ports: ExecutionFixturePorts,advance: (ms: number) => void) {
  expect(await ports.create("original")).toBe("created");
  expect(await ports.create("original")).toMatchObject({ existing: { id: "execution-1",revision: 1 } });
  expect(await ports.create("conflicting")).toBe("input_conflict");
  const acquisitions = await Promise.all([ports.acquire("one"),ports.acquire("two")]);
  expect(acquisitions.map(a => a.status).sort()).toEqual(["acquired","busy"]);
  const first = acquisitions.find(a => a.lease)!.lease!;
  expect((await ports.claim(first,1)).status).toBe("updated");
  expect((await Promise.all([ports.reserve(first,"first"),ports.reserve(first,"second")])).sort()).toEqual(["insufficient","reserved"]);
  advance(100);
  const replacement = (await ports.acquire("three")).lease!;
  expect(replacement.fencingToken).toBe(first.fencingToken+1);
  expect(await ports.release(first)).toBe(false);
  expect(await ports.renew(first)).toBeNull();
  expect((await ports.claim(replacement,2)).status).toBe("updated");
  expect(await ports.read()).toMatchObject({ workerAttempts: 2,budget: { tokens: { reserved: 80,available: 20 } } });
  expect((await ports.cancel(3)).status).toBe("updated");
  expect((await ports.read())?.cancellationRequestedAt).toBeTruthy();
}
