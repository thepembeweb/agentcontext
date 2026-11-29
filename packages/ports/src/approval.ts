import type { ApprovalConsumption, AuditEvent, HumanApproval } from "@agentcontext/domain";
import type { CheckpointScope, ExecutionRecord, ToolInvocationRecord } from "@agentcontext/domain/execution";

/** Only the winning commit calls the optional synchronous witness. A failure after installation
 * throws ApprovalConsumptionCommittedError with the original receipt and observed witness state.
 * Neither a return value nor witness completion establishes gateway claim, issue or provider outcome. */
export interface RuntimeApprovals {
  consumedWrite?(execution: ExecutionRecord, invocationId: string): { binding: import("@agentcontext/domain").WriteOperationBinding; receipt: import("@agentcontext/domain/execution").ToolAttemptReceipt } | null;
  assess(access: import("./graph-runtime").ExecutionGraphAccess, invocationId: string, args: import("@agentcontext/domain").ModelJsonObject): Promise<HumanApproval | null>;
  evidence(execution: ExecutionRecord, invocationId: string, attemptId: string, approvalId: string): Promise<(time: number) => boolean>;
  request(access: import("./graph-runtime").ExecutionGraphAccess, invocationId: string, args: import("@agentcontext/domain").ModelJsonObject): Promise<HumanApproval>;
  consume(access: import("./graph-runtime").ExecutionGraphAccess, id: string, receipt: import("@agentcontext/domain/execution").ToolAttemptReceipt,
    args: import("@agentcontext/domain").ModelJsonObject, atCommit?: () => undefined): Promise<
      { kind: "recorded"; consumption: ApprovalConsumption; witness: "completed" | "not-requested" } |
      { kind: "historical"; consumption: ApprovalConsumption; witness: "not-repeated" }>;
}

export interface ApprovalSubject {
  execution: ExecutionRecord;
  invocation: ToolInvocationRecord;
  current(): boolean;
}
/** New resolution and consumption times are assigned by the repository under its write lock. */
export type ApprovalMutation = Omit<HumanApproval, "resolution" | "consumption"> & {
  resolution: (Omit<NonNullable<HumanApproval["resolution"]>, "at"> & { at?: string }) | null;
  consumption: (Omit<ApprovalConsumption, "at"> & { at?: string }) | null;
};
export interface ApprovalRepository {
  list(org: string, workspace: string, generation: number): HumanApproval[];
  commit(next: ApprovalMutation, expectedRevision: number, event: AuditEvent, guard: () => boolean,
    committed?: (accepted: HumanApproval, timestamp: string) => undefined): Promise<HumanApproval | false>;
}
export type ApprovalSubjectReader = (scope: CheckpointScope, invocationId: string) => ApprovalSubject | null;
