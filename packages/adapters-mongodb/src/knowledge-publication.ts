import { createChunks, validPublicationTransition, type AuditEvent, type KnowledgeDocument, type Publication, type PublicationReview } from "@agentcontext/domain";
import { IamState } from "./iam-state";
import { KnowledgeChunkDto } from "@agentcontext/contracts";
import type { AuthorisationWriteProof as Proof, PublicationCommit, PublicationDirectory, PublicationTransactions, RetrievalDirectory } from "@agentcontext/ports";
import { KnowledgeRequest, KnowledgeRows, requireState, retainGeneration, same } from "./knowledge-state";
import { fingerprint, type Row } from "./schema";
import type { MongoConfluencePublicationReviews } from "./confluence-publication-review";
import type { MongoKnowledgeSources } from "./knowledge-sources";

async function review(r: KnowledgeRows,row: Row<"knowledge_reviews">): Promise<PublicationReview> {
  const approvals = (await r.list("knowledge_approvals",{ reviewId: row.id })).sort((a,b) => a.ordinal-b.ordinal)
    .map(a => ({ ...a.value,invalidatedAt: a.invalidatedAt }));
  return { ...row.value,approvals };
}

export class MongoPublication implements PublicationDirectory, PublicationTransactions, RetrievalDirectory {
  readonly resumableIndexing = true;
  constructor(protected readonly request: KnowledgeRequest,private readonly failIndex?: () => boolean,
    private readonly protectedReviews?: MongoConfluencePublicationReviews,
    private readonly sources?: Pick<MongoKnowledgeSources,"fenceConfluenceOrigins">) {}
  listReviews(ws: string) { return this.request.read(ws,async r => {
    const reviews: PublicationReview[] = [];
    for (const row of await r.list("knowledge_reviews",{})) reviews.push(await review(r,row));
    return reviews;
  }); }
  findReview(ws: string,id: string) { return this.request.read(ws,async r => {
    const row = await r.one("knowledge_reviews",{ id });
    return row && review(r,row);
  }); }
  listPublications(ws: string,documentId: string) { return this.request.read(ws,async r =>
    (await r.list("knowledge_publications",{ "value.documentId": documentId })).map(p => p.value)); }
  listAllPublications(ws: string, documentIds?: readonly string[]) { return this.request.read(ws,async r =>
    (await r.list("knowledge_publications",documentIds ? { "value.documentId": { $in: [...documentIds] } } : {})).map(p => p.value)); }
  listChunks(ws: string, filter?: { chunkIds?: readonly string[]; documentIds?: readonly string[] }) {
    return this.request.read(ws,async r => (await r.list("knowledge_chunks",{
      ...(filter?.chunkIds && { id: { $in: [...filter.chunkIds] } }),
      ...(filter?.documentIds && { "value.documentId": { $in: [...filter.documentIds] } })
    },10000)).map(c => c.value));
  }
  listSearchCandidates(ws: string,publicationIds?: readonly string[]) { return this.request.read(ws,async r =>
    (await r.list("knowledge_chunks",publicationIds ? { "value.publicationId": { $in: [...publicationIds] } } : {},10000)).map(c => c.value)); }

