import type { ToolSideEffects, VersionedReference } from "./agent-composition";
import type { ExecutionFence } from "./execution-recovery";
import { sha256, type ModelJsonObject } from "./model-gateway";

export const ToolInvocationStatuses = ["pending", "running", "succeeded", "failed", "outcome-unknown"] as const;
export const ToolAttemptFailureCodes = ["not-dispatched", "transient", "rejected", "timeout", "cancelled", "unobserved", "output-withheld"] as const;
export const toolArgumentsHashAlgorithm = "sha256-json-v1";
export type ToolEffect = (typeof ToolSideEffects)[number];
export type ToolInvocationStatus = (typeof ToolInvocationStatuses)[number];
export type ToolAttemptFailureCode = (typeof ToolAttemptFailureCodes)[number];

export interface ToolOccurrence {
  readonly namespace: string;
  readonly nodeId: string;
  readonly occurrence: string;
  readonly ordinal: number;
}

export const maxInventoryScope = 8;

export interface ToolResourceIdentity {
  readonly id: string;
  readonly region?: string | undefined;
}

export interface ToolInvocationResource extends ToolResourceIdentity {
  /** Exact inventory result scope, separate from the single authority anchor. */
  readonly members?: readonly ToolResourceIdentity[] | undefined;
}

export const toolResourceKey = (resource: ToolResourceIdentity) => JSON.stringify([resource.id, resource.region]);
export const toolResourceMembersKey = (resource?: ToolInvocationResource) => resource?.members?.map(toolResourceKey);

export function toolOperationKey(invocationId: string, tool: VersionedReference, connectorId: string | null,
  resource: ToolInvocationResource | undefined, argumentsHash: string) {
  return sha256(JSON.stringify(["agentcontext-operation-v1",invocationId,tool.id,tool.version,connectorId,
    resource?.id,resource?.region,argumentsHash,...(resource?.members ? [toolResourceMembersKey(resource)] : [])]));
}

export interface ToolInvocationInput {
  readonly occurrence: ToolOccurrence;
  readonly checkpointId: string;
  readonly tool: VersionedReference;
  readonly arguments: ModelJsonObject;
  readonly proposal?: { readonly modelCallId: string; readonly proposalId: string } | undefined;
  /** Trusted runtime resource selection, separate from model arguments. */
  readonly resource?: ToolInvocationResource | undefined;
}

export type ToolAttemptEvidence =
  | { readonly effect: "completed" }
  | { readonly effect: "not-executed"; readonly code: ToolAttemptFailureCode }
  | { readonly effect: "completed-failure"; readonly code: ToolAttemptFailureCode }
  | { readonly effect: "unknown"; readonly code: ToolAttemptFailureCode };

export type ToolAttemptOutcome = (
  { readonly effect: "completed"; readonly resultRef: string } |
  Exclude<ToolAttemptEvidence, { effect: "completed" }>
) & { readonly externalRef?: string | undefined };

/** Unprotected operational evidence. Late delivery never includes a result reference. */
export type ToolOutcomeEvidence = ToolAttemptEvidence & { readonly externalRef?: string | undefined };

export interface ToolAttemptReceipt {
  readonly invocationId: string;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly fence: ExecutionFence;
}

export function sameToolAttemptReceipt(a: ToolAttemptReceipt, b: ToolAttemptReceipt): boolean {
  return a.invocationId === b.invocationId && a.attemptId === b.attemptId && a.ordinal === b.ordinal &&
    a.fence.executionId === b.fence.executionId && a.fence.simulationGeneration === b.fence.simulationGeneration &&
    a.fence.leaseId === b.fence.leaseId && a.fence.workerId === b.fence.workerId && a.fence.fencingToken === b.fence.fencingToken;
}

export interface ToolAttemptRecord extends ToolAttemptReceipt {
  readonly admittedAt: string;
  readonly completedAt: string | null;
  readonly evidence: ToolOutcomeEvidence | null;
}

export interface ToolInvocationIntent {
  readonly invocationId: string;
  readonly idempotencyKey: string;
  readonly occurrence: ToolOccurrence;
  readonly checkpointId: string;
  readonly tool: VersionedReference;
  readonly argumentsHash: string;
  readonly argumentHashAlgorithm: typeof toolArgumentsHashAlgorithm;
  readonly proposal?: ToolInvocationInput["proposal"];
  readonly resource?: ToolInvocationInput["resource"];
  readonly connectorId: string | null;
  readonly effect: ToolEffect;
  readonly maxAttempts: number;
}

export interface ToolInvocationRecord extends ToolInvocationIntent {
  readonly executionId: string;
  readonly organisationId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly simulationGeneration: number;
  readonly graph: VersionedReference;
  readonly intentFence: ExecutionFence;
  readonly status: ToolInvocationStatus;
  readonly revision: number;
  readonly attempts: readonly ToolAttemptRecord[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ToolInvocationBudget {
  readonly logicalLimit: number;
  readonly retryLimit: number;
  readonly logicalInvocations: number;
  readonly dispatchAttempts: number;
  readonly retries: number;
}

export interface ToolInvocationResultLink {
  readonly invocationId: string;
  readonly attemptId: string;
}

export type ToolRecoveryDecision = "pending" | "in_flight" | "retryable" | "retry_exhausted" | "known_failure" |
  "provider_guarantee_required" | "reconciliation_required" | "blocked_unknown";

export function toolRecoveryDecision(record: ToolInvocationRecord, budget: ToolInvocationBudget): ToolRecoveryDecision {
  if (record.status === "pending") return "pending";
  if (record.status === "running") return "in_flight";
  if (record.status === "outcome-unknown" && record.effect !== "read-only") {
    if (record.effect === "provider-idempotent") return "provider_guarantee_required";
    return record.effect === "reconcilable" ? "reconciliation_required" : "blocked_unknown";
  }
  const evidence = record.attempts.at(-1)?.evidence;
  const retryable = record.effect === "read-only" && (record.status === "outcome-unknown" ||
    (record.status === "failed" && evidence?.effect !== "completed" &&
      (evidence?.code === "transient" || evidence?.code === "not-dispatched")));
  if (!retryable) return "known_failure";
  return record.attempts.length < record.maxAttempts && budget.retries < budget.retryLimit ? "retryable" : "retry_exhausted";
}
