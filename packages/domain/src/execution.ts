import type { CompositionSnapshot, RequestedExecutionLimits } from "./agent-composition";
import type { ExecutionBudgetSnapshot } from "./execution-budget";
export * from "./execution-events";
export * from "./execution-trace";
export * from "./execution-budget";
export * from "./execution-recovery";
export * from "./tool-invocation";

export const ExecutionStatuses = [
  "queued", "running", "waiting-human", "waiting-tool", "succeeded", "failed", "cancelled"
] as const;
export const ExecutionFailureCodes = [
  "AGENT_UNAVAILABLE", "AUTHORIZATION_REVOKED", "EXECUTION_TIMEOUT", "HANDLER_FAILED", "EXECUTION_FAILED",
  "CHECKPOINT_REQUIRED", "RECOVERY_UNSETTLED_USAGE", "UNRESOLVED_TOOL_INVOCATION",
  "UNSUPPORTED_GRAPH",
  "INCOMPATIBLE_CHECKPOINT",
  "INVALID_GRAPH_STATE",
  "GRAPH_STEP_LIMIT",
  "GRAPH_RECOVERY_LIMIT",
  "MODEL_BUDGET_EXHAUSTED",
  "MODEL_OUTCOME_UNAVAILABLE",
  "MODEL_FAILURE",
  "OUTPUT_WITHHELD",
  "TOOL_PAYLOAD_BLOCKED",
  "MODEL_REFUSAL",
  "MODEL_INCOMPLETE",
  "TOOL_BUDGET_EXHAUSTED",
  "TOOL_OUTCOME_UNKNOWN",
  "WRITE_CONFIRMED_ABSENT",
  "TOOL_RETRY_EXHAUSTED",
  "TOOL_TIMEOUT",
  "TOOL_ACCESS_DENIED",
  "TOOL_POLICY_DENIED",
  "TOOL_APPROVAL_REQUIRED",
  "APPROVAL_DENIED", "APPROVAL_EXPIRED", "APPROVAL_INVALIDATED",
  "TOOL_POLICY_UNAVAILABLE",
  "INVALID_TOOL_RESPONSE",
  "CHECKPOINT_PERSISTENCE_FAILED",
  "EXECUTION_LEASE_LOST"
] as const;

export type ExecutionStatus = (typeof ExecutionStatuses)[number];
export type ExecutionFailureCode = (typeof ExecutionFailureCodes)[number];

export class GraphExecutionError extends Error {
  constructor(readonly code: ExecutionFailureCode, options?: ErrorOptions) { super(code, options); }
}

export function isSuccessfulExecutionAdvance(status: ExecutionStatus): boolean {
  return status === "succeeded" || status === "waiting-human" || status === "waiting-tool";
}


export type ExecutionTerminalOutcome =
  | { readonly status: "succeeded"; readonly summary: string }
  | { readonly status: "failed"; readonly code: ExecutionFailureCode; readonly message: string }
  | { readonly status: "cancelled" };

/** Persisted server identity for one consent and immutable task version. */
export interface BackgroundTaskExecution {
  readonly principalId: string;
  readonly taskId: string;
  readonly taskVersionId: string;
  readonly taskRunId: string;
  readonly consentRevision: number;
}

export interface ExecutionRecord {
  readonly background?: BackgroundTaskExecution | undefined;
  readonly trigger?: { triggerId: string; version: number; occurrenceId: string } | undefined;
  readonly id: string;
  readonly organisationId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly agentProfileId: string;
  readonly compositionSnapshot: CompositionSnapshot;
  readonly status: ExecutionStatus;
  readonly createdAt: string;
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly cancellationRequestedAt: string | null;
  readonly effectiveLimits: RequestedExecutionLimits;
  readonly budget: ExecutionBudgetSnapshot;
  readonly workerAttempts: number;
  readonly correlationId: string;
  readonly simulationGeneration: number;
  readonly terminalOutcome: ExecutionTerminalOutcome | null;
  readonly revision: number;
}

export interface ExecutionQueueMessage {
  readonly executionId: string;
  readonly simulationGeneration: number;
}

export const LegalExecutionTransitions = {
  queued: ["running", "cancelled", "failed"],
  running: ["waiting-human", "waiting-tool", "succeeded", "failed", "cancelled"],
  "waiting-human": ["queued", "cancelled", "failed"],
  "waiting-tool": ["queued", "cancelled", "failed"],
  succeeded: [],
  failed: [],
  cancelled: []
} as const satisfies Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>>;