  commitReview(input: PublicationCommit) {
    return this.request.commit("review",input,[input.audit],input.proof,input.previousReview ? "updated" : "created",async (r,c) => {
      const { previousDocument: before,updatedDocument: doc,previousReview: prior,updatedReview: next,publication } = c;
      const state = new IamState(r.tx,r.scope.organisationId);
      const workspace = await state.workspace(r.scope.workspaceId), org = await state.organisation();
      const reviewer = (c.audit.action === "publication:publish" ? prior : next)?.approvals.at(-1)?.reviewerId;
      const member = reviewer && await state.one("iam_memberships",{ workspaceId: r.scope.workspaceId,userId: reviewer,status: "active" });
      const stored = await r.one("knowledge_reviews",{ id: next.id });
      const document = await r.one("knowledge_documents",{ id: before.id });
      requireState(workspace?.status === "active" && org && before.status !== "archived" &&
        document && same(document.value,before) &&
        (await r.one("knowledge_collections",{ id: before.collectionId }))?.value.status === "active" &&
        (await r.one("knowledge_revisions",{ id: next.revisionId,"value.documentId": before.id }))?.value.createdBy === next.authorId &&
        same(stored && await review(r,stored),prior) && validPublicationTransition(c,org.publicationPolicy.requireIndependentReview ?
          "require-independent-reviewer" : workspace.publicationPolicy,member ? member.role : null));
      const { approvals,...metadata } = next;
      const approvalAuthority = (c.audit.action === "publication:publish" ? prior : next)?.approvals.at(-1)?.reviewAuthorizationId;
      if (c.audit.action === "publication:approve" || c.audit.action === "publication:publish") {
        requireState(approvalAuthority === c.reviewAuthorizationId);
      }
      if (stored?.authorization && ["publication:approve", "publication:publish", "publication:changes-requested"].includes(c.audit.action)) {
        requireState(c.reviewAuthorizationId === stored.authorization.id);
      }
      if (c.reviewAuthorizationId) {
        requireState(prior && stored?.authorization?.id === c.reviewAuthorizationId &&
          stored.authorization.reviewerId === (c.audit.action === "publication:publish" ? reviewer : c.audit.actorId));
        requireState(this.protectedReviews);
        await this.protectedReviews.assertCurrent(r,prior,c.reviewAuthorizationId);
      }
      if (prior && stored) await r.replace("knowledge_reviews",next.id,stored.revision,{ value: metadata,
        ...(stored.authorization && { authorization: stored.authorization }) });
      else await r.insert("knowledge_reviews",{ id: next.id,value: metadata });
      if (c.audit.action === "publication:approve") {
        const approval = approvals.at(-1)!;
        await r.insert("knowledge_approvals",{ id: approval.id,reviewId: next.id,ordinal: approvals.length-1,value: approval,
          auditId: c.audit.id,authorityRevision: c.proof.revision,dependencyRevision: this.request.dependencyRevision,
          validUntil: c.proof.validUntil,invalidatedAt: null,scope: { collectionId: doc.collectionId,sourceNote: doc.sourceNote,refinerySource: doc.refinerySource } });
      } else if (c.audit.action === "publication:approval:invalidate") {
        const previous = prior!.approvals.at(-1)!;
        const original = await r.one("knowledge_approvals",{ id: previous.id,reviewId: next.id,ordinal: approvals.length-1,invalidatedAt: null });
        requireState(original && same(original.value,previous));
        await r.replace("knowledge_approvals",original.id,original.revision,{ ...original,invalidatedAt: c.audit.timestamp });
      }
      if (publication) {
        for (const p of await r.list("knowledge_publications",{ "value.documentId": doc.id,"value.status": "published" }))
          await r.replace("knowledge_publications",p.id,p.revision,{ title: p.title,value: { ...p.value,status: "superseded" } });
        await r.insert("knowledge_publications",{ id: publication.id,title: doc.title,value: publication });
      }
      await r.replace("knowledge_documents",before.id,document.revision,{ value: doc });
    });
  }

