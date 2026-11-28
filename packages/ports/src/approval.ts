import type { AuditEvent, HumanApproval } from "@agentcontext/domain";
import type { CheckpointScope, ExecutionRecord, ToolInvocationRecord } from "@agentcontext/domain/execution";

/** Internal worker capability. Returned consumption data is historical evidence; the one-time hook runs at commit. */
export interface RuntimeApprovals {
  request(access: import("./graph-runtime").ExecutionGraphAccess, invocationId: string, args: import("@agentcontext/domain").ModelJsonObject): Promise<HumanApproval>;
  consume(access: import("./graph-runtime").ExecutionGraphAccess, id: string, receipt: import("@agentcontext/domain/execution").ToolAttemptReceipt,
    args: import("@agentcontext/domain").ModelJsonObject, atCommit?: () => undefined): Promise<{
      kind: "historical" | "recorded"; consumption: NonNullable<HumanApproval["consumption"]>;
    }>;
}

export interface ApprovalSubject {
  execution: ExecutionRecord;
  invocation: ToolInvocationRecord;
  current(): boolean;
}
export interface ApprovalRepository {
  list(org: string, workspace: string, generation: number): HumanApproval[];
  commit(next: HumanApproval, expectedRevision: number, event: AuditEvent, guard: () => boolean, committed?: () => undefined): Promise<boolean>;
}
export type ApprovalSubjectReader = (scope: CheckpointScope, invocationId: string) => ApprovalSubject | null;
