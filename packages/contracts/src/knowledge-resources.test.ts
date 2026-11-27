import { describe, expect, it } from "vitest";
import {
  ClaimDto, ConnectorDto, EvaluationDatasetDto, EvaluationRunDto, EvidenceDto, IngestionJobDto,
  KnowledgeChunkDto, KnowledgeSourceDto, PublicationDto, QuickNoteDto, RefinementSessionDto,
  EvaluationDatasetUpdateInput, EvaluationRunInput, KnowledgeCitationResponse,
  RetrievalInput, RetrievalResponse, RetrievalResultDto, SourceSnapshotDto
} from "./knowledge-resources";

const time = "2026-01-01T00:00:00.000Z";
const common = { id: "resource", workspaceId: "workspace" };
const authored = { createdBy: "user", createdAt: time, updatedAt: time };
const source = {
  ...common, ...authored, name: "Checkout page", syncStatus: "not-synced",
  lastSyncedAt: null, lastSuccessfulSyncAt: null, currentSnapshotIds: [], type: "confluence", connectorId: "connector",
  configuration: { pageId: "page", pageUrl: null, space: null, includeChildren: false }
};
const citation = {
  workspaceId: "workspace", collectionId: "collection", documentId: "document", revisionId: "revision",
  chunkId: "chunk", headingPath: ["Overview"], excerpt: "Example", provenance: []
};
const metrics = { precisionAtK: 1, recallAtK: 0.5, hitRateAtK: 1, reciprocalRank: 1, ndcgAtK: 0.8 };

