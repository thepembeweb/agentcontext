import { TimestampDto } from "./timestamp";
import { z } from "zod";
import {
  ConnectorProviders, ConnectorStatuses, EvaluationRunStatuses, IndexingStatuses, IngestionJobStatuses, IngestionStages,
  KnowledgeEvidenceTypes, PublicationStatuses, QuickNoteStatuses, RefinementSessionStatuses,
  RetrievalStrategies, SourceSyncStatuses, VerificationStatuses
} from "@agentcontext/domain";
import type {
  Claim, EvaluationCase, EvaluationDataset, EvaluationRun, Evidence, IngestionJob, KnowledgeChunk,
  ConnectorResource, ConnectorWorkspaceShare, IngestionOutput, KnowledgeCitation, KnowledgeSource, PublicConnector, Publication, PublicationReview, QuickNote, RefinementSession, RefineryRecord,
  RetrievalDiagnostics, RetrievalEvidenceAvailability, RetrievalMetrics, RetrievalResult, RetrievalSearchResponse, SourceSelection, SourceSnapshot
} from "@agentcontext/domain";
import type { KnowledgeDocumentFreshness } from "@agentcontext/domain";
import { DocumentRevisionDto } from "./knowledge";
import { PublicationPolicyDto } from "./identity";

const id = z.string().min(1).max(128);
const timestamp = TimestampDto;
const title = z.string().trim().min(1).max(200);
const shortText = z.string().max(1000);
const content = z.string().max(500000);
const ids = z.array(id).max(1000);
const tags = z.array(z.string().trim().min(1).max(50)).max(50);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const metadata = z.record(z.string().min(1).max(128), z.string().max(1000));
const provenance = DocumentRevisionDto.shape.provenance;
const headingPath = z.array(z.string().max(200)).max(50);
const metric = z.number().finite().min(0).max(1).nullable();

export const PublicationReviewDto = z.object({
  id, workspaceId: id, documentId: id, revisionId: id, authorId: id, submittedBy: id, submittedAt: timestamp,
  status: z.enum(["awaiting-review", "changes-requested", "approved", "published", "superseded", "archived"]),
  changeRequest: z.object({ requestedBy: id, requestedAt: timestamp, message: z.string().trim().min(1).max(1000) }).strict().nullable(),
  approvals: z.array(z.object({ id, reviewerId: id, authorId: id, revisionId: id, policy: PublicationPolicyDto,
    selfApproval: z.boolean(), approvedAt: timestamp, invalidatedAt: timestamp.nullable(), reviewAuthorizationId: id.optional() }).strict()).max(1000),
  version: z.number().int().positive().safe()
}).strict() satisfies z.ZodType<PublicationReview>;
export const SubmitPublicationReviewInput = z.object({ expectedRevisionId: id }).strict();
export const PublicationReviewVersionInput = z.object({ expectedVersion: z.number().int().positive().safe() }).strict();
export const PublicationChangeRequestInput = PublicationReviewVersionInput.extend({ message: z.string().trim().min(1).max(1000) }).strict();
export const PublicationReviewResponse = z.object({ data: PublicationReviewDto }).strict();
const protectedReviewSummary = z.object({
  reviewerId: id.nullable(), expiresAt: timestamp.nullable(), status: z.enum(["pending", "active", "expired", "revoked", "blocked"]),
  canManage: z.boolean(), canReview: z.boolean()
}).strict();
export const PublicationReviewListItemDto = PublicationReviewDto.extend({ protectedReview: protectedReviewSummary.optional() });
export const PublicationReviewsResponse = z.object({ data: z.array(PublicationReviewListItemDto) }).strict();
export const AuthorizePublicationReviewerInput = PublicationReviewVersionInput.extend({ reviewerId: id, expiresAt: timestamp }).strict();
export const ProtectedPublicationProjectionResponse = z.object({ data: z.object({
  review: PublicationReviewDto, expiresAt: timestamp, markdown: content
}).strict() }).strict();

