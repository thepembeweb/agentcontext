import type { KnowledgeDocument, Permission, Publication, PublicationApproval, PublicationReview } from "@agentcontext/domain";
import type {
  AccountRepository, AuthorisationService, AuthorisationWriteProof, Clock, ConfluencePublicationReviews,
  ConfluenceReviewAuthorization, IdGenerator, MembershipRepository,
  OrganisationRepository, PublicationDirectory, PublicationTransactions, ResourceScope, WorkspaceDirectory
} from "@agentcontext/ports";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import type { AuditAction, AuditService } from "./audit";
import type { KnowledgeService } from "./knowledge";
import { ProtectedPublicationReviewService } from "./confluence-publication-review";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

export class PublicationService {
  private readonly protectedReviews: ProtectedPublicationReviewService | undefined;

  constructor(private readonly deps: {
    reader: PublicationDirectory; transactions: PublicationTransactions; knowledge: KnowledgeService;
    authorisation: AuthorisationService; workspaces: WorkspaceDirectory; organisations: OrganisationRepository;
    memberships: MembershipRepository; accounts: AccountRepository; clock: Clock; ids: IdGenerator; audit: AuditService;
    protectedReviews?: ConfluencePublicationReviews;
  }) {
    if (deps.protectedReviews) this.protectedReviews = new ProtectedPublicationReviewService(deps.protectedReviews,
      deps.authorisation, deps.knowledge, deps.clock, deps.ids, deps.audit,
      (actor, document) => this.reviewerAccess(actor, document), (...proofs) => this.combine(...proofs));
  }

  async list(actor: RequestActor, workspaceId: string) {
    const protectedReviews = this.protectedReviews;
    const ordinaryDocuments = async () => {
      try {
        return new Set((await this.deps.knowledge.listDocuments(actor, workspaceId)).map(document => document.id));
      } catch (error) {
        if (!protectedReviews || !(error instanceof PlatformNotFoundError)) throw error;
        // A protected connector may withhold inventory from the reviewer. Fall back to scoped
        // ordinary checks per proposal while resolving their separate review authorization.
        return null;
      }
    };
    const first = await ordinaryDocuments();
    const reviews = await this.deps.reader.listReviews(workspaceId);
    const second = await ordinaryDocuments();
    const result = [];
    for (const review of reviews) {
      const ordinary = first && second ? first.has(review.documentId) && second.has(review.documentId) :
        await this.ordinaryReviewVisibility(actor, review);
      const context = await protectedReviews?.store.inspect(workspaceId, review);
      if (!context || !protectedReviews) {
        if (ordinary) result.push(review);
        continue;
      }
      const assigned = context.authorization?.reviewerId === actor.principalId;
      const eligible = context.authorization && (assigned || ordinary)
        ? await protectedReviews.eligible({ ...actor, principalId: context.authorization.reviewerId }, review, context) : null;
      const canManage = ordinary && !!await protectedReviews.issuer(actor, context.document);
      if (!(assigned && eligible) && !canManage && !(ordinary && review.authorId === actor.principalId)) continue;
      if (assigned && eligible) await protectedReviews.confirm(review, eligible);
      result.push({ ...review, protectedReview: {
        reviewerId: context.authorization?.reviewerId ?? null, expiresAt: context.authorization?.expiresAt ?? null,
        status: protectedReviews.status(context, !!eligible), canManage,
        canReview: assigned && !!eligible
      } });
    }
    return result;
  }

  private async ordinaryReviewVisibility(actor: RequestActor, review: PublicationReview) {
    try {
      await this.deps.knowledge.getDocument(actor, review.workspaceId, review.documentId);
      return true;
    } catch (error) {
      if (error instanceof PlatformNotFoundError || error instanceof AuthorisationDeniedError) return false;
      throw error;
    }
  }

