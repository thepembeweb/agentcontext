import type { AuditEvent } from "@agentcontext/domain";
import type { IamState } from "./iam-state";
import { appendAudit } from "./records";
import { KnowledgeRows,requireState } from "./knowledge-state";
import { decode,fingerprint } from "./schema";

// Runs inside the policy writer's IAM transaction. Tighten-then-relax cannot revive a self approval.
export async function invalidateSelfApprovals(state: IamState,cause: AuditEvent) {
  const org = state.organisationId;
  const approved = await state.tx.collection("knowledge_reviews").list({ organisationId: org,
    ...(cause.workspaceId && { workspaceId: cause.workspaceId }),"value.status": "approved" },1001);
  requireState(approved.length <= 1000);
  for (const raw of approved) {
    const row = decode("knowledge_reviews",raw), r = new KnowledgeRows(state.tx,{ organisationId: org,workspaceId: row.workspaceId });
    const approval = await r.one("knowledge_approvals",{ reviewId: row.id,invalidatedAt: null,"value.selfApproval": true });
    if (!approval) continue;
    await r.replace("knowledge_approvals",approval.id,approval.revision,{ ...approval,invalidatedAt: cause.timestamp });
    await r.replace("knowledge_reviews",row.id,row.revision,{ ...row, value: { ...row.value,status: "awaiting-review",version: row.value.version+1 } });
    const a = approval.value;
    await appendAudit(state.tx,{ ...cause,id: fingerprint([cause.id,approval.id]),workspaceId: row.workspaceId,
      resourceType: "publication-review",action: "publication:approval:invalidate",resourceId: row.id,
      metadata: { reviewerId: a.reviewerId,authorId: a.authorId,revisionId: a.revisionId,reviewPolicy: a.policy,selfApproval: true } });
  }
}
