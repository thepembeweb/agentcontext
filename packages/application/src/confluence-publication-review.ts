import type { KnowledgeDocument, PublicationReview } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, ConfluencePublicationReviews,
  ConfluenceReviewAuthorization, ConfluenceReviewContext, IdGenerator } from "@agentcontext/ports";
import { AuthorisationDeniedError } from "./authorisation";
import type { AuditAction, AuditService } from "./audit";
import type { KnowledgeService } from "./knowledge";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type Proof = AuthorisationWriteProof;
type Combine = (...proofs: Proof[]) => Proof;
type PublicationAccess = (actor: RequestActor, document: KnowledgeDocument) => Promise<Proof>;

export class ProtectedPublicationReviewService {
  constructor(readonly store: ConfluencePublicationReviews, private readonly authorisation: AuthorisationService,
    private readonly knowledge: KnowledgeService, private readonly clock: Clock, private readonly ids: IdGenerator,
    private readonly audit: AuditService, private readonly publicationAccess: PublicationAccess, private readonly combine: Combine) {}

  async issuer(actor: RequestActor, document: KnowledgeDocument) {
    try {
      const manage = await this.authorisation.evaluateWithValidity({ ...actor, workspaceId: document.workspaceId, action: "permission:manage" });
      if (!manage.decision.allowed) return null;
      const publish = await this.publicationAccess(actor, document);
      const provenance = await this.knowledge.citationReadProof(actor, document.workspaceId, document.id);
      return this.combine(publish, manage, provenance);
    } catch (error) {
      if (error instanceof PlatformNotFoundError || error instanceof PlatformConflictError || error instanceof AuthorisationDeniedError) return null;
      throw error;
    }
  }

  private async reviewer(actor: RequestActor, document: KnowledgeDocument, material: NonNullable<ConfluenceReviewContext["material"]>) {
    const workspaceId = document.workspaceId;
    const [source, connector] = await Promise.all([
      this.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "knowledge:read",
        resource: { type: "knowledge-source", id: material.sourceId, workspaceId } }),
      this.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "connector:read", independentConnectorUse: true,
        resource: { type: "connector", id: material.connectorId, workspaceId } })
    ]);
    if (!source.decision.allowed || !connector.decision.allowed) return null;
    try {
      return this.combine(await this.publicationAccess(actor, document), source, connector, { ...source, validUntil: material.validUntil });
    } catch (error) {
      if (error instanceof PlatformConflictError) return null;
      throw error;
    }
  }

  async eligible(actor: RequestActor, review: PublicationReview, context: ConfluenceReviewContext) {
    const { authorization, document, material } = context;
    const now = this.clock.now().getTime();
    if (!authorization || !material || actor.organisationId !== document.organisationId || authorization.binding !== material.binding ||
      authorization.reviewerId !== actor.principalId || review.authorId === actor.principalId || authorization.revokedAt ||
      !["awaiting-review", "approved"].includes(review.status) ||
      !(Date.parse(authorization.issuedAt) <= now && now < Date.parse(authorization.expiresAt))) return null;
    const proof = await this.reviewer(actor, document, material);
    if (!proof) return null;
    const evidence = await this.store.entitlement(review.workspaceId, review, material.binding, actor.principalId);
    if (evidence?.id !== authorization.entitlementId || evidence.version !== authorization.entitlementVersion) return null;
    const validUntil = Math.min(evidence.validUntil, Date.parse(authorization.expiresAt), proof.validUntil ?? Infinity);
    return this.clock.now().getTime() < validUntil ? { authorization, proof: { ...proof, validUntil } } : null;
  }

  async authorize(actor: RequestActor, review: PublicationReview, context: ConfluenceReviewContext, proof: Proof,
    input: { reviewerId: string; expiresAt: string }) {
    const { document, material, authorization } = context;
    const now = this.clock.now().getTime();
    if (review.status !== "awaiting-review" || !material || input.reviewerId === review.authorId ||
      (authorization && !authorization.revokedAt && now < Date.parse(authorization.expiresAt))) {
      throw new PlatformConflictError("Review cannot be assigned");
    }
    const reviewer = { ...actor, principalId: input.reviewerId };
    const reviewerProof = await this.reviewer(reviewer, document, material);
    const evidence = await this.store.entitlement(review.workspaceId, review, material.binding, input.reviewerId);
    if (!reviewerProof || !evidence) throw new PlatformConflictError("Reviewer eligibility or content entitlement is unavailable");
    const expiresAt = Math.min(Date.parse(input.expiresAt), evidence.validUntil, material.validUntil);
    if (!(now < expiresAt)) throw new PlatformInvalidInputError("Review authorization requires a future expiry");
    const next: ConfluenceReviewAuthorization = { id: this.ids.next("review-authorization"), reviewerId: input.reviewerId,
      issuerId: actor.principalId, purpose: "publication-review", binding: material.binding, entitlementId: evidence.id,
      entitlementVersion: evidence.version, issuedAt: new Date(now).toISOString(), expiresAt: new Date(expiresAt).toISOString(), revokedAt: null };
    return this.change(actor, review, context, next, this.combine(proof, reviewerProof, { ...proof, validUntil: expiresAt }),
      "publication:review-authorize");
  }

  async revoke(actor: RequestActor, review: PublicationReview, context: ConfluenceReviewContext, proof: Proof) {
    const grant = context.authorization;
    if (!grant || grant.revokedAt || (review.status !== "awaiting-review" && review.status !== "approved")) {
      throw new PlatformConflictError("Review authorization is unavailable");
    }
    return this.change(actor, review, context, { ...grant, revokedAt: this.clock.now().toISOString() }, proof, "publication:review-revoke");
  }

  private async change(actor: RequestActor, review: PublicationReview, context: ConfluenceReviewContext,
    next: ConfluenceReviewAuthorization, proof: Proof, action: Extract<AuditAction, "publication:review-authorize" | "publication:review-revoke">) {
    const audit = this.audit.createEvent({ organisationId: actor.organisationId, workspaceId: review.workspaceId, actorId: actor.principalId,
      action, resourceType: "publication-review", resourceId: review.id, outcome: "success", requestId: actor.requestId,
      metadata: { revisionId: review.revisionId, authorId: review.authorId, reviewerId: next.reviewerId, correlationId: next.id } });
    if (await this.store.change({ review, document: context.document, previous: context.authorization, next, proof, audit }) !== "updated") {
      throw new PlatformConflictError("Review or access changed; reload");
    }
    return { ...review, version: review.version + 1 };
  }

  status(context: ConfluenceReviewContext, eligible: boolean) {
    const grant = context.authorization;
    if (grant?.revokedAt) return "revoked" as const;
    if (grant && Date.parse(grant.expiresAt) <= this.clock.now().getTime()) return "expired" as const;
    if (!context.material) return "blocked" as const;
    if (!grant) return "pending" as const;
    return eligible ? "active" as const : "blocked" as const;
  }

  confirm(review: PublicationReview, access: { authorization: ConfluenceReviewAuthorization; proof: Proof }) {
    return this.store.confirm(review.workspaceId, review, access.authorization.id, access.proof.validUntil);
  }
}