export const QuickNoteDto = z.object({
  id, workspaceId: id, title, content, tags, createdBy: id, createdAt: timestamp, updatedAt: timestamp,
  status: z.enum(QuickNoteStatuses), version: z.number().int().positive()
}).strict() satisfies z.ZodType<QuickNote>;

export const QuickNoteInput = z.object({
  title: QuickNoteDto.shape.title, content: QuickNoteDto.shape.content, tags: QuickNoteDto.shape.tags
}).strict();
export const UpdateQuickNoteInput = QuickNoteInput.extend({ expectedVersion: z.number().int().positive() }).strict();
export const ArchiveQuickNoteInput = z.object({ expectedVersion: z.number().int().positive() }).strict();
export const PromoteQuickNoteInput = z.object({
  collectionId: id, slug: z.string().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  expectedVersion: z.number().int().positive()
}).strict();
export const QuickNoteResponse = z.object({ data: QuickNoteDto }).strict();
export const QuickNotesResponse = z.object({ data: z.array(QuickNoteDto) }).strict();

const sourceCommon = {
  id, workspaceId: id, name: title, syncStatus: z.enum(SourceSyncStatuses),
  lastSyncedAt: timestamp.nullable(), lastSuccessfulSyncAt: timestamp.nullable(),
  currentSnapshotIds: ids,
  createdBy: id, createdAt: timestamp, updatedAt: timestamp
};
const sourceVariants = [
  z.object({ ...sourceCommon, type: z.literal("collection"), connectorId: z.null(),
    configuration: z.object({ collectionId: id }).strict() }).strict(),
  z.object({ ...sourceCommon, type: z.literal("quick-notes"), connectorId: z.null(),
    configuration: z.object({ noteIds: ids }).strict() }).strict(),
  z.object({ ...sourceCommon, type: z.literal("confluence"), connectorId: id,
    configuration: z.object({ pageUrl: z.string().url().max(2000).nullable(), space: id.nullable(),
      pageId: id.nullable(), includeChildren: z.boolean() }).strict() }).strict(),
  z.object({ ...sourceCommon, type: z.literal("jira"), connectorId: id,
    configuration: z.object({ project: id, issue: id.nullable(), jql: shortText.nullable(), issueType: id.nullable() }).strict() }).strict(),
  z.object({ ...sourceCommon, type: z.literal("git"), connectorId: id,
    configuration: z.object({ repository: id, branch: id, directory: shortText,
      filePaths: z.array(shortText).max(1000), extensions: z.array(z.string().max(50)).max(100) }).strict() }).strict()
] as const;
function validateSourceSelection(source: SourceSelection, ctx: z.RefinementCtx) {
  if (source.type !== "confluence") return;
  const { pageUrl, space, pageId } = source.configuration;
  if (!pageUrl && !space && !pageId) {
    ctx.addIssue({ code: "custom", path: ["configuration"], message: "Select a page or space" });
  }
  if (pageUrl) {
    try {
      const url = new URL(pageUrl);
      if (url.protocol !== "https:" || url.username || url.password) {
        ctx.addIssue({ code: "custom", path: ["configuration", "pageUrl"], message: "Use an HTTPS URL without credentials" });
      }
    } catch {
      // The URL schema reports malformed input.
    }
  }
}
export const KnowledgeSourceDto = z.discriminatedUnion("type", sourceVariants).superRefine(validateSourceSelection) satisfies z.ZodType<KnowledgeSource>;

const sourceServerFields = { id: true, workspaceId: true, syncStatus: true, lastSyncedAt: true,
  lastSuccessfulSyncAt: true, currentSnapshotIds: true, createdBy: true, createdAt: true, updatedAt: true } as const;
export const KnowledgeSourceInput = z.discriminatedUnion("type", [
  sourceVariants[0].omit(sourceServerFields), sourceVariants[1].omit(sourceServerFields),
  sourceVariants[2].omit(sourceServerFields), sourceVariants[3].omit(sourceServerFields),
  sourceVariants[4].omit(sourceServerFields)
]).superRefine(validateSourceSelection);
export const KnowledgeSourceResponse = z.object({ data: KnowledgeSourceDto }).strict();
export const KnowledgeSourcesResponse = z.object({ data: z.array(KnowledgeSourceDto) }).strict();

