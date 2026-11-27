import type { CompositionSnapshot, RequestedExecutionLimits } from "./agent-composition";

export const ExecutionStatuses = [
  "queued", "running", "waiting-human", "waiting-tool", "succeeded", "failed", "cancelled"
] as const;
export const ExecutionFailureCodes = [
  "AGENT_UNAVAILABLE", "AUTHORIZATION_REVOKED", "EXECUTION_TIMEOUT", "HANDLER_FAILED", "EXECUTION_FAILED"
] as const;

export type ExecutionStatus = (typeof ExecutionStatuses)[number];
export type ExecutionFailureCode = (typeof ExecutionFailureCodes)[number];

export type ExecutionTerminalOutcome =
  | { readonly status: "succeeded"; readonly summary: string }
  | { readonly status: "failed"; readonly code: ExecutionFailureCode; readonly message: string }
  | { readonly status: "cancelled" };

export interface ExecutionRecord {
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
  readonly completedAt: string | null;
  readonly cancellationRequestedAt: string | null;
  readonly effectiveLimits: RequestedExecutionLimits;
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
  if (!Number.isFinite(Date.parse(occurredAt))) throw new Error("Invalid execution transition timestamp");

  return {
    ...current,
    status,
    queuedAt: status === "queued" ? occurredAt : current.queuedAt,
    startedAt: status === "running" && current.startedAt === null ? occurredAt : current.startedAt,
    completedAt: isTerminal(status) ? occurredAt : null,
    cancellationRequestedAt: status === "cancelled" ? current.cancellationRequestedAt ?? occurredAt : current.cancellationRequestedAt,
    terminalOutcome,
    revision: current.revision + 1
  };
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