  async projection(actor: RequestActor, workspaceId: string, reviewId: string) {
    const review = await this.deps.reader.findReview(workspaceId, reviewId);
    const protectedReviews = this.protectedReviews;
    if (!review || !protectedReviews) throw new PlatformNotFoundError("Review not found");
    const context = await protectedReviews.store.inspect(workspaceId, review);
    const access = context && await protectedReviews.eligible(actor, review, context);
    if (!context?.material || !access) throw new PlatformNotFoundError("Review not found");
    await protectedReviews.confirm(review, access);
    return { review, markdown: context.material.revision.markdown,
      expiresAt: new Date(access.proof.validUntil ?? Date.parse(access.authorization.expiresAt)).toISOString() };
  }

  async authorizeReviewer(actor: RequestActor, workspaceId: string, reviewId: string,
    input: { expectedVersion: number; reviewerId: string; expiresAt: string }): Promise<PublicationReview> {
    const { service, review, context, proof } = await this.manageProtectedReview(actor, workspaceId, reviewId, input.expectedVersion);
    return service.authorize(actor, review, context, proof, input);
  }

  async revokeReviewer(actor: RequestActor, workspaceId: string, reviewId: string, version: number): Promise<PublicationReview> {
    const { service, review, context, proof } = await this.manageProtectedReview(actor, workspaceId, reviewId, version);
    return service.revoke(actor, review, context, proof);
  }

  async history(actor: RequestActor, workspaceId: string, documentId: string): Promise<readonly Publication[]> {
    await this.deps.knowledge.getDocument(actor, workspaceId, documentId);
    const publications = await this.deps.reader.listPublications(workspaceId, documentId);
    await this.deps.knowledge.getDocument(actor, workspaceId, documentId);
    return publications;
  }

  async submit(actor: RequestActor, workspaceId: string, documentId: string, expectedRevisionId: string): Promise<PublicationReview> {
    const document = await this.deps.knowledge.getDocument(actor, workspaceId, documentId);
    const proof = await this.access(actor, document, "knowledge:update");
    const revisions = await this.deps.knowledge.revisions(actor, workspaceId, documentId);
    const revision = revisions.find((item) => item.id === expectedRevisionId);
    if (!revision || document.currentDraftRevisionId !== revision.id || document.status === "archived") {
      throw new PlatformConflictError("Draft changed or is unavailable");
    }
    const now = this.deps.clock.now().toISOString();
    const review: PublicationReview = { id: this.deps.ids.next("review"), workspaceId, documentId, revisionId: revision.id,
      authorId: revision.createdBy, submittedBy: actor.principalId, submittedAt: now, status: "awaiting-review",
      changeRequest: null, approvals: [], version: 1 };
    const result = await this.deps.transactions.commitReview({ previousDocument: document,
      updatedDocument: { ...document, status: "in-review", updatedAt: now }, previousReview: null, updatedReview: review,
      publication: null, audit: this.event(actor, review, "publication:submit"), proof }, this.deps.clock);
    if (result !== "created") throw new PlatformConflictError("Draft or access changed; reload");
    return review;
  }

  async requestChanges(actor: RequestActor, workspaceId: string, reviewId: string,
    input: { expectedVersion: number; message: string }): Promise<PublicationReview> {
    if (!input.message.trim() || input.message.length > 1000) throw new PlatformInvalidInputError("A change request is required");
    const { review, document, proof, authorization } = await this.decisionAccess(actor, workspaceId, reviewId, input.expectedVersion);
    if (review.status !== "awaiting-review") throw new PlatformConflictError("Review is not awaiting a decision");
    const now = this.deps.clock.now().toISOString();
    const updated: PublicationReview = { ...review, version: review.version + 1, status: "changes-requested",
      changeRequest: { requestedBy: actor.principalId, requestedAt: now, message: input.message.trim() } };
    await this.commit(actor, document, review, updated, { ...document, status: "draft", updatedAt: now },
      "publication:changes-requested", proof, undefined, null, authorization?.id);
    if (authorization) await this.protectedReviews!.confirm(updated, { authorization, proof });
    return updated;
  }

