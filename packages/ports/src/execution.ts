import type {
  CheckpointScope, ExecutionCheckpoint, ExecutionCheckpointInput, ExecutionFence, ExecutionLease, ExecutionScope,
  ExecutionQueueMessage, ExecutionRecord, ExecutionStatus, ExecutionTerminalOutcome,
  ModelCallAllowance, ModelCallSettlement
} from "@agentcontext/domain/execution";
import type { ExecutionGraphAccess } from "./graph-runtime";
import type { ToolInvocationAuthority } from "./tool-invocation";
import type { ExecutionFailureCode } from "@agentcontext/domain/execution";
export * from "./graph-runtime";
export * from "./tool-gateway";
import type { ModelResult } from "@agentcontext/domain";
import type { ExecutionToolLedger } from "./tool-invocation";
export * from "./tool-invocation";

/** Check the IAM revision and exclusive expiry synchronously, using the commit timestamp when supplied. */
export type ExecutionWriteGuard = (commitTime?: number) => boolean;

export interface ExecutionTransitionCommand {
  readonly executionId: string;
  readonly simulationGeneration: number;
  readonly expectedRevision: number;
  readonly status: ExecutionStatus;
  readonly occurredAt: string;
  readonly terminalOutcome: ExecutionTerminalOutcome | null;
  readonly authorise?: ExecutionWriteGuard;
  readonly fence?: ExecutionFence;
  readonly suspension?: import("@agentcontext/domain").ApprovalSuspension;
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
  | { readonly status: "stale_lease" }
  | { readonly status: "deadline_elapsed" }
  | { readonly status: "invocation_unresolved" }
  | { readonly status: "result_unavailable" }
  | { readonly status: "revision_exhausted" }
  | { readonly status: "invocation_classification_failed" }
  | { readonly status: "invalid_transition" }
  | { readonly status: "cancellation_pending"; readonly execution: ExecutionRecord };

export interface ExecutionRepository {
  findStart(scope: Pick<ExecutionRecord,"simulationGeneration"|"organisationId"|"workspaceId"|"principalId">, key:string, input:import("@agentcontext/domain").ModelJson | undefined, authorise?: ExecutionWriteGuard): "stale_authorisation" | "input_conflict" | {existing:ExecutionRecord} | null;
  create(execution: ExecutionRecord, authorise?: ExecutionWriteGuard, idempotencyKey?: string, protectedInput?: import("@agentcontext/domain").ModelJson):
    Promise<"created" | "input_conflict" | "duplicate" | "stale_authorisation" | { readonly existing: ExecutionRecord }>;
  findById(executionId: string): Promise<ExecutionRecord | null>;
  listByWorkspace(workspaceId: string): Promise<readonly ExecutionRecord[]>;
  observe(execution: ExecutionRecord, after: number, authorise: ExecutionWriteGuard): {
    record: ExecutionRecord; page: {events: import("@agentcontext/domain/execution").ExecutionEvent[]; reset:boolean; floor:number; more:boolean} | null
  } | null;
  protectedQuestion(execution: ExecutionRecord, authorise: ExecutionWriteGuard): import("@agentcontext/domain").ModelJson | null;
  protectedResult(execution: ExecutionRecord, authorise: ExecutionWriteGuard): import("@agentcontext/domain").ModelJson | null;
  listRecoverable(simulationGeneration: number): Promise<readonly ExecutionRecord[]>;
  transition(command: ExecutionTransitionCommand): Promise<ExecutionMutationResult>;
  rejectUnowned(command: Omit<ExecutionTransitionCommand, "status" | "fence" | "authorise" | "terminalOutcome">,
    failure: { readonly status: "failed"; readonly code: "AUTHORIZATION_REVOKED" | "AGENT_UNAVAILABLE" | "INVALID_GRAPH_STATE"; readonly message: string }):
    Promise<ExecutionMutationResult>;
  requestCancellation(command: ExecutionCancellationCommand): Promise<ExecutionMutationResult>;
  /** Check the required IAM guard atomically with admission and budget revision advancement. */
  reserveModelCall(scope: ExecutionBudgetScope, modelCallId: string, allowance: ModelCallAllowance,
    authorise: ExecutionWriteGuard, fence: ExecutionFence): Promise<ExecutionBudgetMutation>;
  reconcileModelCall(scope: ExecutionBudgetScope, modelCallId: string, settlement: ModelCallSettlement): Promise<ExecutionBudgetMutation>;
  hasUnsettledModelCalls(scope: ExecutionBudgetScope): Promise<boolean>;
}

/** Accounting is scoped to one claimed execution and runtime generation. */
export type ExecutionBudgetScope = ExecutionScope;

export type ExecutionBudgetMutation =
  | "reserved" | "reconciled" | "unchanged" | "insufficient" | "conflict" | "invalid" | "unavailable"
  | "authorisation_denied" | "stale_authorisation" | "revision_exhausted" | "stale_lease";

export interface ExecutionLeaseRepository {
  /** Elapsed budget remaining since the first successful claim, including recovery and suspension. */
  remainingDuration(execution: ExecutionRecord): number;
  acquireLease(scope: ExecutionScope, workerId: string, durationMs: number, authorise: ExecutionWriteGuard):
    Promise<{ readonly status: "acquired"; readonly lease: ExecutionLease } |
      { readonly status: "busy" | "unavailable" | "stale_authorisation" | "fence_exhausted" }>;
  renewLease(fence: ExecutionFence, durationMs: number): Promise<ExecutionLease | null>;
  releaseLease(fence: ExecutionFence): Promise<boolean>;
  isLeaseCurrent(fence: ExecutionFence): Promise<boolean>;
}

export type CheckpointMutation = "persisted" | "unchanged" | "conflict" | "invalid" | "incompatible" | "invocation_unresolved" |
  "invocation_links_required" |
  "unavailable" | "stale_lease" | "authorisation_denied" | "stale_authorisation" | "sequence_exhausted";

export interface CheckpointRepository {
  persistCheckpoint(scope: CheckpointScope, input: ExecutionCheckpointInput, fence: ExecutionFence,
    authorise: ExecutionWriteGuard): Promise<CheckpointMutation>;
  findCheckpoint(scope: CheckpointScope, namespace: string, id: string): Promise<ExecutionCheckpoint | null>;
  latestCheckpoint(scope: CheckpointScope, namespace: string): Promise<ExecutionCheckpoint | null>;
  listCheckpoints(scope: CheckpointScope, namespace: string): Promise<readonly ExecutionCheckpoint[]>;
}

export interface ExecutionGraphRepository {
  graphAccess(authority: ToolInvocationAuthority): ExecutionGraphAccess;
}

export interface ExecutionModelBudget {
  /** Only "reserved" admits a new logical call. Dispatch requires separate authorisation. */
  reserve(modelCallId: string, allowance: ModelCallAllowance): Promise<ExecutionBudgetMutation>;
  reconcile(modelCallId: string, result: ModelResult, requestHash?: string, issueProof?: string): Promise<ExecutionBudgetMutation>;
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

/** Per-receive capability. The adapter retains the private receipt handle in these closures. */
export interface NotificationDelivery {
  readonly message: ExecutionQueueMessage;
  readonly logicalId: string;
  readonly attempt: number;
  acknowledge(): Promise<void>;
  visibility(seconds: number): Promise<void>;
}
export interface ExecutionNotificationQueue {
  publish(message: ExecutionQueueMessage, logicalId: string): Promise<string>;
  poll(signal?: AbortSignal): Promise<NotificationDelivery | "invalid" | null>;
}

export type ExecutionHandlerResult =
  | { readonly status: "succeeded"; readonly summary?: string | undefined }
  | { readonly status: "failed"; readonly code?: ExecutionFailureCode | undefined }
  | { readonly status: "waiting-human"; readonly suspension?: import("@agentcontext/domain").ApprovalSuspension | undefined }
  | { readonly status: "waiting-tool" }
  | { readonly status: "cancelled" };

export interface ExecutionHandler {
  execute(input: {
    readonly execution: ExecutionRecord;
    readonly persistence?: import("./graph-runtime").DurableGraphPersistence;
    readonly toolEffects?: import("./graph-runtime").DurableToolEffects;
    readonly signal: AbortSignal;
    readonly budget: ExecutionModelBudget;
    readonly lease: ExecutionLease;
    readonly checkpoint: ExecutionCheckpoint | null;
    readonly persistCheckpoint: (input: ExecutionCheckpointInput) => Promise<CheckpointMutation>;
    readonly toolLedger: ExecutionToolLedger;
    readonly graphAccess: () => Promise<ExecutionGraphAccess>;
  }): Promise<ExecutionHandlerResult>;
}

export { recordTrace, safeTraceObserver, type ExecutionTraceRepository } from "./execution-trace";