  async indexPublication(input: Publication,document: KnowledgeDocument,proof: Proof) {
    const p = structuredClone(input), doc = structuredClone(document), pin = { ...proof };
    const generation = fingerprint([p.id,p.indexingStatus === "indexing" ? p.indexingAttempt : p.indexingAttempt+1]);
    if (p.indexingStatus !== "indexing") {
      const material = await this.request.read(doc.workspaceId,async r => ({
        revision: (await r.one("knowledge_revisions",{ id: p.revisionId,"value.documentId": doc.id }))?.value,
        publication: await r.one("knowledge_publications",{ id: p.id })
      }));
      const { revision,publication } = material;
      requireState(revision && publication && same(publication.value,p));
      const blocks = revision.markdown.split(/\n{2,}/u).filter(s => s.trim());
      const chunks = blocks.length > 1000 ? [] : await createChunks({ ...doc,title: publication.title },revision,p);
      const failed = !chunks.length || !!this.failIndex?.() || chunks.some(c => !KnowledgeChunkDto.safeParse(c).success);
      const staged = await this.request.commit("index-stage",{ p,doc,chunks,failed },[],pin,"updated",async (r,c) => {
        await this.sources?.fenceConfluenceOrigins(r);
        requireState(c.doc.status !== "archived" && c.doc.publishedRevisionId === c.p.revisionId && c.p.status === "published" &&
          ["pending","failed"].includes(c.p.indexingStatus) && same((await r.one("knowledge_documents",{ id: doc.id }))?.value ?? null,c.doc));
        const attempt = c.p.indexingAttempt+1, indexingStatus = c.failed ? "failed" : "indexing";
        await r.change("knowledge_publications",c.p,{ ...c.p,indexingStatus,indexingAttempt: attempt } as Publication,{ title: publication.title });
        await r.insert("knowledge_generations",{ id: generation,publicationId: p.id,revisionId: p.revisionId,attempt,
          count: c.chunks.length,digest: fingerprint(c.chunks),status: c.failed ? "failed" : "staged" });
        if (!c.failed) for (const chunk of c.chunks) await r.insert("knowledge_chunks",{ id: chunk.id,value: chunk });
      });
      if (failed || staged !== "updated") return staged;
    }
    let rejectedManifest = false;
    const activation = await this.request.commit("index-activate",{ doc,p,generation },[],pin,"updated",async (r,c) => {
      await this.sources?.fenceConfluenceOrigins(r);
      const g = await r.one("knowledge_generations",{ id: c.generation,status: "staged" });
      const current = await r.one("knowledge_publications",{ id: c.p.id,"value.status": "published","value.indexingStatus": "indexing" });
      const d = await r.one("knowledge_documents",{ id: c.doc.id });
      requireState(g && current && d && d.value.status !== "archived" && d.value.publishedRevisionId === g.revisionId &&
        g.attempt === current.value.indexingAttempt && current.value.documentId === d.id && current.value.revisionId === g.revisionId);
      const chunks = (await r.list("knowledge_chunks",{ "value.publicationId": current.id })).map(row => row.value).sort((a,b) => a.ordinal-b.ordinal);
      rejectedManifest = chunks.length !== g.count || !chunks.every((v,i) => v.ordinal === i && v.revisionId === g.revisionId && v.documentId === d.id) ||
        fingerprint(chunks) !== g.digest;
      if (rejectedManifest) {
        requireState(!await r.one("knowledge_generations",{ publicationId: current.id,status: { $in: ["active","retained"] } }));
        for (const chunk of chunks) await r.tx.collection("knowledge_chunks").deleteOne({ ...r.scope,id: chunk.id,"value.publicationId": current.id });
        await r.replace("knowledge_generations",g.id,g.revision,{ ...g,status: "failed" });
        await r.replace("knowledge_publications",current.id,current.revision,{ title: current.title,value: { ...current.value,indexingStatus: "failed" } });
        return;
      }
      await retainGeneration(r,d.id,d.value.searchableRevisionId);
      await r.replace("knowledge_generations",g.id,g.revision,{ ...g,status: "active" });
      await r.replace("knowledge_publications",current.id,current.revision,{ title: current.title,value: { ...current.value,indexingStatus: "indexed" } });
      await r.replace("knowledge_documents",d.id,d.revision,{ value: { ...d.value,searchableRevisionId: g.revisionId } });
    });
    return rejectedManifest ? "conflict" as const : activation;
  }
  archivePublication(previous: Publication,document: KnowledgeDocument,audit: AuditEvent,proof: Proof) {
    return this.request.commit("publication-archive",{ previous,document,at: audit.timestamp },[audit],proof,"updated",async (r,c) => {
      const d = c.document,p = c.previous;
      requireState(d.status !== "archived" && p.documentId === d.id && p.status !== "archived" &&
        (d.publishedRevisionId === p.revisionId || d.searchableRevisionId === p.revisionId));
      const current = await r.one("knowledge_publications",{ id: p.id });
      requireState(current && same(current.value,p));
      await retainGeneration(r,d.id,p.revisionId);
      await r.replace("knowledge_publications",p.id,current.revision,{ title: current.title,value: { ...p,status: "archived" } });
      await r.change("knowledge_documents",d,{ ...d,publishedRevisionId: d.publishedRevisionId === p.revisionId ? null : d.publishedRevisionId,
        searchableRevisionId: d.searchableRevisionId === p.revisionId ? null : d.searchableRevisionId,
        status: d.publishedRevisionId === p.revisionId && d.status === "published" ? "draft" : d.status,updatedAt: c.at } as KnowledgeDocument);
    });
  }
}