  async approve(actor: RequestActor, workspaceId: string, reviewId: string, expectedVersion: number): Promise<PublicationReview> {
    const { review, document, proof, authorization } = await this.decisionAccess(actor, workspaceId, reviewId, expectedVersion);
    if (review.status !== "awaiting-review" || review.approvals.length >= 1000) throw new PlatformConflictError("Review is not awaiting a decision");
    const policy = await this.effectivePolicy(document);
    const selfApproval = review.authorId === actor.principalId;
    if (selfApproval) {
      const membership = await this.deps.memberships.findByWorkspaceAndUser(workspaceId, actor.principalId);
      if (policy !== "allow-owner-self-approval" || membership?.status !== "active" || membership.role !== "owner") {
        throw new PlatformConflictError("An independent reviewer is required");
      }
    }
    const now = this.deps.clock.now().toISOString();
    const approval: PublicationApproval = { id: this.deps.ids.next("approval"), reviewerId: actor.principalId,
      authorId: review.authorId, revisionId: review.revisionId, policy, selfApproval, approvedAt: now, invalidatedAt: null,
      ...(authorization && { reviewAuthorizationId: authorization.id }) };
    const updated: PublicationReview = { ...review, status: "approved", approvals: [...review.approvals, approval], version: review.version + 1 };
    await this.commit(actor, document, review, updated, { ...document, updatedAt: now }, "publication:approve", proof,
      approval, null, authorization?.id);
    if (authorization) await this.protectedReviews!.confirm(updated, { authorization, proof });
    return updated;
  }

