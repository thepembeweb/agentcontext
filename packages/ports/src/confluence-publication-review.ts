import type { AuditEvent, DocumentRevision, KnowledgeDocument, PublicationReview } from "@agentcontext/domain";
import type { AuthorisationWriteProof, PlatformWriteResult } from "./index";

export interface ConfluenceReviewAuthorization {
  id: string;
  reviewerId: string;
  issuerId: string;
  purpose: "publication-review";
  binding: string;
  entitlementId: string;
  entitlementVersion: number;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface ConfluenceReviewMaterial {
  binding: string;
  sourceId: string;
  connectorId: string;
  revision: DocumentRevision;
  validUntil: number;
}

export interface ConfluenceReviewContext {
  document: KnowledgeDocument;
  material: ConfluenceReviewMaterial | null;
  authorization: ConfluenceReviewAuthorization | null;
}

export interface ConfluenceReviewEntitlement {
  id: string;
  version: number;
  validUntil: number;
}

/** Restricted to publication review. The transaction adapter owns trusted record resolution. */
export interface ConfluencePublicationReviews {
  inspect(workspaceId: string, review: PublicationReview): Promise<ConfluenceReviewContext | null>;
  entitlement(workspaceId: string, review: PublicationReview, binding: string, reviewerId: string): Promise<ConfluenceReviewEntitlement | null>;
  confirm(workspaceId: string, review: PublicationReview, authorizationId: string, validUntil: number | null): Promise<void>;
  change(input: {
    review: PublicationReview;
    document: KnowledgeDocument;
    previous: ConfluenceReviewAuthorization | null;
    next: ConfluenceReviewAuthorization;
    proof: AuthorisationWriteProof;
    audit: AuditEvent;
  }): Promise<PlatformWriteResult>;
}
