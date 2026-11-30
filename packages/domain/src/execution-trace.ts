import type { VersionedReference, ModelAttemptMetadata, ModelFailureCode, ApprovalStatus, ToolPolicyDecision } from "./index";
import type { ExecutionFailureCode, ExecutionRecord, ExecutionStatus } from "./execution";
import type { ToolInvocationStatus, ToolEffect } from "./tool-invocation";

export const traceLimits = { executions: 256, events: 512, page: 32, bytes: 2048 } as const;
export const traceEvidence = ["committed", "provider-action", "provider-response", "diagnostic", "historical-replay"] as const;
export const traceStages = ["preparation", "issue", "publication", "consumption"] as const;
export const writeObservations = ["write-entered", "write-confirmed", "write-reconciliation-attempted",
  "write-reconciliation-confirmed", "write-reconciliation-absent", "write-reconciliation-unresolved"] as const;
export const gatewayStages = ["claimed", "adapter-entered", "internal-entered", "response", "published", "consumed"] as const;
export type TraceScope = Pick<ExecutionRecord, "id" | "organisationId" | "workspaceId" | "simulationGeneration">;
export type TraceDetail =
  | { kind: "scout-observation"; scoutId: string; observationId: string }
  | { kind: "trigger-dispatch"; triggerId: string; occurrenceId: string; version: number; auditId: string }
  | { kind: "execution"; state: ExecutionStatus | "resume-queued" | "resumed" | "recovered" | "cancellation-requested"; revision: number; approvalId?: string;
      workerAttempt: number; fence?: number; failure?: ExecutionFailureCode }
  | { kind: "stale-worker"; workerId: string; fence: number }
  | { kind: "audit-unavailable"; invocationId: string; attemptId: string; stage: typeof traceStages[number] }
  | { kind: "delivery"; deliveryId: string; attempt: number; workerId: string }
  | { kind: "execution-audit"; auditId: string; action: "execution:create" | "execution:transition" | "execution:cancel"; status: ExecutionStatus }
  | { kind: "approval-replay"; approvalId: string; invocationId: string; attemptId: string; revision: number }
  | { kind: "connector-mutation"; connectorId: string; auditId: string; revision: number; grantId: string | null;
      action: "connector:credential:revoke" | "connector:delegation:revoke" | "connector:consent:revoke" }
  | { kind: "lease"; state: "acquired" | "released"; workerId: string; leaseId: string; fence: number }
  | { kind: "checkpoint-read"; checkpointId: string; ordinal: number; fence: number }
  | { kind: "checkpoint-rejection"; checkpointId: string; reason: "conflict" | "incompatible" | "stale_lease" | "invalid" | "unavailable" | "other"; fence: number }
  | { kind: "model-budget"; modelCallId: string; reason: "insufficient" }
  | { kind: "checkpoint"; checkpointId: string; parentId: string | null; namespace: string; ordinal: number; format: number; fence: number }
  | { kind: "model-reservation"; modelCallId: string; revision: number; tokens: number | null; costUsdMicros: number | null }
  | { kind: "model-settlement"; modelCallId: string; revision: number; failure: ModelFailureCode | null; attempts: number }
  | { kind: "model-entry"; modelCallId: string; ordinal: number }
  | { kind: "model-attempt"; modelCallId: string; result: ModelAttemptMetadata }
  | { kind: "model-result"; modelCallId: string; fingerprint: string; accountingRevision: number; usageComplete: boolean }
  | { kind: "model-replay"; modelCallId: string; fingerprint: string }
  | { kind: "proposal"; modelCallId: string; ordinal: number; tool: VersionedReference | null; outcome: "accepted" | "blocked" | "invalid" | "unpinned" }
  | { kind: "tool-guardrail"; invocationId: string; attemptId: string; ruleVersion: 1; reason: "knowledge-withheld" | "output-withheld" | "instruction-flagged" }
  | { kind: "guardrail"; modelCallId: string; ruleVersion: 1; reason: "output_withheld" | "tool_payload_blocked"; replay: boolean }
  | { kind: "invocation"; invocationId: string; tool: VersionedReference; checkpointId: string; ordinal: number;
      modelCallId: string | null; effect: ToolEffect; connectorId: string | null; fence: number }
  | { kind: "attempt"; invocationId: string; attemptId: string; ordinal: number; fence: number; durationMs: number | null; state: ToolInvocationStatus | "replayed" }
  | { kind: "gateway"; invocationId: string; attemptId: string; stage: typeof gatewayStages[number] }
  | { kind: "connector"; invocationId: string; attemptId: string; connectorId: string; credentialVersion: number; accessRevision: number;
      stage: typeof traceStages[number]; shareRevision: number | null; purpose: "interactive" | "background"; consentIds?: string[] | undefined; delegationIds: string[]; provider: import("./connector-governance").GovernanceProvider; decision: "allowed" | "denied" }
  | { kind: "policy"; invocationId: string; attemptId: string | null; stage: typeof traceStages[number]; epoch: number;
      effect: ToolPolicyDecision["effect"]; reason: ToolPolicyDecision["reason"]; governing: VersionedReference | null; evaluatedAt: number; validUntil: number | null }
  | { kind: "audit"; auditId: string; invocationId: string; attemptId: string; stage: typeof traceStages[number]; reason: string }
  | { kind: "approval"; approvalId: string; invocationId: string; attemptId: string | null; auditId: string; revision: number; status: ApprovalStatus; requestedAt: string; expiresAt: string;
      resolvedAt: string | null; consumedAt: string | null; reason: import("./approval").ApprovalReason | null }
  | { kind: "write"; operation: typeof writeObservations[number]; operationKey: string; approvalId: string; invocationId: string; attemptId: string; effectId: string | null }
  | { kind: "result"; stage: "staged"; fence: number };

export type TraceEvidence = typeof traceEvidence[number];
export interface TraceEvent { sequence: number; occurredAt: string; observedAt: string; evidence: TraceEvidence; detail: TraceDetail }
export type TraceConnectorEvidence = Pick<Extract<TraceDetail, { kind: "connector" }>,
  "invocationId" | "connectorId" | "credentialVersion" | "delegationIds" | "consentIds">;
export interface TraceWindow { authoritiesComplete: boolean; authorities: TraceConnectorEvidence[]; events: TraceEvent[]; floor: number; head: number; lost: boolean; available: boolean; next: string | null;
  retainedCounts: { modelCalls: number; modelEntries: number; invocations: number; providerEntries: number }; waitingMs: number | null }

/** Bounded, detached projection of original invocation receipts and separately retained late outcomes. */
export interface TrajectoryLedger {
  complete: boolean;
  entries: { invocationId: string; tool: VersionedReference; revision: number; status: ToolInvocationStatus;
    attemptId: string | null; originalEffect: import("./tool-invocation").ToolAttemptEvidence["effect"] | null;
    lateEffect: import("./tool-invocation").ToolAttemptEvidence["effect"] | null }[];
}

export function executionTraceId(s: TraceScope) {
  return [s.simulationGeneration, s.organisationId, s.workspaceId, s.id].map(v => encodeURIComponent(v).replaceAll("~", "%7E")).join("~");
}
