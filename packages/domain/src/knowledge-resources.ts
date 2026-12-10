import type { DocumentProvenance, KnowledgeDocument } from "./knowledge";
import type { PublicationPolicy } from "./identity";
import { sha256 } from "./model-gateway";

export const QuickNoteStatuses = ["active", "archived"] as const;
export const KnowledgeSourceTypes = ["collection", "quick-notes", "confluence", "jira", "git"] as const;
export const ConnectorProviders = ["confluence", "jira", "github"] as const;
export const ConnectorStatuses = ["active", "disabled"] as const;
export const SourceSyncStatuses = ["not-synced", "syncing", "succeeded", "failed"] as const;
export const IngestionJobStatuses = ["queued", "running", "completed", "failed", "cancelled"] as const;
export const IngestionStages = [
  "queued", "fetching", "normalising", "extracting", "analysing", "ready-for-refinement",
  "completed", "failed", "cancelled"
] as const;
export const VerificationStatuses = ["unverified", "supported", "disputed", "verified", "rejected"] as const;
export const RefinementSessionStatuses = ["active", "awaiting-answer", "in-review", "completed", "cancelled"] as const;
export const PublicationStatuses = ["published", "superseded", "archived"] as const;
export const IndexingStatuses = ["pending", "indexing", "indexed", "failed"] as const;
export const RetrievalStrategies = ["lexical", "vector", "hybrid"] as const;
export const EvaluationRunStatuses = ["queued", "running", "completed", "failed", "cancelled"] as const;

export interface QuickNote {
  id: string;
  workspaceId: string;
  title: string;
  content: string;
  tags: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  status: (typeof QuickNoteStatuses)[number];
  version: number;
}

export type SourceSelection =
  | { type: "collection"; connectorId: null; configuration: { collectionId: string } }
  | { type: "quick-notes"; connectorId: null; configuration: { noteIds: string[] } }
  | { type: "confluence"; connectorId: string; configuration: { pageUrl: string | null; space: string | null; pageId: string | null; includeChildren: boolean } }
  | { type: "jira"; connectorId: string; configuration: { project: string; issue: string | null; jql: string | null; issueType: string | null } }
  | { type: "git"; connectorId: string; configuration: { repository: string; branch: string; directory: string; filePaths: string[]; extensions: string[] } };

export function managedSourceResource(selection: SourceSelection): { kind: ConnectorResource["kind"]; providerResourceId: string } | null {
  if (selection.type === "git") return { kind: "repository", providerResourceId: selection.configuration.repository };
  if (selection.type === "jira" && !selection.configuration.issue && !selection.configuration.jql) {
    return { kind: "project", providerResourceId: selection.configuration.project };
  }
  if (selection.type === "confluence" && !selection.configuration.pageUrl) {
    if (selection.configuration.pageId && !selection.configuration.space) {
      return selection.configuration.includeChildren
        ? { kind: "page-tree", providerResourceId: `tree:${selection.configuration.pageId}` }
        : { kind: "page", providerResourceId: selection.configuration.pageId };
    }
    if (selection.configuration.space && !selection.configuration.pageId) {
      return { kind: "space", providerResourceId: selection.configuration.space };
    }
  }
  return null;
}

export function sourceProviderResource(input: SourceSelection, personal: boolean) {
  if (personal && input.type === "confluence" && input.configuration.pageUrl &&
      !input.configuration.pageId && !input.configuration.space) {
    return input.configuration.includeChildren ? { kind: "page-tree", providerResourceId: "tree:" + input.configuration.pageUrl } as const :
      { kind: "page", providerResourceId: input.configuration.pageUrl } as const;
  }
  if (personal && input.type === "jira" && !input.configuration.jql &&
      input.configuration.project === "DEMO" && input.configuration.issue === "DEMO-1") {
    return { kind: "project", providerResourceId: "DEMO" } as const;
  }
  return managedSourceResource(input);
}