export const ConnectorResourceDto = z.object({
  id, connectorId: id, installationId: id, providerResourceId: id, name: title,
  kind: z.enum(["repository", "project", "space", "page", "page-tree"]), capabilities: z.array(z.literal("read")).min(1).max(1)
}).strict() satisfies z.ZodType<ConnectorResource>;
export const ConnectorWorkspaceShareDto = z.object({
  id, organisationId: id, connectorId: id, workspaceId: id, resourceIds: z.array(id).min(1).max(100),
  capabilities: z.array(z.literal("read")).min(1).max(1), status: z.enum(["active", "revoked"]), revision: z.number().int().positive().safe()
}).strict() satisfies z.ZodType<ConnectorWorkspaceShare>;
export const connectorOwnership = z.discriminatedUnion("type", [
  z.object({ type: z.literal("workspace"), organisationId: id, workspaceId: id }).strict(),
  z.object({ type: z.literal("organisation"), organisationId: id }).strict()
]);
export const ConnectorDto = z.object({
  id, workspaceId: id, provider: z.enum(ConnectorProviders), name: title,
  configuration: z.object({ accountLabel: z.string().max(200) }).strict(), status: z.enum([...ConnectorStatuses, "policy-blocked"]),
  ownership: connectorOwnership, resources: z.array(ConnectorResourceDto),
  createdBy: id, createdAt: timestamp, updatedAt: timestamp
}).strict() satisfies z.ZodType<PublicConnector>;
export const ConnectorCreateInput = ConnectorDto.pick({ provider: true, name: true, configuration: true }).strict();
export const ConnectorUpdateInput = ConnectorDto.pick({ name: true, configuration: true }).strict();
export const OrganisationConnectorDto = ConnectorDto.omit({ workspaceId: true, ownership: true, status: true }).extend({
  ownership: z.object({ type: z.literal("organisation"), organisationId: id }).strict(),
  status: z.enum(ConnectorStatuses),
  installation: z.object({ id, connectorId: id, providerInstallationId: id }).strict(), shares: z.array(ConnectorWorkspaceShareDto)
}).strict();
export const OrganisationConnectorResponse = z.object({ data: OrganisationConnectorDto }).strict();
export const OrganisationConnectorsResponse = z.object({ data: z.array(OrganisationConnectorDto) }).strict();
export const ConnectorShareInput = z.object({
  workspaceId: id, resourceIds: z.array(id).min(1).max(100), status: z.enum(["active", "revoked"]),
  expectedRevision: z.number().int().positive().safe().nullable()
}).strict();
export const ConnectorShareResponse = z.object({ data: ConnectorWorkspaceShareDto }).strict();
export const ConnectorResponse = z.object({ data: ConnectorDto }).strict();
export const ConnectorsResponse = z.object({ data: z.array(ConnectorDto) }).strict();
export const ConnectorTestResponse = z.object({ data: z.object({
  simulated: z.literal(true), status: z.enum(["succeeded", "unavailable"]), message: z.string()
}).strict() }).strict();

export const SourceSnapshotDto = z.object({
  id, workspaceId: id, sourceId: id, externalResourceId: id, sourceLocator: z.string().min(1).max(2000),
  externalRevision: z.string().min(1).max(200).nullable(), title, content, contentHash: hash,
  capturedAt: timestamp, sourceUpdatedAt: timestamp.nullable(), metadata
}).strict() satisfies z.ZodType<SourceSnapshot>;

export const SourcePreviewItem = SourceSnapshotDto.omit({ id: true, workspaceId: true, sourceId: true, capturedAt: true }).strict();
export const SourcePreviewResponse = z.object({ data: z.object({
  simulated: z.literal(true), items: z.array(SourcePreviewItem), failures: z.array(shortText)
}).strict() }).strict();
export const SourceSnapshotsResponse = z.object({ data: z.array(SourceSnapshotDto) }).strict();

