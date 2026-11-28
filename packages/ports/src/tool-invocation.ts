import type {
  CheckpointScope, ExecutionFence, ToolAttemptOutcome, ToolAttemptReceipt, ToolInvocationBudget, ToolInvocationIntent,
  ToolInvocationRecord, ToolOccurrence, ToolOutcomeEvidence, ToolRecoveryDecision
} from "@agentcontext/domain/execution";
import type { ExecutionWriteGuard } from "./execution";

export interface ToolInvocationAuthority {
  readonly scope: CheckpointScope;
  readonly fence: ExecutionFence;
  readonly authorise: ExecutionWriteGuard;
}

export type ToolInvocationRejection = "invalid" | "unavailable" | "unpinned_tool" | "authorisation_denied" |
  "stale_authorisation" | "stale_lease" | "stale_revision" | "conflict" | "invalid_transition" |
  "budget_exhausted" | "effect_disabled" | "revision_exhausted";

export type ToolIntentResult =
  | { readonly status: "created" | "unchanged"; readonly record: ToolInvocationRecord }
  | { readonly status: ToolInvocationRejection };

export type ToolDispatchResult =
  | { readonly status: "admitted"; readonly receipt: ToolAttemptReceipt; readonly idempotencyKey: string; readonly revision: number }
  | { readonly status: ToolInvocationRejection | ToolRecoveryDecision };

export type ToolReplayResult =
  | { readonly status: "replay"; readonly record: ToolInvocationRecord; readonly resultRef: string }
  | { readonly status: "decision"; readonly record: ToolInvocationRecord; readonly decision: ToolRecoveryDecision }
  | { readonly status: ToolInvocationRejection };

export type ToolOutcomeResult = "recorded" | "unchanged" | ToolInvocationRejection;
export type ToolEvidenceResult = "retained" | "unchanged" | "unavailable" | "conflict" | "invalid";

export interface ToolInvocationRepository {
  ensureIntent(authority: ToolInvocationAuthority, intent: ToolInvocationIntent): Promise<ToolIntentResult>;
  findInvocation(scope: CheckpointScope, invocationId: string): Promise<ToolInvocationRecord | null>;
  listInvocations(scope: CheckpointScope): Promise<readonly ToolInvocationRecord[]>;
  invocationBudget(scope: CheckpointScope): Promise<ToolInvocationBudget | null>;
  admitAttempt(authority: ToolInvocationAuthority, invocationId: string, expectedRevision: number): Promise<ToolDispatchResult>;
  recordOutcome(authority: ToolInvocationAuthority, receipt: ToolAttemptReceipt, expectedRevision: number,
    outcome: ToolAttemptOutcome): Promise<ToolOutcomeResult>;
  recoverInvocation(authority: ToolInvocationAuthority, intent: ToolInvocationIntent, expectedRevision: number): Promise<ToolReplayResult>;
  /** Refine the receipt's operational observation without changing its authoritative outcome or accounting. */
  retainLateEvidence(scope: CheckpointScope, receipt: ToolAttemptReceipt, evidence: ToolOutcomeEvidence): Promise<ToolEvidenceResult>;
  findLateEvidence(scope: CheckpointScope, invocationId: string, attemptId: string): Promise<ToolOutcomeEvidence | null>;
}

export interface ExecutionToolLedger {
  invocationBudget(): Promise<ToolInvocationBudget | null>;
  recordedIntent(occurrence: ToolOccurrence): Promise<ToolInvocationRecord | null>;
  ensureIntent(input: unknown): Promise<ToolIntentResult>;
  admitAttempt(invocationId: string, expectedRevision: number): Promise<ToolDispatchResult>;
  recordOutcome(receipt: ToolAttemptReceipt, expectedRevision: number, outcome: unknown): Promise<ToolOutcomeResult>;
  recover(input: unknown, expectedRevision: number): Promise<ToolReplayResult>;
  retainLateEvidence(receipt: ToolAttemptReceipt, evidence: unknown): Promise<ToolEvidenceResult>;
}
