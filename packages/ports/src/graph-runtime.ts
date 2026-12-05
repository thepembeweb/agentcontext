import type { ConsumedWriteOperation, ModelJson, ModelJsonObject, ModelResult, ToolDefinition, VersionedReference } from "@agentcontext/domain";
import type {
  ExecutionBudgetSnapshot, ExecutionCheckpoint, ToolAttemptOutcome, ToolAttemptReceipt, ToolInvocationInput
} from "@agentcontext/domain/execution";

export interface GraphPendingWrite {
  readonly taskId: string;
  readonly taskPath: string;
  readonly index: number;
  readonly channel: string;
  readonly value: ModelJson;
}

/** Awaited persistence operations used by the native saver and the model issue boundary. */
export interface DurableGraphPersistence {
  checkpoint(id?: string): Promise<ExecutionCheckpoint | null>;
  checkpoints(): Promise<readonly ExecutionCheckpoint[]>;
  pending(checkpointId: string): Promise<readonly GraphPendingWrite[]>;
  putPending(checkpointId: string, writes: readonly GraphPendingWrite[]): Promise<void>;
  markModelIssue(callId: string, requestHash: string): Promise<string | void>;
  modelOutcome(callId: string, requestHash: string): Promise<ModelResult | null>;
  completeModel(callId: string, requestHash: string, value: ModelResult): Promise<void>;
}

/** Worker-owned root namespace. Every method checks scope and authority synchronously at use. */
export interface ExecutionGraphAccess {
  checkpointRestored?(id: string): void;
  traceLost?(): void;
  traceModel?: import("./model-gateway").ModelTraceObserver;
  check(): void;
  plannedResumes(): number;
  suspension(): import("@agentcontext/domain").ApprovalSuspension | null;
  protectedInput(): ModelJson | null;
  stageResult(value: ModelJson): void | Promise<void>;
  /** Sample the exclusive elapsed-clock deadline and remaining duration at the authoritative fence/IAM check. */
  timeAllowance(): { readonly deadlineMs: number; readonly remainingMs: number };
  /** First receipt time is on the elapsed clock. nowMs is the operational IAM/policy sample. */
  checkAdmission(receipt: ToolAttemptReceipt, operationKey: string, tool: VersionedReference,
    resource: ToolInvocationInput["resource"], argumentsHash: string): { firstAdmissionMs: number; nowMs: number };
  reconcileWrite?(operation: ConsumedWriteOperation, revision: number, evidence: ToolAttemptOutcome,
    current: (time: number) => boolean, publish: () => void): boolean;
  checkResult(invocationId: string, resultRef: string, result?: import("./tool-gateway").ProtectedToolResult): void;
  budget(): ExecutionBudgetSnapshot;
  checkpoint(id?: string): ExecutionCheckpoint | null;
  checkpoints(): readonly ExecutionCheckpoint[];
  pending(checkpointId: string): readonly GraphPendingWrite[];
  putPending(checkpointId: string, writes: readonly GraphPendingWrite[]): void;
  modelOutcome(callId: string, fingerprint: string): ModelResult | null;
  completeModel(callId: string, fingerprint: string, result: ModelResult): void;
}

export interface ProtectedReadRequest {
  readonly tool: VersionedReference;
  readonly receipt: ToolAttemptReceipt;
  readonly args: ModelJsonObject;
  readonly connectorId: string;
  readonly resource: NonNullable<ToolInvocationInput["resource"]>;
  readonly observedAt: string;
  readonly timeoutMs: number;
}

export type ProtectedReadDispatch = (request: ProtectedReadRequest, signal: AbortSignal) => Promise<unknown>;
export interface ToolPublicationBudget {
  readonly signal: AbortSignal;
  remainingMS(): number;
}

/** Scoped by the host to the active execution and lease. Each effect checks current authority in its commit. */
export interface DurableToolEffects {
  readonly readProtected?: ProtectedReadDispatch | undefined;
  markIssue(receipt: ToolAttemptReceipt, operationKey: string, args: ModelJsonObject): Promise<boolean>;
  publish(receipt: ToolAttemptReceipt, outcome: Extract<ToolAttemptOutcome,{ effect: "completed" }>,
    result: import("./tool-gateway").ProtectedToolResult, budget?: ToolPublicationBudget): Promise<void>;
  retrieve(invocationId: string, ref: string): Promise<import("./tool-gateway").ProtectedToolResult | null>;
}
export interface ToolGatewayContext {
  readonly effects?: DurableToolEffects;
  readonly access: ExecutionGraphAccess;
  readonly signal: AbortSignal;
  readonly retainLate: (receipt: ToolAttemptReceipt, evidence: import("@agentcontext/domain/execution").ToolOutcomeEvidence) => Promise<unknown>;
}

export interface ToolGateway {
  reconcile?(context: ToolGatewayContext, invocationId: string, revision: number): Promise<boolean>;
  selectResource(context: ToolGatewayContext, tool: VersionedReference, args: ModelJsonObject): Promise<ToolInvocationInput["resource"]>;
  supports(tool: ToolDefinition): boolean;
  eligible(context: ToolGatewayContext, tool: VersionedReference, targets?: readonly import("@agentcontext/domain/execution").ToolResourceIdentity[]): Promise<boolean>;
  dispatch(context: ToolGatewayContext, request: {
    readonly tool: VersionedReference; readonly arguments: ModelJsonObject; readonly resource: ToolInvocationInput["resource"];
    readonly receipt: ToolAttemptReceipt; readonly idempotencyKey: string; readonly approvalId?: string;
  }): Promise<ToolAttemptOutcome>;
  retrieve(context: ToolGatewayContext, invocationId: string, resultRef: string): Promise<ModelJson>;
}