export type KnowledgeSource = SourceSelection & {
  id: string;
  workspaceId: string;
  name: string;
  syncStatus: (typeof SourceSyncStatuses)[number];
  lastSyncedAt: string | null;
  lastSuccessfulSyncAt: string | null;
  /** Snapshot ids of every resource present at the last successful synchronisation. */
  currentSnapshotIds: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

// Connector credentials and references remain server-side; only the public view is a DTO.
interface ConnectorFields {
  id: string;
  provider: (typeof ConnectorProviders)[number];
  name: string;
  configuration: { accountLabel: string };
  credentialReference: string | null;
  status: (typeof ConnectorStatuses)[number];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type Connector = ConnectorFields & (
  | { ownership: { type: "workspace"; organisationId: string; workspaceId: string }; workspaceId: string }
  | { ownership: { type: "organisation"; organisationId: string }; workspaceId: null }
);
export interface ConnectorInstallation {
  id: string;
  connectorId: string;
  providerInstallationId: string;
}
export interface ConnectorResource {
  id: string;
  connectorId: string;
  installationId: string;
  providerResourceId: string;
  name: string;
  kind: "repository" | "project" | "space" | "page" | "page-tree";
  capabilities: ("read")[];
}
export interface ConnectorWorkspaceShare {
  id: string;
  organisationId: string;
  connectorId: string;
  workspaceId: string;
  resourceIds: string[];
  capabilities: ("read")[];
  status: "active" | "revoked";
  revision: number;
}
export type PublicConnector = Omit<ConnectorFields, "credentialReference" | "status"> & {
  workspaceId: string;
  ownership: Connector["ownership"];
  resources: ConnectorResource[];
  status: Connector["status"] | "policy-blocked";
};

export interface SourceSnapshot {
  id: string;
  workspaceId: string;
  sourceId: string;
  externalResourceId: string;
  sourceLocator: string;
  externalRevision: string | null;
  title: string;
  content: string;
  contentHash: string;
  capturedAt: string;
  sourceUpdatedAt: string | null;
  metadata: Record<string, string>;
}

export type SourceSnapshotItem = Omit<SourceSnapshot, "id" | "workspaceId" | "sourceId" | "capturedAt">;
export type RepositoryAcquisition = { acquisitionId: string; items: SourceSnapshotItem[]; failures: string[] };
export type ConfluenceAcquisition = RepositoryAcquisition & { priorSnapshotIds: string[]; remaining: number };

export async function githubSourceSnapshotId(sourceId: string, acquisitionId: string, externalResourceId: string) {
  return "snapshot-"+await sha256(JSON.stringify(["github-source-snapshot-v1",sourceId,acquisitionId,externalResourceId]));
}

export async function confluenceSourceSnapshotId(sourceId: string, acquisitionId: string, externalResourceId: string) {
  return "snapshot-" + await sha256(JSON.stringify(["confluence-source-snapshot-v1",sourceId,acquisitionId,externalResourceId]));
}

export function sourceSnapshotItem({ id: _id, workspaceId: _workspace, sourceId: _source, capturedAt: _time, ...item }: SourceSnapshot): SourceSnapshotItem {
  return item;
}

export function reusableSourceSnapshot(history: readonly SourceSnapshot[], item: SourceSnapshotItem) {
  const last = history.filter(snapshot => snapshot.externalResourceId === item.externalResourceId).at(-1);
  return last && last.contentHash === item.contentHash && last.content === item.content && last.title === item.title &&
    last.sourceLocator === item.sourceLocator && last.externalRevision === item.externalRevision &&
    last.sourceUpdatedAt === item.sourceUpdatedAt && JSON.stringify(last.metadata) === JSON.stringify(item.metadata) ? last : undefined;
}

export function sourceSyncOutcome(previous: KnowledgeSource, snapshotIds: string[], additions: number, failures: readonly string[], now: string) {
  const failed = failures.length > 0;
  const queued = additions > 0 || (previous.syncStatus === "failed" && snapshotIds.length > 0);
  const job: Omit<IngestionJob, "id"> | null = failed || queued ? {
    workspaceId: previous.workspaceId, sourceId: previous.id, snapshotIds, status: failed ? "failed" : "queued",
    currentStage: failed ? "failed" : "queued", attempt: 1, progress: 0,
    error: failed ? { code: snapshotIds.length ? "PARTIAL_IMPORT" : "IMPORT_FAILED", message: failures.join("; ").slice(0, 1000) } : null,
    createdAt: now, startedAt: failed ? now : null, completedAt: failed ? now : null
  } : null;
  const updated: KnowledgeSource = { ...previous, syncStatus: failed ? "failed" : "succeeded", lastSyncedAt: now,
    lastSuccessfulSyncAt: failed ? previous.lastSuccessfulSyncAt : now,
    currentSnapshotIds: failed ? [...previous.currentSnapshotIds] : snapshotIds, updatedAt: now };
  const outcome = failed ? (snapshotIds.length ? "partial" as const : "failed" as const)
    : additions ? "created" as const : queued ? "recovered" as const : "unchanged" as const;
  return { updated, job, outcome };
}

export function confluenceSourceSyncOutcome(previous: KnowledgeSource, snapshotIds: string[],
  acquisition: Pick<ConfluenceAcquisition, "remaining" | "failures">, now: string) {
  if (acquisition.remaining > 0) return {
    updated: { ...previous, syncStatus: "syncing" as const, lastSyncedAt: now, updatedAt: now },
    job: null, outcome: "partial" as const
  };
  const prior = new Set(previous.currentSnapshotIds);
  const changed = prior.size !== snapshotIds.length || snapshotIds.some(id => !prior.has(id));
  return sourceSyncOutcome(previous,snapshotIds,changed ? 1 : 0,acquisition.failures,now);
}

export const interruptedIngestionError = Object.freeze({
  code: "EXECUTION_INTERRUPTED", message: "Execution stopped; check access and retry."
});

export interface IngestionJob {
  id: string;
  workspaceId: string;
  sourceId: string;
  snapshotIds: string[];
  status: (typeof IngestionJobStatuses)[number];
  currentStage: (typeof IngestionStages)[number];
  attempt: number;
  progress: number;
  error: { code: string; message: string } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface IngestionOutput {
  jobId: string;
  workspaceId: string;
  sources: { snapshotId: string; title: string; content: string; sourceLocator: string; sourceRevision: string | null;
    metadata: Record<string, string> }[];
  claims: { statement: string; snapshotId: string; excerpt: string }[];
  entities: { name: string; snapshotIds: string[] }[];
  contradictions: { description: string; snapshotIds: string[] }[];
  gaps: string[];
  questions: string[];
}

export interface Claim {
  id: string;
  workspaceId: string;
  refinementSessionId: string;
  statement: string;
  classification: "source" | "interview" | "inferred";
  verificationStatus: (typeof VerificationStatuses)[number];
  evidenceIds: string[];
  createdAt: string;
}

export type Evidence = {
  id: string;
  workspaceId: string;
  capturedAt: string;
  verificationStatus: (typeof VerificationStatuses)[number];
} & (
  | { type: "source"; sourceSnapshotId: string; sourceLocator: string; sourceRevision: string | null; sourceExcerpt: string; interviewAnswerId: null }
  | { type: "interview"; sourceSnapshotId: null; sourceLocator: null; sourceRevision: null; sourceExcerpt: null; interviewAnswerId: string }
  | { type: "inferred"; sourceSnapshotId: null; sourceLocator: null; sourceRevision: null; sourceExcerpt: null; interviewAnswerId: null }
);

export interface RefinementQuestion {
  id: string;
  text: string;
  rationale: string;
}
export interface RefinementAnswer {
  id: string;
  questionId: string;
  text: string;
  answeredBy: string;
  answeredAt: string;
}
export interface RefinementSession {
  id: string;
  workspaceId: string;
  title: string;
  objective: string;
  sourceSnapshotIds: string[];
  status: (typeof RefinementSessionStatuses)[number];
  currentStage: string;
  questions: RefinementQuestion[];
  answers: RefinementAnswer[];
  claimIds: string[];
  evidenceIds: string[];
  unresolvedGapIds: string[];
  draftRevisionId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type RefineryAssessment = {
  id: string;
  targetId: string;
  rationale: string;
  evidenceIds: string[];
  reviewedBy: string;
  reviewedAt: string;
} & (
  | { target: "claim"; status: (typeof VerificationStatuses)[number] }
  | { target: "gap" | "contradiction"; status: "open" | "resolved" }
);

export interface RefineryRecord {
  session: RefinementSession;
  ingestionJobId: string;
  source: IngestionOutput;
  claims: Claim[];
  evidence: Evidence[];
  gaps: string[];
  gapIds: string[];
  contradictions: IngestionOutput["contradictions"];
  contradictionIds: string[];
  questionEvidence: { target: "gap" | "contradiction"; targetId: string; evidenceId: string }[];
  assessments: RefineryAssessment[];
  promptMode: "scripted" | "manual" | null;
  draftMarkdown: string | null;
  version: number;
}

export interface Publication {
  id: string;
  workspaceId: string;
  documentId: string;
  revisionId: string;
  approvedBy: string;
  publishedBy: string;
  publishedAt: string;
  status: (typeof PublicationStatuses)[number];
  indexingStatus: (typeof IndexingStatuses)[number];
  indexingAttempt: number;
}

export interface PublicationApproval {
  reviewAuthorizationId?: string | undefined;
  id: string;
  reviewerId: string;
  authorId: string;
  revisionId: string;
  policy: PublicationPolicy;
  selfApproval: boolean;
  approvedAt: string;
  invalidatedAt: string | null;
}

export interface PublicationReview {
  id: string;
  workspaceId: string;
  documentId: string;
  revisionId: string;
  authorId: string;
  submittedBy: string;
  submittedAt: string;
  status: "awaiting-review" | "changes-requested" | "approved" | "published" | "superseded" | "archived";
  changeRequest: { requestedBy: string; requestedAt: string; message: string } | null;
  approvals: PublicationApproval[];
  version: number;
}

export interface KnowledgeChunk {
  id: string;
  workspaceId: string;
  collectionId: string;
  documentId: string;
  revisionId: string;
  publicationId: string;
  content: string;
  headingPath: string[];
  ordinal: number;
  contentHash: string;
  metadata: Record<string, string>;
  provenance: DocumentProvenance[];
  embeddingReference: string | null;
  indexVersion: string;
}

export interface KnowledgeCitation {
  workspaceId: string;
  collectionId: string;
  documentId: string;
  revisionId: string;
  chunkId: string;
  headingPath: string[];
  excerpt: string;
  provenance: DocumentProvenance[];
}
export interface RetrievalResult {
  chunkId: string;
  documentId: string;
  revisionId: string;
  title: string;
  excerpt: string;
  lexicalScore: number | null;
  vectorScore: number | null;
  fusionScore: number | null;
  rerankScore: number | null;
  rank: number;
  citation: KnowledgeCitation;
}
/** Reports whether any authorised supporting chunk was retrieved; it is not a semantic sufficiency judgement. */
export interface RetrievalEvidenceAvailability {
  status: "available" | "unavailable";
  supportingChunkCount: number;
}
export interface ProductionTiming {
  lexicalMs: number; embeddingMs: number; vectorMs: number; fusionMs: number; rerankMs: number; revalidationMs: number;
}
export interface ProductionRanking {
  timing?: ProductionTiming | undefined;
  profile: string; embedding: string; chunking: string; fusion: string | null; reranker: string | null;
  corpusDigest: string; elapsedMs: number; reservedMicroUsd: number; estimatedMicroUsd: number | null; requests: number;
}
export interface RetrievalDiagnostics {
  production?: ProductionRanking | undefined;
  authorizedDocumentCount: number;
  eligibleChunkCount: number;
  matchedChunkCount: number;
  returnedResultCount: number;
  filtersApplied: boolean;
  rerankingApplied: boolean;
}
export interface RetrievalSearchResponse {
  data: RetrievalResult[];
  evidenceAvailability: RetrievalEvidenceAvailability;
  diagnostics: RetrievalDiagnostics;
}

export interface EvaluationCase {
  id: string;
  query: string;
  relevanceLabels: { documentId: string; chunkId: string | null; relevance: number }[];
  expectedCitationRevisionIds: string[];
  expectedEvidenceAvailability: "available" | "unavailable";
  principalId: string;
}
export interface EvaluationDataset {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  version: number;
  cases: EvaluationCase[];
  createdBy: string;
  createdAt: string;
}
export interface RetrievalMetrics {
  precisionAtK: number | null;
  recallAtK: number | null;
  hitRateAtK: number | null;
  reciprocalRank: number | null;
  ndcgAtK: number | null;
}
export interface EvaluationRun {
  id: string;
  workspaceId: string;
  datasetId: string;
  datasetVersion: number;
  retrievalConfiguration: { strategy: (typeof RetrievalStrategies)[number]; topK: number;
    production?: ProductionRanking | undefined; corpus?: { documentId: string; revisionId: string; publicationId: string; generationId: string }[] | undefined };
  status: (typeof EvaluationRunStatuses)[number];
  results: { caseId: string; metrics: RetrievalMetrics; failureCategory: string | null;
    retrieved?: Pick<RetrievalResult,"documentId"|"revisionId"|"chunkId"|"rank">[] | undefined;
    production?: ProductionRanking | undefined }[];
  aggregateMetrics: RetrievalMetrics | null;
  createdAt: string;
  completedAt: string | null;
}

/** Deterministic source freshness for a document derived from a synchronised knowledge source. */
export interface KnowledgeFreshnessSource {
  sourceId: string;
  lastSuccessfulSyncAt: string | null;
  latestSnapshotId: string | null;
  latestSnapshotCapturedAt: string | null;
  /** Source snapshots the published revision was refined from. */
  publishedSnapshotIds: string[];
  /** Stable resource identifiers whose latest synchronised content differs from the published snapshot. */
  changedResourceIds: string[];
  /** Stable resource identifiers present at the last successful sync but absent from the published snapshots. */
  addedResourceIds: string[];
  /** Stable resource identifiers in the published snapshots but absent from the last successful sync. */
  removedResourceIds: string[];
  /** Any resource was changed, added or removed relative to the published snapshots. */
  hasNewerSourceMaterial: boolean;
}

export interface KnowledgeDocumentFreshness {
  retrievalGenerations?: { active: string | null; pending: number; failed: number; servingProfile?: { embedding: string; chunking: string } | null | undefined } | undefined;
  documentId: string;
  title: string;
  status: KnowledgeDocument["status"];
  publishedRevisionId: string | null;
  searchableRevisionId: string | null;
  publishedAt: string | null;
  indexingStatus: (typeof IndexingStatuses)[number] | null;
  hasUnpublishedDraft: boolean;
  reviewIntervalDays: number | null;
  reviewDueAt: string | null;
  reviewOverdue: boolean;
  source: KnowledgeFreshnessSource | null;
}
