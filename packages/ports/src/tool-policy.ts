import type { AuditEvent, RetiredToolPolicy, ToolPermissionPolicy, ToolPolicyContext, ToolPolicyDecision } from "@agentcontext/domain";

export interface ToolPolicyRepository {
  epoch(org: string, workspace: string): number;
  policies(org: string, workspace: string): ToolPermissionPolicy[];
  commit(policy: ToolPermissionPolicy | RetiredToolPolicy, expectedEpoch: number, expectedRevision: number,
    event: AuditEvent, current: () => boolean): Promise<boolean>;
}
export interface ToolPolicyAuthority {
  /** Context and membership come from current, trusted gateway authority. Revalidate at every effect or disclosure. */
  prepare(context: ToolPolicyContext): (time: number) => ToolPolicyDecision;
}
