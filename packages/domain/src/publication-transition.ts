import type { AuditEvent,PublicationPolicy,WorkspaceRole } from "./identity";
import type { KnowledgeDocument } from "./knowledge";
import type { Publication,PublicationApproval,PublicationReview } from "./knowledge-resources";

export interface PublicationTransition {
  previousDocument: KnowledgeDocument;
  updatedDocument: KnowledgeDocument;
  previousReview: PublicationReview | null;
  updatedReview: PublicationReview;
  publication: Publication | null;
  audit: AuditEvent;
}

const date = (value: string) => Number.isFinite(Date.parse(value));
function equal(a: unknown,b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return false;
  const entries = Object.entries(a);
  return entries.length === Object.keys(b).length && entries.every(([key,value]) => Object.hasOwn(b,key) && equal(value,Reflect.get(b,key)));
}

export function validPublicationTransition(input: PublicationTransition,policy: PublicationPolicy,activeReviewerRole: WorkspaceRole | null) {
  const { previousDocument: before,updatedDocument: doc,previousReview: prior,updatedReview: next,publication: pub,audit } = input;
  if (!audit.actorId || !audit.id || !audit.requestId || !date(audit.timestamp) || audit.resourceId !== next.id ||
      audit.workspaceId !== before.workspaceId || audit.organisationId !== before.organisationId ||
      audit.resourceType !== "publication-review" || audit.outcome !== "success" || !next.id || !date(next.submittedAt) ||
      next.workspaceId !== before.workspaceId || next.documentId !== before.id || next.revisionId !== before.currentDraftRevisionId ||
      !date(doc.updatedAt) || !equal(before,{ ...doc,status: before.status,publishedRevisionId: before.publishedRevisionId,updatedAt: before.updatedAt })) return false;
  const documentIs = (status: KnowledgeDocument["status"],pointer = before.publishedRevisionId) =>
    doc.status === status && doc.publishedRevisionId === pointer;
  const metadataIs = (a?: PublicationApproval) => equal(a ? { revisionId: a.revisionId,reviewerId: a.reviewerId,
    authorId: a.authorId,reviewPolicy: a.policy,selfApproval: a.selfApproval } : { revisionId: next.revisionId },audit.metadata);
  if (!prior) return audit.action === "publication:submit" && metadataIs() && next.version === 1 && next.status === "awaiting-review" &&
    next.submittedBy === audit.actorId && next.changeRequest === null && next.approvals.length === 0 && pub === null &&
    before.publishedRevisionId !== next.revisionId && documentIs("in-review");
  if (next.version !== prior.version+1 || !equal(prior,{ ...next,version: prior.version,status: prior.status,
    approvals: prior.approvals,changeRequest: prior.changeRequest })) return false;
  if (audit.action !== "publication:changes-requested" && !equal(prior.changeRequest,next.changeRequest)) return false;
  const last = prior.approvals.at(-1), approval = next.approvals.at(-1);
  const reviewerEligible = (a: PublicationApproval) => activeReviewerRole !== null && a.selfApproval === (a.reviewerId === next.authorId) &&
    (!a.selfApproval || (policy === "allow-owner-self-approval" && activeReviewerRole === "owner"));
  switch (audit.action) {
    case "publication:changes-requested": {
      const req = next.changeRequest;
      return prior.status === "awaiting-review" && next.status === "changes-requested" && !!req && req.requestedBy === audit.actorId &&
        date(req.requestedAt) && !!req.message.trim() && req.message.length <= 1000 && metadataIs() &&
        equal(prior.approvals,next.approvals) && pub === null && documentIs("draft");
    }
    case "publication:approve":
      return prior.status === "awaiting-review" && next.status === "approved" && !!approval && !!approval.id &&
        prior.approvals.length < 1000 && !prior.approvals.some(a => a.id === approval.id) && equal(prior.approvals,next.approvals.slice(0,-1)) &&
        approval.reviewerId === audit.actorId && approval.authorId === next.authorId && approval.revisionId === next.revisionId &&
        approval.policy === policy && reviewerEligible(approval) && date(approval.approvedAt) && approval.invalidatedAt === null &&
        metadataIs(approval) && pub === null && documentIs("in-review");
    case "publication:approval:invalidate":
      return prior.status === "approved" && next.status === "awaiting-review" && !!last && last.invalidatedAt === null &&
        equal(next.approvals,[...prior.approvals.slice(0,-1),{ ...last,invalidatedAt: audit.timestamp }]) &&
        metadataIs(last) && pub === null && documentIs(before.status);
    case "publication:publish":
      return prior.status === "approved" && next.status === "published" && !!last && last.invalidatedAt === null &&
        reviewerEligible(last) && equal(prior.approvals,next.approvals) && last.authorId === next.authorId && last.revisionId === next.revisionId &&
        !!pub && !!pub.id && pub.workspaceId === before.workspaceId && pub.documentId === before.id && pub.revisionId === next.revisionId &&
        pub.approvedBy === last.reviewerId && pub.publishedBy === audit.actorId && date(pub.publishedAt) && pub.status === "published" &&
        pub.indexingStatus === "pending" && pub.indexingAttempt === 0 && metadataIs(last) && documentIs("published",next.revisionId);
    default: return false;
  }
}