export const IngestionJobDto = z.object({
  id, workspaceId: id, sourceId: id, snapshotIds: ids, status: z.enum(IngestionJobStatuses),
  currentStage: z.enum(IngestionStages), attempt: z.number().int().positive(),
  progress: z.number().finite().min(0).max(100),
  error: z.object({ code: id, message: shortText }).strict().nullable(),
  createdAt: timestamp, startedAt: timestamp.nullable(), completedAt: timestamp.nullable()
}).strict() satisfies z.ZodType<IngestionJob>;

export const IngestionOutputDto = z.object({
  jobId: id, workspaceId: id,
  sources: z.array(z.object({ snapshotId: id, title, content, sourceLocator: z.string().min(1).max(2000),
    sourceRevision: z.string().max(200).nullable(), metadata }).strict()),
  claims: z.array(z.object({ statement: z.string().min(1).max(10000), snapshotId: id, excerpt: z.string().max(10000) }).strict()),
  entities: z.array(z.object({ name: z.string().min(1).max(200), snapshotIds: ids }).strict()),
  contradictions: z.array(z.object({ description: z.string().min(1).max(1000), snapshotIds: ids }).strict()),
  gaps: z.array(z.string().min(1).max(1000)), questions: z.array(z.string().min(1).max(1000))
}).strict() satisfies z.ZodType<IngestionOutput>;
export const IngestionJobResponse = z.object({ data: IngestionJobDto }).strict();
export const IngestionJobsResponse = z.object({ data: z.array(IngestionJobDto) }).strict();
export const IngestionOutputResponse = z.object({ data: IngestionOutputDto }).strict();

export const SourceSyncResponse = z.object({ data: z.object({
  outcome: z.enum(["created", "unchanged", "recovered", "partial", "failed"]), source: KnowledgeSourceDto,
  snapshots: z.array(SourceSnapshotDto), job: IngestionJobDto.nullable()
}).strict() }).strict();

export const ClaimDto = z.object({
  id, workspaceId: id, refinementSessionId: id, statement: z.string().min(1).max(10000),
  classification: z.enum(KnowledgeEvidenceTypes), verificationStatus: z.enum(VerificationStatuses),
  evidenceIds: ids, createdAt: timestamp
}).strict() satisfies z.ZodType<Claim>;

const evidenceCommon = { id, workspaceId: id, capturedAt: timestamp, verificationStatus: z.enum(VerificationStatuses) };
export const EvidenceDto = z.discriminatedUnion("type", [
  z.object({ ...evidenceCommon, type: z.literal("source"), sourceSnapshotId: id,
    sourceLocator: z.string().min(1).max(2000), sourceRevision: z.string().min(1).max(200).nullable(),
    sourceExcerpt: content, interviewAnswerId: z.null() }).strict(),
  z.object({ ...evidenceCommon, type: z.literal("interview"), sourceSnapshotId: z.null(), sourceLocator: z.null(),
    sourceRevision: z.null(), sourceExcerpt: z.null(), interviewAnswerId: id }).strict(),
  z.object({ ...evidenceCommon, type: z.literal("inferred"), sourceSnapshotId: z.null(), sourceLocator: z.null(),
    sourceRevision: z.null(), sourceExcerpt: z.null(), interviewAnswerId: z.null() }).strict()
]) satisfies z.ZodType<Evidence>;

export const RefinementSessionDto = z.object({
  id, workspaceId: id, title, objective: z.string().min(1).max(1000), sourceSnapshotIds: ids,
  status: z.enum(RefinementSessionStatuses), currentStage: z.string().min(1).max(128),
  questions: z.array(z.object({ id, text: z.string().min(1).max(10000), rationale: shortText }).strict()).max(1000),
  answers: z.array(z.object({ id, questionId: id, text: z.string().min(1).max(10000),
    answeredBy: id, answeredAt: timestamp }).strict()).max(1000),
  claimIds: ids, evidenceIds: ids, unresolvedGapIds: ids, draftRevisionId: id.nullable(),
  createdBy: id, createdAt: timestamp, updatedAt: timestamp
}).strict() satisfies z.ZodType<RefinementSession>;