describe("remaining knowledge resource DTOs", () => {
  it("requires immutable dataset update versions and explicit run version pins", () => {
    const dataset = { name: "Dataset", description: "", cases: [{
      query: "query", relevanceLabels: [], expectedCitationRevisionIds: [],
      expectedEvidenceAvailability: "unavailable", principalId: "user"
    }] };
    expect(EvaluationDatasetUpdateInput.safeParse({ ...dataset, expectedVersion: 1 }).success).toBe(true);
    expect(EvaluationDatasetUpdateInput.safeParse({ ...dataset, expectedVersion: 0 }).success).toBe(false);
    expect(EvaluationRunInput.safeParse({ datasetId: "dataset", datasetVersion: 2, strategy: "lexical", topK: 10 }).success).toBe(true);
    expect(EvaluationRunInput.safeParse({ datasetId: "dataset", strategy: "lexical", topK: 10 }).success).toBe(false);
  });

  it("accepts scoped, synthetic records for the foundation models", () => {
    const records = [
      [QuickNoteDto, { ...common, ...authored, title: "Investigate retries", content: "Unverified", tags: [], status: "active", version: 1 }],
      [KnowledgeSourceDto, source],
      [ConnectorDto, { ...common, ...authored, provider: "confluence", name: "Simulated",
        ownership: { type: "workspace", organisationId: "org", workspaceId: "workspace" }, resources: [],
        configuration: { accountLabel: "Demo" }, status: "active" }],
      [SourceSnapshotDto, { ...common, sourceId: "source", externalResourceId: "page", sourceLocator: "synthetic:page",
        externalRevision: "1", title: "Checkout", content: "Example", contentHash: "a".repeat(64),
        capturedAt: time, sourceUpdatedAt: null, metadata: {} }],
      [IngestionJobDto, { ...common, sourceId: "source", snapshotIds: [], status: "queued", currentStage: "queued",
        attempt: 1, progress: 0, error: null, createdAt: time, startedAt: null, completedAt: null }],
      [ClaimDto, { ...common, refinementSessionId: "session", statement: "An unverified claim", classification: "source",
        verificationStatus: "unverified", evidenceIds: ["evidence"], createdAt: time }],
      [EvidenceDto, { ...common, type: "source", sourceSnapshotId: "snapshot", sourceLocator: "synthetic:page",
        sourceRevision: "1", sourceExcerpt: "Example", interviewAnswerId: null, capturedAt: time, verificationStatus: "unverified" }],
      [RefinementSessionDto, { ...common, ...authored, title: "Checkout", objective: "Architecture",
        sourceSnapshotIds: ["snapshot"], status: "awaiting-answer", currentStage: "interview",
        questions: [{ id: "question", text: "Why?", rationale: "Missing rationale" }], answers: [],
        claimIds: ["claim"], evidenceIds: ["evidence"], unresolvedGapIds: ["gap"], draftRevisionId: null }],
      [PublicationDto, { ...common, documentId: "document", revisionId: "revision", approvedBy: "user",
        publishedBy: "user", publishedAt: time, status: "published", indexingStatus: "indexed", indexingAttempt: 1 }],
      [KnowledgeChunkDto, { ...common, collectionId: "collection", documentId: "document", revisionId: "revision",
        publicationId: "publication", content: "Example", headingPath: ["Overview"], ordinal: 0,
        contentHash: "a".repeat(64), metadata: {}, provenance: [], embeddingReference: null, indexVersion: "1" }],
      [RetrievalResultDto, { chunkId: "chunk", documentId: "document", revisionId: "revision", title: "Checkout",
        excerpt: "Example", lexicalScore: 0.5, vectorScore: null, fusionScore: null, rerankScore: null, rank: 1, citation }],
      [EvaluationDatasetDto, { ...common, name: "Checkout", description: "", version: 1,
        cases: [{ id: "case", query: "Why?", relevanceLabels: [{ documentId: "document", chunkId: null, relevance: 2 }],
          expectedCitationRevisionIds: ["revision"], expectedEvidenceAvailability: "available", principalId: "user" }],
        createdBy: "user", createdAt: time }],
      [EvaluationRunDto, { ...common, datasetId: "dataset", datasetVersion: 1,
        retrievalConfiguration: { strategy: "hybrid", topK: 5 }, status: "completed",
        results: [{ caseId: "case", metrics, failureCategory: null }], aggregateMetrics: metrics,
        createdAt: time, completedAt: time }]
    ] as const;
    for (const [schema, record] of records) expect(schema.safeParse(record).success).toBe(true);
  });

  it("requires source selection and evidence fields to match their discriminants", () => {
    expect(KnowledgeSourceDto.safeParse({ ...source, type: "collection", connectorId: "connector",
      configuration: { collectionId: "collection" } }).success).toBe(false);
    expect(KnowledgeSourceDto.safeParse({ ...source, type: "collection", connectorId: null,
      configuration: { collectionId: "collection" } }).success).toBe(true);
    expect(KnowledgeSourceDto.safeParse({ ...source, type: "quick-notes", connectorId: null,
      configuration: { noteIds: ["note"] } }).success).toBe(true);
    expect(KnowledgeSourceDto.safeParse({ ...source, type: "jira", configuration: {
      project: "CHECKOUT", issue: null, jql: null, issueType: null
    } }).success).toBe(true);
    expect(KnowledgeSourceDto.safeParse({ ...source, type: "git", configuration: {
      repository: "checkout", branch: "main", directory: "", filePaths: [], extensions: [".md"]
    } }).success).toBe(true);
    expect(KnowledgeSourceDto.safeParse({ ...source, configuration: {
      ...source.configuration, pageId: null
    } }).success).toBe(false);
    expect(KnowledgeSourceDto.safeParse({ ...source, configuration: {
      ...source.configuration, pageUrl: "https://user:password@example.test/page"
    } }).success).toBe(false);
    expect(KnowledgeSourceDto.safeParse({ ...source, configuration: { ...source.configuration, token: "secret" } }).success).toBe(false);
    const evidence = { ...common, type: "interview", sourceSnapshotId: null, sourceLocator: null,
      sourceRevision: null, sourceExcerpt: null, interviewAnswerId: "answer", capturedAt: time, verificationStatus: "unverified" };
    expect(EvidenceDto.safeParse(evidence).success).toBe(true);
    expect(EvidenceDto.safeParse({ ...evidence, sourceSnapshotId: "snapshot" }).success).toBe(false);
    expect(EvidenceDto.safeParse({ ...evidence, type: "inferred", interviewAnswerId: null }).success).toBe(true);
    expect(ClaimDto.safeParse({ ...common, refinementSessionId: "session", statement: "Claim",
      classification: "source", verificationStatus: "confirmed", evidenceIds: [], createdAt: time }).success).toBe(false);
  });

  it("rejects connector secret fields, including credential references", () => {
    const connector = { ...common, ...authored, provider: "github", name: "Simulated",
      ownership: { type: "workspace", organisationId: "org", workspaceId: "workspace" }, resources: [],
      configuration: { accountLabel: "Demo" }, status: "active" };
    expect(ConnectorDto.safeParse(connector).success).toBe(true);
    expect(ConnectorDto.safeParse({ ...connector, credentialReference: "secret-reference" }).success).toBe(false);
    expect(ConnectorDto.safeParse({ ...connector, configuration: { accountLabel: "Demo", token: "secret" } }).success).toBe(false);
  });

  it("rejects mismatched citations and invalid metric, version and job values", () => {
    const result = { chunkId: "chunk", documentId: "document", revisionId: "revision", title: "Checkout",
      excerpt: "Example", lexicalScore: null, vectorScore: null, fusionScore: null, rerankScore: null, rank: 1, citation };
    expect(RetrievalResultDto.safeParse({ ...result, citation: { ...citation, revisionId: "other" } }).success).toBe(false);
    const run = { ...common, datasetId: "dataset", datasetVersion: 1, retrievalConfiguration: { strategy: "hybrid", topK: 5 },
      status: "completed", results: [], aggregateMetrics: metrics, createdAt: time, completedAt: time };
    expect(EvaluationRunDto.safeParse({ ...run, aggregateMetrics: { ...metrics, recallAtK: 1.1 } }).success).toBe(false);
    expect(EvaluationRunDto.safeParse({ ...run, datasetVersion: 0 }).success).toBe(false);
    expect(IngestionJobDto.safeParse({ ...common, sourceId: "source", snapshotIds: [], status: "queued", currentStage: "queued",
      attempt: 1, progress: 101, error: null, createdAt: time, startedAt: null, completedAt: null }).success).toBe(false);
  });

  it("validates retrieval filters, sufficiency diagnostics, and exact citation responses", () => {
    expect(RetrievalInput.safeParse({
      query: "checkout", strategy: "hybrid", topK: 5, collectionIds: ["collection"],
      tags: ["checkout", "payments"], rerank: true
    }).success).toBe(true);
    expect(RetrievalInput.safeParse({
      query: "checkout", strategy: "hybrid", topK: 5, collectionIds: ["collection"], rerank: "true"
    }).success).toBe(false);
    expect(RetrievalInput.safeParse({
      query: "checkout", strategy: "hybrid", topK: 5, unknownFilter: "private"
    }).success).toBe(false);
    expect(RetrievalResponse.safeParse({
      data: [], evidenceAvailability: { status: "unavailable", supportingChunkCount: 0 },
      diagnostics: {
        authorizedDocumentCount: 0, eligibleChunkCount: 0, matchedChunkCount: 0, returnedResultCount: 0,
        filtersApplied: false, rerankingApplied: false
      }
    }).success).toBe(true);
    expect(KnowledgeCitationResponse.safeParse({ data: citation }).success).toBe(true);
    expect(KnowledgeCitationResponse.safeParse({ data: { ...citation, revisionId: undefined } }).success).toBe(false);
  });
});
