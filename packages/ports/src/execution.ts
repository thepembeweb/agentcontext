import type {
  ExecutionQueueMessage, ExecutionRecord, ExecutionStatus, ExecutionTerminalOutcome,
  ModelCallAllowance, ModelCallSettlement
} from "@agentcontext/domain/execution";
import type { ModelResult } from "@agentcontext/domain";

/** Check the current IAM revision and exclusive expiry synchronously at the commit boundary. */
export type ExecutionWriteGuard = () => boolean;

export interface ExecutionTransitionCommand {
  readonly executionId: string;
  readonly simulationGeneration: number;
  readonly expectedRevision: number;
  readonly status: ExecutionStatus;
  readonly occurredAt: string;
  readonly terminalOutcome: ExecutionTerminalOutcome | null;
  readonly authorise?: ExecutionWriteGuard;
}

export interface ExecutionCancellationCommand {
  readonly executionId: string;
  readonly simulationGeneration: number;
  readonly expectedRevision: number;
  readonly requestedAt: string;
  readonly authorise?: ExecutionWriteGuard;
}

export type ExecutionMutationResult =
  | { readonly status: "updated"; readonly execution: ExecutionRecord }
  | { readonly status: "unchanged"; readonly execution: ExecutionRecord }
  | { readonly status: "stale" }
  | { readonly status: "not_found" }
  | { readonly status: "wrong_generation" }
  | { readonly status: "stale_authorisation" }
  | { readonly status: "invalid_transition" }
  | { readonly status: "cancellation_pending"; readonly execution: ExecutionRecord };

export interface ExecutionRepository {
  create(execution: ExecutionRecord, authorise?: ExecutionWriteGuard, idempotencyKey?: string):
    Promise<"created" | "duplicate" | "stale_authorisation" | { readonly existing: ExecutionRecord }>;
  findById(executionId: string): Promise<ExecutionRecord | null>;
  listByWorkspace(workspaceId: string): Promise<readonly ExecutionRecord[]>;
  listRecoverableQueued(simulationGeneration: number): Promise<readonly ExecutionRecord[]>;
  transition(command: ExecutionTransitionCommand): Promise<ExecutionMutationResult>;
  requestCancellation(command: ExecutionCancellationCommand): Promise<ExecutionMutationResult>;
  /** Check the required IAM guard atomically with admission and budget revision advancement. */
  reserveModelCall(scope: ExecutionBudgetScope, modelCallId: string, allowance: ModelCallAllowance,
    authorise: ExecutionWriteGuard): Promise<ExecutionBudgetMutation>;
  reconcileModelCall(scope: ExecutionBudgetScope, modelCallId: string, settlement: ModelCallSettlement): Promise<ExecutionBudgetMutation>;
}

/** Accounting is scoped to one claimed execution and runtime generation. */
export interface ExecutionBudgetScope {
  readonly executionId: string;
  readonly simulationGeneration: number;
}

export type ExecutionBudgetMutation =
  | "reserved" | "reconciled" | "unchanged" | "insufficient" | "conflict" | "invalid" | "unavailable"
  | "authorisation_denied" | "stale_authorisation" | "revision_exhausted";

export interface ExecutionModelBudget {
  /** Only "reserved" admits a new logical call. Dispatch requires separate authorisation. */
  reserve(modelCallId: string, allowance: ModelCallAllowance): Promise<ExecutionBudgetMutation>;
  reconcile(modelCallId: string, result: ModelResult): Promise<ExecutionBudgetMutation>;
}

export interface ExecutionQueueDelivery {
  readonly deliveryId: string;
  readonly message: ExecutionQueueMessage;
  readonly attempt: number;
}

export interface ExecutionQueue {
  enqueue(message: ExecutionQueueMessage): Promise<void>;
  receive(): Promise<ExecutionQueueDelivery | null>;
  acknowledge(deliveryId: string): Promise<void>;
  retry(deliveryId: string): Promise<void>;
}

export type ExecutionHandlerResult =
  | { readonly status: "succeeded"; readonly summary?: string | undefined }
  | { readonly status: "failed" }
  | { readonly status: "waiting-human" }
  | { readonly status: "waiting-tool" }
  | { readonly status: "cancelled" };

export interface ExecutionHandler {
  execute(input: {
    readonly execution: ExecutionRecord;
    readonly signal: AbortSignal;
    readonly budget: ExecutionModelBudget;
  }): Promise<ExecutionHandlerResult>;
}