export class InvalidExecutionTransitionError extends Error {
  constructor(readonly from: ExecutionStatus, readonly to: ExecutionStatus) {
    super(`Invalid execution transition: ${from} -> ${to}`);
  }
}

export class ExecutionCancellationPendingError extends Error {
  constructor() {
    super("Execution cancellation is pending");
  }
}

function isTerminal(status: ExecutionStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export function nextExecutionRevision(current: ExecutionRecord, occurredAt: string): number {
  const timestamp = Date.parse(occurredAt);
  const previous = Date.parse(current.updatedAt);
  if (!Number.isFinite(timestamp) || !Number.isFinite(previous) || timestamp < previous) {
    throw new Error("Execution timestamps must be nondecreasing");
  }
  if (!Number.isSafeInteger(current.revision + 1)) throw new Error("Execution revision overflow");
  return current.revision + 1;
}

export function transitionExecutionRecord(
  current: ExecutionRecord,
  status: ExecutionStatus,
  occurredAt: string,
  terminalOutcome: ExecutionTerminalOutcome | null = null
): ExecutionRecord {
  if (!LegalExecutionTransitions[current.status].some((next) => next === status)) {
    throw new InvalidExecutionTransitionError(current.status, status);
  }
  if (current.cancellationRequestedAt !== null && status !== "cancelled") {
    throw new ExecutionCancellationPendingError();
  }
  if ((status === "succeeded" && terminalOutcome?.status !== "succeeded") ||
      (status === "failed" && terminalOutcome?.status !== "failed") ||
      (status === "cancelled" && terminalOutcome?.status !== "cancelled") ||
      (!isTerminal(status) && terminalOutcome !== null)) {
    throw new Error("Execution terminal outcome does not match the target state");
  }
  const revision = nextExecutionRevision(current, occurredAt);
  const workerAttempts = current.workerAttempts + (status === "running" ? 1 : 0);
  if (!Number.isSafeInteger(workerAttempts)) throw new Error("Execution attempt overflow");

  return {
    ...current,
    status,
    queuedAt: status === "queued" ? occurredAt : current.queuedAt,
    startedAt: status === "running" && current.startedAt === null ? occurredAt : current.startedAt,
    updatedAt: occurredAt,
    workerAttempts,
    completedAt: isTerminal(status) ? occurredAt : null,
    cancellationRequestedAt: status === "cancelled" ? current.cancellationRequestedAt ?? occurredAt : current.cancellationRequestedAt,
    terminalOutcome,
    revision
  };
}

export function claimExecutionRecord(current: ExecutionRecord, occurredAt: string): ExecutionRecord {
  if (current.status !== "running") return transitionExecutionRecord(current, "running", occurredAt);
  const revision = nextExecutionRevision(current, occurredAt);
  if (!Number.isSafeInteger(current.workerAttempts + 1)) throw new Error("Execution attempt overflow");
  return { ...current, updatedAt: occurredAt, revision, workerAttempts: current.workerAttempts + 1 };
}

export function effectiveExecutionLimits(
  requested: RequestedExecutionLimits,
  ceilings: RequestedExecutionLimits
): RequestedExecutionLimits {
  const limit = (requestedValue: number, ceilingValue: number) => Math.min(requestedValue, ceilingValue);
  const optionalLimit = (requestedValue: number | undefined, ceilingValue: number | undefined) =>
    requestedValue === undefined ? ceilingValue : ceilingValue === undefined ? requestedValue : Math.min(requestedValue, ceilingValue);
  const maxTotalTokens = optionalLimit(requested.maxTotalTokens, ceilings.maxTotalTokens);
  const maxCostUsdMicros = optionalLimit(requested.maxCostUsdMicros, ceilings.maxCostUsdMicros);
  return {
    maxSteps: limit(requested.maxSteps, ceilings.maxSteps),
    maxToolInvocations: limit(requested.maxToolInvocations, ceilings.maxToolInvocations),
    maxDurationMs: limit(requested.maxDurationMs, ceilings.maxDurationMs),
    maxRetries: limit(requested.maxRetries, ceilings.maxRetries),
    ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
    ...(maxCostUsdMicros === undefined ? {} : { maxCostUsdMicros })
  };
}
