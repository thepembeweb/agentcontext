import { describe, expect, it } from "vitest";
import type { KnowledgeDocument, PublicationReview } from "@agentcontext/domain";
import type {
  AccountRepository, AuthorisationService, AuthorisationWriteProof, MembershipRepository, OrganisationRepository,
  PublicationDirectory, PublicationTransactions, WorkspaceDirectory
} from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { KnowledgeService } from "./knowledge";
import { PlatformConflictError, type RequestActor } from "./workspaces";
import { PublicationService } from "./publication";

const start = Date.parse("2026-11-25T19:53:57.589Z");
const timestamp = new Date(start).toISOString();
const revision = 5;
const maya: RequestActor = { principalId: "user-maya", organisationId: "org", requestId: "request" } as RequestActor;

const document: KnowledgeDocument = {
  id: "document", organisationId: "org", workspaceId: "workspace", collectionId: "collection",
  title: "Derived", slug: "derived", description: "", tags: [], status: "in-review",
  currentDraftRevisionId: "revision-1", publishedRevisionId: null, searchableRevisionId: null,
  sourceNote: null, refinerySource: { sourceId: "source", sessionId: "session" },
  createdBy: "user-maya", createdAt: timestamp, updatedAt: timestamp, archivedAt: null
};

const review: PublicationReview = {
  id: "review", workspaceId: "workspace", documentId: "document", revisionId: "revision-1",
  authorId: "user-maya", submittedBy: "user-maya", submittedAt: timestamp, status: "approved",
  changeRequest: null, version: 2,
  approvals: [{ id: "approval", reviewerId: "user-sam", authorId: "user-maya", revisionId: "revision-1",
    policy: "allow-owner-self-approval", selfApproval: false, approvedAt: timestamp, invalidatedAt: null }]
};

interface Harness {
  service: PublicationService;
  commits: AuthorisationWriteProof[];
  indexed: () => number;
  advance: (milliseconds: number) => void;
}

function harness(options: {
  reviewerProvenanceValidUntil: number | null;
  publisherProvenanceValidUntil: number | null;
  advanceBeforeCommit?: number;
}): Harness {
  let time = start;
  const clock = { now: () => new Date(time) };
  const proof = (): AuthorisationWriteProof => ({ revision, evaluatedAt: time, validUntil: null });
  const commits: AuthorisationWriteProof[] = [];
  let indexedCount = 0;
  // Mirrors the store's atomic proof enforcement: a commit after the combined deadline is stale.
  const enforce = (candidate: AuthorisationWriteProof) =>
    candidate.revision === revision &&
    (candidate.validUntil === null || clock.now().getTime() < candidate.validUntil);
  const knowledge = {
    getDocument: async () => ({ ...document }),
    previewAccessibleDocumentSnapshot: async () => ({
      documents: [document], accessRevision: revision,
      validUntil: options.reviewerProvenanceValidUntil
    }),
    documentProvenanceValidity: async (actor: RequestActor) => ({
      accessible: true, accessRevision: revision,
      validUntil: actor.principalId === "user-sam"
        ? options.reviewerProvenanceValidUntil : options.publisherProvenanceValidUntil
    })
  } as unknown as KnowledgeService;
  const authorisation = {
    requireForWrite: async () => proof(),
    evaluateWithValidity: async () => ({ decision: { allowed: true, reasonCode: "ROLE_ALLOW", policyVersion: "m1-v1" },
      revision, evaluatedAt: time, validUntil: null })
  } as unknown as AuthorisationService;
  const service = new PublicationService({
    reader: { findReview: async () => ({ ...review }), listReviews: async () => [review],
      listPublications: async () => [], listAllPublications: async () => [] } as unknown as PublicationDirectory,
    transactions: {
      commitReview: async (commit: { publication: unknown; proof: AuthorisationWriteProof }) => {
        if (commit.publication && options.advanceBeforeCommit) time += options.advanceBeforeCommit;
        commits.push({ ...commit.proof });
        return enforce(commit.proof) ? "updated" : "stale_authorisation";
      },
      indexPublication: async () => { indexedCount++; return "updated"; },
      archivePublication: async () => "updated"
    } as unknown as PublicationTransactions,
    knowledge,
    authorisation,
    workspaces: { findById: async () => ({ id: "workspace", organisationId: "org", status: "active",
      publicationPolicy: "require-independent-reviewer" }) } as unknown as WorkspaceDirectory,
    organisations: { findById: async () => ({ id: "org", status: "active",
      publicationPolicy: { requireIndependentReview: false } }) } as unknown as OrganisationRepository,
    memberships: { findByWorkspaceAndUser: async () => ({ id: "membership", status: "active", role: "editor" }) } as unknown as MembershipRepository,
    accounts: { findById: async () => ({ user: { id: "user-sam", organisationId: "org", status: "active" } }) } as unknown as AccountRepository,
    clock, ids: { next: (prefix: string) => `${prefix}-1` },
    audit: { createEvent: (input: Record<string, unknown>) => ({ ...input, id: "audit-1", timestamp }) } as unknown as AuditService
  });
  return { service, commits, indexed: () => indexedCount, advance: (milliseconds) => { time += milliseconds; } };
}

describe("publication-time provenance expiry fencing", () => {
  it("combines reviewer and publisher originating grant deadlines into the publication commit proof", async () => {
    const { service, commits, indexed } = harness({
      reviewerProvenanceValidUntil: start + 60000,
      publisherProvenanceValidUntil: start + 45000
    });
    await service.publish(maya, "workspace", "review", 2);
    // The commit carrying the publication is fenced by the earliest provenance deadline.
    expect(commits).toHaveLength(1);
    expect(commits[0]?.validUntil).toBe(start + 45000);
    expect(indexed()).toBe(1);
  });

  it("fails closed when a provenance grant expires between validation and the publication commit", async () => {
    const { service, commits, indexed } = harness({
      reviewerProvenanceValidUntil: start + 1000,
      publisherProvenanceValidUntil: null,
      advanceBeforeCommit: 2000
    });
    await expect(service.publish(maya, "workspace", "review", 2)).rejects.toBeInstanceOf(PlatformConflictError);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.validUntil).toBe(start + 1000);
    expect(indexed()).toBe(0);
  });

  it("keeps the proof deadline open when no originating grant expires", async () => {
    const { service, commits } = harness({ reviewerProvenanceValidUntil: null, publisherProvenanceValidUntil: null });
    await service.publish(maya, "workspace", "review", 2);
    expect(commits[0]?.validUntil).toBeNull();
  });
});
