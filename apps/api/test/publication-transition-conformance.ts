import { expect } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import type { PublicationApproval } from "@agentcontext/domain";
import type { PlatformWriteResult,PublicationCommit } from "@agentcontext/ports";
import type { FastifyInstance } from "fastify";
import { login } from "./iam-conformance";
import { client } from "./knowledge-conformance";

type Change = (command: PublicationCommit) => void;
export async function checkReviewCommand(input: PublicationCommit,commit: (cmd: PublicationCommit) => Promise<PlatformWriteResult>,
  snapshot: () => Promise<unknown>) {
  if (input.audit.action === "publication:publish") {
    const invalidation = structuredClone(input);
    invalidation.audit.action = "publication:approval:invalidate";
    invalidation.updatedReview.status = "awaiting-review";
    invalidation.updatedReview.approvals.at(-1)!.invalidatedAt = invalidation.audit.timestamp;
    invalidation.updatedDocument = structuredClone(input.previousDocument);
    invalidation.publication = null;
    await checkRejected(invalidation,commit,snapshot);
  }
  await checkRejected(input,commit,snapshot);
  // Detach the canonical command before its first asynchronous read.
  const caller = structuredClone(input),pending = commit(caller);
  caller.updatedDocument.searchableRevisionId = "other";
  caller.updatedReview.submittedBy = "other";
  caller.audit.metadata.reviewerId = "other";
  if (caller.updatedReview.approvals.length) caller.updatedReview.approvals[0]!.reviewerId = "other";
  if (caller.publication) caller.publication.id = "other";
  return pending;
}

async function checkRejected(input: PublicationCommit,commit: (cmd: PublicationCommit) => Promise<PlatformWriteResult>,snapshot: () => Promise<unknown>) {
  const review = input.updatedReview,change = input.audit.action;
  const approval: PublicationApproval = { id: "fixture-approval",authorId: review.authorId,reviewerId: review.authorId,
    revisionId: review.revisionId,selfApproval: true,policy: "allow-owner-self-approval",invalidatedAt: null,approvedAt: review.submittedAt };
  const changes: Record<string,Change> = {
    action: c => { c.audit.action = "knowledge:update"; },outcome: c => { c.audit.outcome = "failure"; },
    resource: c => { c.audit.resourceId = "other"; },resourceType: c => { c.audit.resourceType = "document"; },
    revisionMetadata: c => { c.audit.metadata.revisionId = "other"; },reviewerMetadata: c => { c.audit.metadata.reviewerId = "other"; },
    selfMetadata: c => { c.audit.metadata.selfApproval = "different"; },auditTime: c => { c.audit.timestamp = "invalid"; },
    revisionAuthor: c => { c.updatedReview.authorId = "other"; },version: c => { c.updatedReview.version++; },
    draft: c => { c.updatedDocument.currentDraftRevisionId = "other"; },collection: c => { c.updatedDocument.collectionId = "other"; },
    published: c => { c.updatedDocument.publishedRevisionId = "other"; },searchable: c => { c.updatedDocument.searchableRevisionId = "other"; },
    createdBy: c => { c.updatedDocument.createdBy = "other"; },title: c => { c.updatedDocument.title += " changed"; },
    sourceNote: c => { c.updatedDocument.sourceNote = { id: "other",version: 1 }; },
    refinerySource: c => { c.updatedDocument.refinerySource = { sessionId: "other",sourceId: "other" }; },
    reviewState: c => { c.updatedReview.status = "archived"; }
  };
  if (input.previousReview) {
    for (const field of ["id","authorId","documentId","revisionId","submittedBy","submittedAt"] as const)
      changes["immutable "+field] = c => { c.updatedReview[field] = field === "submittedAt" ? "2001-01-01T00:00:00.000Z" : "other"; };
    for (const state of ["archived","superseded","published","changes-requested"] as const)
      changes["prior "+state] = c => { c.previousReview!.status = state; };
  }
  function approvalField(field: keyof PublicationApproval,value: string | boolean,ordinal: number) {
    return (c: PublicationCommit) => { Reflect.set(c.updatedReview.approvals.at(ordinal)!,field,value); };
  }
  if (!input.previousReview) {
    changes.initialApproval = c => { c.updatedReview.approvals = [approval]; };
    changes.initialStatus = c => { c.updatedReview.status = "approved"; };
    changes.initialSubmitter = c => { c.updatedReview.submittedBy = "other"; };
    changes.initialChange = c => { c.updatedReview.changeRequest = { requestedBy: review.authorId,requestedAt: review.submittedAt,message: "Revise" }; };
    changes.initialPublication = c => { c.publication = { id: "fixture-publication",workspaceId: review.workspaceId,documentId: review.documentId,
      revisionId: review.revisionId,approvedBy: review.authorId,publishedBy: review.authorId,publishedAt: review.submittedAt,
      status: "published",indexingStatus: "pending",indexingAttempt: 0 }; };
  }
  if (change === "publication:changes-requested") {
    changes.emptyMessage = c => { c.updatedReview.changeRequest!.message = " "; };
    changes.longMessage = c => { c.updatedReview.changeRequest!.message = "a".repeat(1001); };
    changes.requester = c => { c.updatedReview.changeRequest!.requestedBy = "other"; };
  }
  if (review.approvals.length) {
    changes.removeApproval = c => { c.updatedReview.approvals.pop(); };
    changes.appendApproval = c => { c.updatedReview.approvals.push(approval); };
    changes.reviewer = approvalField("reviewerId","other",-1);
    changes.approvalAuthor = approvalField("authorId","other",-1);
    changes.approvalRevision = approvalField("revisionId","other",-1);
    const alternatePolicy = review.approvals.at(-1)!.policy === "require-independent-reviewer" ? "allow-owner-self-approval" : "require-independent-reviewer";
    changes.approvalPolicy = approvalField("policy",alternatePolicy,-1);
    changes.selfFlag = approvalField("selfApproval",!review.approvals.at(-1)!.selfApproval,-1);
    changes.approvalTime = approvalField("approvedAt",change === "publication:approve" ? "invalid" : "2001-01-01T00:00:00.000Z",-1);
    changes.invalidated = approvalField("invalidatedAt","2001-01-01T00:00:00.000Z",-1);
    changes.wrongAction = c => { c.audit.action = change === "publication:publish" ? "publication:approve" : "publication:submit"; };
    if (change !== "publication:approve") changes.approvalId = approvalField("id","other",-1);
  }
  if (review.approvals.length > 1) {
    changes.dropHistory = c => { c.updatedReview.approvals.shift(); };
    changes.reorder = c => { c.updatedReview.approvals.reverse(); };
    changes.oldReviewer = approvalField("reviewerId","other",0);
    changes.oldRevision = approvalField("revisionId","other",0);
    changes.oldApprovalTime = approvalField("approvedAt","2001-01-01T00:00:00.000Z",0);
  }
  if (input.publication) {
    for (const field of ["approvedBy","publishedBy","revisionId","documentId","workspaceId"] as const)
      changes["publication "+field] = c => { c.publication![field] = "other"; };
    changes.indexed = c => { c.publication!.indexingStatus = "indexed"; };
    changes.publishedAt = c => { c.publication!.publishedAt = "invalid"; };
  }
  const before = await snapshot();
  for (const [label,alter] of Object.entries(changes)) {
    const candidate = structuredClone(input);
    alter(candidate);
    const result = await commit(candidate).catch(() => "rejected");
    expect(["conflict","rejected","not_found"],change+" / "+label).toContain(result);
  }
  expect(await snapshot(),change+" persisted state").toEqual(before);
  console.info(change,review.version,Object.keys(changes).length,"incompatible repository commands rejected");
}