  async publish(actor: RequestActor, workspaceId: string, reviewId: string, expectedVersion: number): Promise<PublicationReview> {
    const { review, document } = await this.load(actor, workspaceId, reviewId, expectedVersion);
    const publisherProof = await this.access(actor, document, "knowledge:publish");
    const approval = review.approvals.at(-1);
    if (review.status !== "approved" || !approval || approval.invalidatedAt !== null) throw new PlatformConflictError("Revision is not approved");
    const policy = await this.effectivePolicy(document);
    let reviewerEligible = true;
    let proof = publisherProof;
    if (approval.selfApproval) {
      const membership = await this.deps.memberships.findByWorkspaceAndUser(workspaceId, approval.reviewerId);
      if (policy !== "allow-owner-self-approval" || membership?.status !== "active" || membership.role !== "owner") {
        reviewerEligible = false;
      }
    }
    const protectedContext = await this.protectedReviews?.store.inspect(workspaceId, review);
    if (protectedContext) {
      const access = await this.protectedReviews!.eligible({ ...actor, principalId: approval.reviewerId }, review, protectedContext);
      reviewerEligible = !!access && approval.reviewAuthorizationId === access.authorization.id;
      if (reviewerEligible && access) proof = this.combine(publisherProof, access.proof);
    } else if (reviewerEligible) {
      const reviewer = { ...actor, principalId: approval.reviewerId };
      const [account, membership] = await Promise.all([
        this.deps.accounts.findById(approval.reviewerId),
        this.deps.memberships.findByWorkspaceAndUser(workspaceId, approval.reviewerId)
      ]);
      if (!account || account.user.status !== "active" || account.user.organisationId !== document.organisationId ||
          membership?.status !== "active") {
        reviewerEligible = false;
      } else {
        try {
          const reviewProof = await this.reviewerAccess(reviewer, document);
          // Publication-time reviewer revalidation covers the full originating provenance chain by
          // reusing the retrieval authorisation path: workspace, collection, document and source-note
          // permissions plus Refinery session, ingestion job, original source selection and snapshots,
          // connector resource scope, current workspace shares and organisation connector policy.
          const provenance = await this.deps.knowledge.previewAccessibleDocumentSnapshot(reviewer, workspaceId);
          if (provenance.accessRevision !== reviewProof.revision) throw new AuthorisationStateChangedError();
          if (!provenance.documents.some((item) => item.id === document.id)) {
            reviewerEligible = false;
          } else {
            // The reviewer's originating grant deadline joins the combined proof, so provenance
            // expiry between this validation and the transaction is enforced at commit.
            const reviewerValidity = await this.deps.knowledge.documentProvenanceValidity(reviewer, workspaceId, document);
            if (reviewerValidity.accessRevision !== reviewProof.revision) throw new AuthorisationStateChangedError();
            if (!reviewerValidity.accessible) {
              reviewerEligible = false;
            } else {
              proof = this.combine(publisherProof, reviewProof, this.provenanceProof(reviewerValidity, reviewProof.evaluatedAt));
            }
          }
        } catch (error) {
          if (!(error instanceof PlatformConflictError)) throw error;
          reviewerEligible = false;
        }
      }
    }
    if (!reviewerEligible) {
      const now = this.deps.clock.now().toISOString();
      const invalidated = { ...approval, invalidatedAt: now };
      const updatedReview: PublicationReview = { ...review, status: "awaiting-review",
        approvals: review.approvals.map((item) => item.id === approval.id ? invalidated : item),
        version: review.version + 1 };
      const freshPublisherProof = await this.access(actor, document, "knowledge:publish");
      await this.commit(actor, document, review, updatedReview, { ...document, updatedAt: now },
        "publication:approval:invalidate", freshPublisherProof, invalidated);
      throw new PlatformConflictError("Reviewer eligibility changed; revision returned to awaiting review");
    }
    // The publisher's originating provenance deadline is combined too, so an expiring grant behind
    // the document's source chain is enforced atomically when the publication commits.
    const publisherValidity = await this.deps.knowledge.documentProvenanceValidity(actor, workspaceId, document);
    if (publisherValidity.accessRevision !== publisherProof.revision) throw new AuthorisationStateChangedError();
    if (!publisherValidity.accessible) throw new PlatformConflictError("Access to the originating source changed; reload");
    proof = this.combine(proof, this.provenanceProof(publisherValidity, publisherProof.evaluatedAt));
    const now = this.deps.clock.now().toISOString();
    const publication: Publication = { id: this.deps.ids.next("publication"), workspaceId, documentId: document.id,
      revisionId: review.revisionId, approvedBy: approval.reviewerId, publishedBy: actor.principalId, publishedAt: now,
      status: "published", indexingStatus: "pending", indexingAttempt: 0 };
    const updated: PublicationReview = { ...review, status: "published", version: review.version + 1 };
    const publishedDocument = { ...document, status: "published" as const,
      publishedRevisionId: review.revisionId, updatedAt: now };
    await this.commit(actor, document, review, updated, publishedDocument,
      "publication:publish", proof, approval, publication, approval.reviewAuthorizationId);
    const indexingProof = await this.indexingAccess(actor,publishedDocument);
    const indexed = await this.deps.transactions.indexPublication(publication, publishedDocument, indexingProof, this.deps.clock);
    if (indexed !== "updated") throw new PlatformConflictError("Publication indexing was interrupted; retry indexing");
    return updated;
  }

  async retryIndexing(actor: RequestActor, workspaceId: string, documentId: string, publicationId: string): Promise<Publication> {
    const document = await this.deps.knowledge.getDocument(actor, workspaceId, documentId);
    const proof = await this.indexingAccess(actor, document);
    const publication = (await this.deps.reader.listPublications(workspaceId, documentId))
      .find((item) => item.id === publicationId);
    if (!publication) throw new PlatformNotFoundError("Publication not found");
    if (this.deps.transactions.resumableIndexing && publication.status === "published" && publication.indexingStatus === "indexed" &&
      document.searchableRevisionId === publication.revisionId && !this.deps.transactions.productionIndexing) return publication;
    const interrupted = this.deps.transactions.resumableIndexing && (["pending","indexing"].includes(publication.indexingStatus) ||
      (this.deps.transactions.productionIndexing && publication.indexingStatus === "indexed"));
    if ((!interrupted && publication.indexingStatus !== "failed") || publication.status !== "published") {
      throw new PlatformConflictError("Publication is not eligible for indexing retry");
    }
    const result = await this.deps.transactions.indexPublication(publication, document, proof, this.deps.clock);
    if (result !== "updated") throw new PlatformConflictError("Publication or access changed; retry");
    const updated = (await this.deps.reader.listPublications(workspaceId, documentId))
      .find((item) => item.id === publicationId);
    if (!updated) throw new PlatformNotFoundError("Publication not found");
    return updated;
  }

