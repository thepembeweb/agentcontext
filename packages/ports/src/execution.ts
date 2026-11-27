import type {
  ExecutionQueueMessage, ExecutionRecord, ExecutionStatus, ExecutionTerminalOutcome
} from "@agentcontext/domain/execution";

export interface ExecutionTransitionCommand {
  readonly executionId: string;
  readonly simulationGeneration: number;
  readonly expectedRevision: number;
  readonly status: ExecutionStatus;
  readonly occurredAt: string;
  readonly terminalOutcome: ExecutionTerminalOutcome | null;
}

export interface ExecutionCancellationCommand {
  readonly executionId: string;
  readonly simulationGeneration: number;
  readonly expectedRevision: number;
  readonly requestedAt: string;
}

export type ExecutionMutationResult =
  | { readonly status: "updated"; readonly execution: ExecutionRecord }
  | { readonly status: "unchanged"; readonly execution: ExecutionRecord }
  | { readonly status: "stale" }
  | { readonly status: "not_found" }
  | { readonly status: "wrong_generation" }
  | { readonly status: "invalid_transition" }
  | { readonly status: "cancellation_pending"; readonly execution: ExecutionRecord };

export interface ExecutionRepository {
  create(execution: ExecutionRecord): Promise<"created" | "duplicate">;
  findById(executionId: string): Promise<ExecutionRecord | null>;
  listByWorkspace(workspaceId: string): Promise<readonly ExecutionRecord[]>;
  listRecoverableQueued(simulationGeneration: number): Promise<readonly ExecutionRecord[]>;
  transition(command: ExecutionTransitionCommand): Promise<ExecutionMutationResult>;
  requestCancellation(command: ExecutionCancellationCommand): Promise<ExecutionMutationResult>;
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
  simulateDuplicate(message: ExecutionQueueMessage): Promise<void>;
}

export type ExecutionHandlerResult =
  | { readonly status: "succeeded"; readonly summary?: string }
  | { readonly status: "failed" }
  | { readonly status: "waiting-human" }
  | { readonly status: "waiting-tool" }
  | { readonly status: "cancelled" };

export interface ExecutionHandler {
  execute(input: { readonly execution: ExecutionRecord; readonly signal: AbortSignal }): Promise<ExecutionHandlerResult>;
}