export async function publicationJourney(app: FastifyInstance) {
  const call = client(app,await login(app));
  const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{ type: "knowledge",name: "Review transitions",description: "" },201)).data;
  const p = { id: ws.id };
  if (ws.publicationPolicy !== "allow-owner-self-approval") await call("updateWorkspacePublicationPolicy",p,{
    expectedPolicy: ws.publicationPolicy,policy: "allow-owner-self-approval" });
  const col = apiContract.createCollection.responses[201].parse(await call("createCollection",p,{ name: "Guide",description: "",tags: [] },201)).data;
  async function draft(slug: string) {
    const doc = apiContract.createDocument.responses[201].parse(await call("createDocument",p,{ title: slug,description: "",tags: [],slug,
      collectionId: col.id,markdown: "Ordering guarantees",changeSummary: "Initial" },201)).data;
    const review = apiContract.submitPublicationReview.responses[201].parse(await call("submitPublicationReview",{ ...p,documentId: doc.id },{
      expectedRevisionId: doc.currentDraftRevisionId },201)).data;
    return { ...p,reviewId: review.id };
  }
  await call("requestPublicationChanges",await draft("revise"),{ expectedVersion: 1,message: "Clarify ordering" });
  const rp = await draft("approved");
  await call("approvePublicationReview",rp,{ expectedVersion: 1 });
  await call("updateWorkspacePublicationPolicy",p,{ expectedPolicy: "allow-owner-self-approval",policy: "require-independent-reviewer" });
  await call("updateWorkspacePublicationPolicy",p,{ expectedPolicy: "require-independent-reviewer",policy: "allow-owner-self-approval" });
  await call("publishReview",rp,{ expectedVersion: 3 },409);
  await call("approvePublicationReview",rp,{ expectedVersion: 3 });
  await call("publishReview",rp,{ expectedVersion: 4 });
  return { ws,rp,call };
}