  async archive(actor: RequestActor, workspaceId: string, documentId: string, publicationId: string): Promise<void> {
    const document = await this.deps.knowledge.getDocument(actor, workspaceId, documentId);
    const proof = await this.access(actor, document, "knowledge:publish");
    const publication = (await this.deps.reader.listPublications(workspaceId, documentId)).find((item) => item.id === publicationId);
    if (!publication) throw new PlatformNotFoundError("Publication not found");
    const event = this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      action: "publication:archive", resourceType: "publication", resourceId: publication.id,
      outcome: "success", requestId: actor.requestId, metadata: { revisionId: publication.revisionId } });
    const result = await this.deps.transactions.archivePublication(publication, document, event, proof, this.deps.clock);
    if (result !== "updated") throw new PlatformConflictError("Publication or access changed");
  }

  private async manageProtectedReview(actor: RequestActor, workspaceId: string, reviewId: string, version: number) {
    const { review, document } = await this.load(actor, workspaceId, reviewId, version);
    const service = this.protectedReviews;
    const context = await service?.store.inspect(workspaceId, review);
    const proof = context && await service?.issuer(actor, document);
    if (!context || !proof || !service) throw new PlatformNotFoundError("Review not found");
    return { review, context, proof, service };
  }

  private async decisionAccess(actor: RequestActor, workspaceId: string, reviewId: string, version: number): Promise<{
    review: PublicationReview; document: KnowledgeDocument; proof: AuthorisationWriteProof; authorization: ConfluenceReviewAuthorization | null;
  }> {
    const review = await this.deps.reader.findReview(workspaceId, reviewId);
    if (!review) throw new PlatformNotFoundError("Review not found");
    const context = await this.protectedReviews?.store.inspect(workspaceId, review);
    if (!context) {
      const { review, document } = await this.load(actor, workspaceId, reviewId, version);
      return { review, document, proof: await this.access(actor, document, "knowledge:publish"), authorization: null };
    }
    if (review.authorId === actor.principalId) {
      const document = await this.deps.knowledge.getDocument(actor, workspaceId, review.documentId);
      await this.access(actor, document, "knowledge:publish");
      throw new PlatformConflictError("An independent reviewer is required");
    }
    const access = await this.protectedReviews!.eligible(actor, review, context);
    if (!access) throw new PlatformNotFoundError("Review not found");
    if (review.version !== version) throw new PlatformConflictError("Review or draft changed; reload");
    return { review, document: context.document, ...access };
  }

  private async load(actor: RequestActor, workspaceId: string, reviewId: string, version: number) {
    const review = await this.deps.reader.findReview(workspaceId, reviewId);
    if (!review) throw new PlatformNotFoundError("Review not found");
    const document = await this.deps.knowledge.getDocument(actor, workspaceId, review.documentId);
    if (review.version !== version || document.currentDraftRevisionId !== review.revisionId) {
      throw new PlatformConflictError("Review or draft changed; reload");
    }
    return { review, document };
  }

  private scope(document: KnowledgeDocument): ResourceScope {
    return { resource: { id: document.id, workspaceId: document.workspaceId, type: "knowledge-document" },
      parentResource: { id: document.collectionId, workspaceId: document.workspaceId, type: "knowledge-collection" },
      ...(document.sourceNote ? { sourceResource: { id: document.sourceNote.id, workspaceId: document.workspaceId, type: "quick-note" as const } } :
        document.refinerySource ? { sourceResource: { id: document.refinerySource.sourceId, workspaceId: document.workspaceId, type: "knowledge-source" as const } } : {}) };
  }

  async indexingAccess(actor: RequestActor, document: KnowledgeDocument) {
    const proof = await this.access(actor, document, "knowledge:publish");
    const provenance = await this.deps.knowledge.documentProvenanceValidity(actor, document.workspaceId, document);
    if (!provenance.accessible) throw new PlatformNotFoundError("Publication unavailable");
    return this.combine(proof, this.provenanceProof(provenance, proof.evaluatedAt));
  }
  private async access(actor: RequestActor, document: KnowledgeDocument, action: Permission): Promise<AuthorisationWriteProof> {
    return this.combine(
      await this.deps.authorisation.requireForWrite({ ...actor, workspaceId: document.workspaceId, action: "knowledge:read", ...this.scope(document) }),
      await this.deps.authorisation.requireForWrite({ ...actor, workspaceId: document.workspaceId, action, ...this.scope(document) })
    );
  }

  private async reviewerAccess(actor: RequestActor, document: KnowledgeDocument): Promise<AuthorisationWriteProof> {
    const proofs = await Promise.all((["knowledge:read", "knowledge:publish"] as const).map((action) =>
      this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId: document.workspaceId, action, ...this.scope(document) })));
    if (proofs.some((result) => !result.decision.allowed)) throw new PlatformConflictError("Reviewer's access has changed");
    return this.combine(...proofs);
  }

  private combine(...proofs: AuthorisationWriteProof[]): AuthorisationWriteProof {
    const first = proofs[0];
    if (!first || proofs.some((proof) => proof.revision !== first.revision)) throw new AuthorisationStateChangedError();
    const deadlines = proofs.map((proof) => proof.validUntil).filter((value): value is number => value !== null);
    return { revision: first.revision, evaluatedAt: Math.max(...proofs.map((proof) => proof.evaluatedAt)),
      validUntil: deadlines.length ? Math.min(...deadlines) : null };
  }

  private provenanceProof(validity: { accessRevision: number; validUntil: number | null },
    evaluatedAt: number): AuthorisationWriteProof {
    return { revision: validity.accessRevision, evaluatedAt, validUntil: validity.validUntil };
  }

  private async effectivePolicy(document: KnowledgeDocument) {
    const [workspace, organisation] = await Promise.all([
      this.deps.workspaces.findById(document.workspaceId), this.deps.organisations.findById(document.organisationId)
    ]);
    if (!workspace || !organisation || workspace.organisationId !== organisation.id) throw new PlatformNotFoundError("Workspace not found");
    return organisation.publicationPolicy.requireIndependentReview ? "require-independent-reviewer" as const : workspace.publicationPolicy;
  }

  private async commit(actor: RequestActor, document: KnowledgeDocument, previous: PublicationReview, updated: PublicationReview,
    nextDocument: KnowledgeDocument, action: AuditAction, proof: AuthorisationWriteProof,
    approval?: PublicationApproval, publication: Publication | null = null, reviewAuthorizationId?: string) {
    const audit = this.event(actor, updated, action, approval);
    if (action === "publication:approval:invalidate" && approval?.invalidatedAt) audit.timestamp = approval.invalidatedAt;
    const result = await this.deps.transactions.commitReview({ previousDocument: document, updatedDocument: nextDocument,
      previousReview: previous, updatedReview: updated, publication, audit, proof,
      ...(reviewAuthorizationId && { reviewAuthorizationId }) }, this.deps.clock);
    if (result !== "updated") throw new PlatformConflictError("Review, draft or access changed; reload");
  }

  private event(actor: RequestActor, review: PublicationReview, action: AuditAction, approval?: PublicationApproval) {
    return this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId: review.workspaceId, actorId: actor.principalId,
      action, resourceType: "publication-review", resourceId: review.id, outcome: "success", requestId: actor.requestId,
      metadata: approval ? { reviewerId: approval.reviewerId, authorId: approval.authorId, revisionId: approval.revisionId,
        reviewPolicy: approval.policy, selfApproval: approval.selfApproval } : { revisionId: review.revisionId } });
  }
}