export const RefineryRecordDto = z.object({
  session: RefinementSessionDto, ingestionJobId: id, source: IngestionOutputDto,
  claims: z.array(ClaimDto), evidence: z.array(EvidenceDto), gaps: z.array(shortText), gapIds: ids,
  contradictions: IngestionOutputDto.shape.contradictions, contradictionIds: ids,
  questionEvidence: z.array(z.object({ target: z.enum(["gap", "contradiction"]), targetId: id, evidenceId: id }).strict()).max(1000),
  assessments: z.array(z.discriminatedUnion("target", [
    z.object({ id, target: z.literal("claim"), targetId: id, status: z.enum(VerificationStatuses),
      rationale: z.string().min(1).max(1000), evidenceIds: ids, reviewedBy: id, reviewedAt: timestamp }).strict(),
    z.object({ id, target: z.literal("gap"), targetId: id, status: z.enum(["open", "resolved"]),
      rationale: z.string().min(1).max(1000), evidenceIds: ids, reviewedBy: id, reviewedAt: timestamp }).strict(),
    z.object({ id, target: z.literal("contradiction"), targetId: id, status: z.enum(["open", "resolved"]),
      rationale: z.string().min(1).max(1000), evidenceIds: ids, reviewedBy: id, reviewedAt: timestamp }).strict()
  ])).max(10000), promptMode: z.enum(["scripted", "manual"]).nullable(),
  draftMarkdown: content.nullable(), version: z.number().int().positive()
}).strict() satisfies z.ZodType<RefineryRecord>;
export const RefineryCreateInput = z.object({ ingestionJobId: id, title, objective: z.string().trim().min(1).max(1000) }).strict();
export const RefineryAnswerInput = z.object({ questionId: id, text: z.string().trim().min(1).max(10000),
  expectedVersion: z.number().int().positive() }).strict();
const assessmentInput = { targetId: id, rationale: z.string().trim().min(1).max(1000), evidenceIds: ids,
  expectedVersion: z.number().int().positive() };
export const RefineryAssessmentInput = z.discriminatedUnion("target", [
  z.object({ ...assessmentInput, target: z.literal("claim"), status: z.enum(VerificationStatuses) }).strict(),
  z.object({ ...assessmentInput, target: z.literal("gap"), status: z.enum(["open", "resolved"]) }).strict(),
  z.object({ ...assessmentInput, target: z.literal("contradiction"), status: z.enum(["open", "resolved"]) }).strict()
]);
export const RefineryDraftInput = z.object({ markdown: content, expectedVersion: z.number().int().positive() }).strict();
export const RefineryVersionInput = z.object({ expectedVersion: z.number().int().positive() }).strict();
export const RefineryConversionInput = z.object({
  collectionId: id, title, slug: z.string().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().max(1000), tags, changeSummary: z.string().max(1000),
  expectedVersion: z.number().int().positive()
}).strict();
export const RefineryResponse = z.object({ data: RefineryRecordDto }).strict();
export const RefineriesResponse = z.object({ data: z.array(RefineryRecordDto) }).strict();

export const PublicationDto = z.object({
  id, workspaceId: id, documentId: id, revisionId: id, approvedBy: id, publishedBy: id,
  publishedAt: timestamp, status: z.enum(PublicationStatuses), indexingStatus: z.enum(IndexingStatuses),
  indexingAttempt: z.number().int().nonnegative()
}).strict() satisfies z.ZodType<Publication>;
export const PublicationResponse = z.object({ data: PublicationDto }).strict();
export const PublicationsResponse = z.object({ data: z.array(PublicationDto) }).strict();

export const KnowledgeChunkDto = z.object({
  id, workspaceId: id, collectionId: id, documentId: id, revisionId: id, publicationId: id,
  content, headingPath, ordinal: z.number().int().nonnegative(), contentHash: hash,
  metadata, provenance, embeddingReference: id.nullable(), indexVersion: id
}).strict() satisfies z.ZodType<KnowledgeChunk>;

