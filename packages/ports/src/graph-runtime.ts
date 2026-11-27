import type { ModelJson, ModelJsonObject, ModelResult, ToolDefinition, VersionedReference } from "@agentcontext/domain";
import type {
  ExecutionBudgetSnapshot, ExecutionCheckpoint, ExecutionRecord, ToolAttemptOutcome, ToolAttemptReceipt, ToolInvocationInput
} from "@agentcontext/domain/execution";

export interface GraphPendingWrite {
  readonly taskId: string;
  readonly taskPath: string;
  readonly index: number;
  readonly channel: string;
  readonly value: ModelJson;
}

/** Worker-owned root namespace. Every method checks scope and authority synchronously at use. */
export interface ExecutionGraphAccess {
  check(): void;
  /** Sample the exclusive UTC deadline and remaining duration at the authoritative fence/IAM check. */
  timeAllowance(): { readonly deadlineMs: number; readonly remainingMs: number };
  checkAdmission(receipt: ToolAttemptReceipt, operationKey: string, tool: VersionedReference,
    resource: ToolInvocationInput["resource"], argumentsHash: string): void;
  checkResult(invocationId: string, resultRef: string): void;
  budget(): ExecutionBudgetSnapshot;
  checkpoint(id?: string): ExecutionCheckpoint | null;
  checkpoints(): readonly ExecutionCheckpoint[];
  pending(checkpointId: string): readonly GraphPendingWrite[];
  putPending(checkpointId: string, writes: readonly GraphPendingWrite[]): void;
  modelOutcome(callId: string, fingerprint: string): ModelResult | null;
  completeModel(callId: string, fingerprint: string, result: ModelResult): void;
}

export interface ToolGatewayContext {
  readonly execution: ExecutionRecord;
  readonly check: () => void;
  readonly checkAdmission: ExecutionGraphAccess["checkAdmission"];
  readonly checkResult: ExecutionGraphAccess["checkResult"];
  readonly signal: AbortSignal;
  readonly deadline: number;
}

export interface ToolGateway {
  selectResource(execution: ExecutionRecord, tool: VersionedReference): ToolInvocationInput["resource"] | null;
  supports(tool: ToolDefinition): boolean;
  dispatch(context: ToolGatewayContext, request: {
    readonly tool: VersionedReference; readonly arguments: ModelJsonObject; readonly resource: ToolInvocationInput["resource"];
    readonly receipt: ToolAttemptReceipt; readonly idempotencyKey: string;
  }): Promise<ToolAttemptOutcome>;
  retrieve(context: ToolGatewayContext, invocationId: string, resultRef: string): ModelJson;
}
