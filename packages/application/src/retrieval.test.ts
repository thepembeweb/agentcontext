import { describe, expect, it } from "vitest";
import type { KnowledgeChunk, KnowledgeDocument, Publication } from "@agentcontext/domain";
import type { KnowledgeService } from "./knowledge";
import type { RefineryService } from "./refinery";
import { AuthorisationStateChangedError } from "./authorisation";
import { cosineSimilarity, embedText, RetrievalService } from "./retrieval";
import type { RequestActor } from "./workspaces";

describe("deterministic simulated embeddings", () => {
  it("is deterministic and self-similar for non-empty text", () => {
    const first = embedText("Checkout retries emit duplicate events.");
    const second = embedText("Checkout retries emit duplicate events.");
    expect([...first]).toEqual([...second]);
    expect(cosineSimilarity(first, second)).toBeCloseTo(1, 10);
  });

  it("scores overlapping vocabulary above unrelated text", () => {
    const corpus = embedText("Checkout retries emit duplicate events to the order queue.");
    const related = cosineSimilarity(embedText("duplicate checkout events"), corpus);
    const unrelated = cosineSimilarity(embedText("quarterly finance headcount forecast"), corpus);
    expect(related).toBeGreaterThan(unrelated);
    expect(related).toBeGreaterThan(0);
    expect(related).toBeLessThanOrEqual(1);
  });

  it("yields zero similarity for text without usable terms", () => {
    const empty = embedText("!!! ?");
    expect(cosineSimilarity(empty, embedText("checkout events"))).toBe(0);
  });
});

describe("retrieval diagnostics consistency under mid-flight eligibility changes", () => {
  const timestamp = "2026-11-25T19:53:57.589Z";
  const actor = { principalId: "user", organisationId: "org", requestId: "request" } as RequestActor;
  const document: KnowledgeDocument = {
    id: "doc", organisationId: "org", workspaceId: "ws", collectionId: "col", title: "Checkout",
    slug: "checkout", description: "", tags: [], status: "published", currentDraftRevisionId: "rev-1",
    publishedRevisionId: "rev-1", searchableRevisionId: "rev-1", sourceNote: null, refinerySource: null,
    createdBy: "user", createdAt: timestamp, updatedAt: timestamp, archivedAt: null
  };
  const chunk: KnowledgeChunk = {
    id: "chunk-1", workspaceId: "ws", collectionId: "col", documentId: "doc", revisionId: "rev-1",
    publicationId: "pub-1", content: "Checkout retries emit duplicate events.", headingPath: [], ordinal: 0,
    contentHash: "a".repeat(64), metadata: { title: "Checkout" }, provenance: [], embeddingReference: null, indexVersion: "1"
  };
  const publication: Publication = {
    id: "pub-1", workspaceId: "ws", documentId: "doc", revisionId: "rev-1", approvedBy: "reviewer",
    publishedBy: "user", publishedAt: timestamp, status: "published", indexingStatus: "indexed", indexingAttempt: 1
  };

  // Simulates grant expiry mid-search: later authorisation snapshots shrink while the access revision
  // never changes, exactly like a time-based grant deadline passing between ranking and revalidation.
  function service(snapshotsPerCall: readonly (readonly KnowledgeDocument[])[]): RetrievalService {
    let call = 0;
    const snapshot = async () => {
      const documents = snapshotsPerCall[Math.min(call++, snapshotsPerCall.length - 1)]!;
      return { documents, accessRevision: 7 };
    };
    const knowledge = {
      retrievalSnapshot: snapshot,
      previewAccessibleDocumentSnapshot: snapshot,
      currentAccessRevision: async () => 7
    } as unknown as KnowledgeService;
    const refinery = {
      filterDocumentProvenance: async (_actor: RequestActor, _workspaceId: string,
        documents: readonly KnowledgeDocument[]) => ({ documents, accessRevision: 7, validUntil: null })
    } as unknown as RefineryService;
    return new RetrievalService({
      chunks: { listChunks: async () => [chunk] },
      publications: {
        listPublications: async () => [publication],
        findReview: async () => null,
        listReviews: async () => [],
        listAllPublications: async () => [publication]
      },
      knowledge, refinery
    });
  }

  const input = { query: "duplicate events", strategy: "lexical" as const, topK: 10 };

  it("reports diagnostics from a stable authorised candidate set", async () => {
    const response = await service([[document]]).searchWithDiagnostics(actor, "ws", input);
    expect(response.data).toHaveLength(1);
    expect(response.evidenceAvailability).toEqual({ status: "available", supportingChunkCount: 1 });
    expect(response.diagnostics).toMatchObject({
      authorizedDocumentCount: 1, eligibleChunkCount: 1, matchedChunkCount: 1, returnedResultCount: 1
    });
  });

  it("reruns retrieval so counts, results and citations reflect access lost without a revision change", async () => {
    const response = await service([[document], []]).searchWithDiagnostics(actor, "ws", input);
    expect(response.data).toEqual([]);
    expect(response.evidenceAvailability).toEqual({ status: "unavailable", supportingChunkCount: 0 });
    expect(response.diagnostics).toMatchObject({
      authorizedDocumentCount: 0, eligibleChunkCount: 0, matchedChunkCount: 0, returnedResultCount: 0
    });
  });

  it("fails closed when candidate eligibility never stabilises", async () => {
    const flapping = Array.from({ length: 12 }, (_, index) => index % 2 === 0 ? [document] : []);
    await expect(service(flapping).searchWithDiagnostics(actor, "ws", input))
      .rejects.toBeInstanceOf(AuthorisationStateChangedError);
  });
});