export const KnowledgeCitationDto = z.object({
  workspaceId: id, collectionId: id, documentId: id, revisionId: id, chunkId: id,
  headingPath, excerpt: content, provenance
}).strict() satisfies z.ZodType<KnowledgeCitation>;

export const RetrievalResultFields = z.strictObject({
  chunkId: id, documentId: id, revisionId: id, title, excerpt: content,
  lexicalScore: z.number().finite().nullable(), vectorScore: z.number().finite().nullable(),
  fusionScore: z.number().finite().nullable(), rerankScore: z.number().finite().nullable(),
  rank: z.number().int().positive(), citation: KnowledgeCitationDto
});
export const RetrievalResultDto = RetrievalResultFields.superRefine((result, ctx) => {
  for (const field of ["chunkId", "documentId", "revisionId"] as const) {
    if (result[field] !== result.citation[field]) {
      ctx.addIssue({ code: "custom", path: ["citation", field], message: "Citation must match the result" });
    }
  }
}) satisfies z.ZodType<RetrievalResult>;

export const RetrievalInput = z.object({
  query: z.string().trim().min(1).max(10000),
  strategy: z.enum(RetrievalStrategies).default("lexical"),
  topK: z.number().int().min(1).max(100).default(10),
  collectionIds: z.array(id).max(50).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
  rerank: z.boolean().optional(),profile: z.enum(["fast","balanced","deep"]).optional()
}).strict();
export const RetrievalEvidenceAvailabilityDto = z.object({
  status: z.enum(["available", "unavailable"]),
  supportingChunkCount: z.number().int().nonnegative()
}).strict() satisfies z.ZodType<RetrievalEvidenceAvailability>;
const accounting = z.number().int().nonnegative().safe();
const stageTiming = z.object({ lexicalMs: accounting,embeddingMs: accounting,vectorMs: accounting,
  fusionMs: accounting,rerankMs: accounting,revalidationMs: accounting }).strict();
const productionRanking = z.object({ timing: stageTiming.optional(),profile: id,embedding: id,chunking: id,fusion: id.nullable(),reranker: id.nullable(),
  corpusDigest: hash,elapsedMs: accounting,reservedMicroUsd: accounting,estimatedMicroUsd: accounting.nullable(),requests: accounting }).strict();
export const RetrievalDiagnosticsDto = z.object({
  production: productionRanking.optional(),
  authorizedDocumentCount: z.number().int().nonnegative(),
  eligibleChunkCount: z.number().int().nonnegative(),
  matchedChunkCount: z.number().int().nonnegative(),
  returnedResultCount: z.number().int().nonnegative(),
  filtersApplied: z.boolean(),
  rerankingApplied: z.boolean()
}).strict() satisfies z.ZodType<RetrievalDiagnostics>;
export const RetrievalResponse = z.object({
  data: z.array(RetrievalResultDto),
  evidenceAvailability: RetrievalEvidenceAvailabilityDto,
  diagnostics: RetrievalDiagnosticsDto
}).strict() satisfies z.ZodType<RetrievalSearchResponse>;
export const KnowledgeCitationResponse = z.object({ data: KnowledgeCitationDto }).strict();

export const EvaluationCaseDto = z.object({
  id, query: z.string().trim().min(1).max(10000),
  relevanceLabels: z.array(z.object({
    documentId: id, chunkId: id.nullable(), relevance: z.number().int().min(0).max(3)
  }).strict()).max(1000),
  expectedCitationRevisionIds: ids, expectedEvidenceAvailability: z.enum(["available", "unavailable"]),
  principalId: id
}).strict() satisfies z.ZodType<EvaluationCase>;

export const EvaluationDatasetDto = z.object({
  id, workspaceId: id, name: title, description: shortText, version: z.number().int().positive(),
  cases: z.array(EvaluationCaseDto).max(1000), createdBy: id, createdAt: timestamp
}).strict() satisfies z.ZodType<EvaluationDataset>;

export const RetrievalMetricsDto = z.object({
  precisionAtK: metric, recallAtK: metric, hitRateAtK: metric, reciprocalRank: metric, ndcgAtK: metric
}).strict() satisfies z.ZodType<RetrievalMetrics>;

export const EvaluationRunDto = z.object({
  id, workspaceId: id, datasetId: id, datasetVersion: z.number().int().positive(),
  retrievalConfiguration: z.object({ strategy: z.enum(RetrievalStrategies), topK: z.number().int().min(1).max(100),
    production: productionRanking.optional(),corpus: z.array(z.object({ documentId: id,revisionId: id,publicationId: id,generationId: hash }).strict()).max(128).optional() }).strict(),
  status: z.enum(EvaluationRunStatuses),
  results: z.array(z.object({ caseId: id, metrics: RetrievalMetricsDto, failureCategory: shortText.nullable(),
    retrieved: z.array(RetrievalResultFields.pick({ documentId: true,revisionId: true,chunkId: true,rank: true })).max(100).optional(),
    production: productionRanking.optional() }).strict()).max(1000),
  aggregateMetrics: RetrievalMetricsDto.nullable(), createdAt: timestamp, completedAt: timestamp.nullable()
}).strict() satisfies z.ZodType<EvaluationRun>;

export const EvaluationCaseInput = EvaluationCaseDto.omit({ id: true }).strict();
export const EvaluationDatasetInput = z.object({
  name: title, description: shortText, cases: z.array(EvaluationCaseInput).min(1).max(100)
}).strict();
export const EvaluationDatasetUpdateInput = EvaluationDatasetInput.extend({
  expectedVersion: z.number().int().positive()
}).strict();
export const EvaluationDatasetVersionParams = z.object({ id, datasetId: id }).strict();
export const EvaluationRunInput = z.object({
  datasetId: id, datasetVersion: z.number().int().positive(), strategy: z.enum(RetrievalStrategies).default("lexical"),
  profile: RetrievalInput.shape.profile,rerank: RetrievalInput.shape.rerank,
  topK: z.number().int().min(1).max(100).default(10)
}).strict();
export const EvaluationDatasetResponse = z.object({ data: EvaluationDatasetDto }).strict();
export const EvaluationDatasetsResponse = z.object({ data: z.array(EvaluationDatasetDto) }).strict();
export const EvaluationRunResponse = z.object({ data: EvaluationRunDto }).strict();
export const EvaluationRunsResponse = z.object({ data: z.array(EvaluationRunDto) }).strict();

export const KnowledgeFreshnessSourceDto = z.object({
  sourceId: id,
  lastSuccessfulSyncAt: timestamp.nullable(),
  latestSnapshotId: id.nullable(),
  latestSnapshotCapturedAt: timestamp.nullable(),
  publishedSnapshotIds: ids,
  changedResourceIds: ids,
  addedResourceIds: ids,
  removedResourceIds: ids,
  hasNewerSourceMaterial: z.boolean()
}).strict();
export const KnowledgeDocumentFreshnessDto = z.object({
  retrievalGenerations: z.object({ active: hash.nullable(),pending: accounting,failed: accounting,
    servingProfile: z.object({ embedding: id,chunking: id }).strict().nullable().optional() }).strict().optional(),
  documentId: id,
  title,
  status: z.enum(["draft", "in-review", "published", "archived"]),
  publishedRevisionId: id.nullable(),
  searchableRevisionId: id.nullable(),
  publishedAt: timestamp.nullable(),
  indexingStatus: z.enum(IndexingStatuses).nullable(),
  hasUnpublishedDraft: z.boolean(),
  reviewIntervalDays: z.number().int().min(1).max(3650).nullable(),
  reviewDueAt: timestamp.nullable(),
  reviewOverdue: z.boolean(),
  source: KnowledgeFreshnessSourceDto.nullable()
}).strict() satisfies z.ZodType<KnowledgeDocumentFreshness>;
export const KnowledgeFreshnessResponse = z.object({ data: z.array(KnowledgeDocumentFreshnessDto) }).strict();
