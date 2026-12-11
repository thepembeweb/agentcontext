import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { z } from "zod";
import { ClaimDto, DocumentRevisionDto, EvaluationCaseDto, EvaluationDatasetDto, EvaluationRunDto, EvidenceDto,
  IngestionJobDto, IngestionOutputDto, KnowledgeChunkDto, KnowledgeCollectionDto, KnowledgeDocumentDto,
  PublicationDto, PublicationReviewDto, QuickNoteDto, RefinementSessionDto, RefineryRecordDto, SourceSnapshotDto } from "@agentcontext/contracts";

import { confluenceSourceSeal } from "./confluence-source-seal-schema";
import { githubSourceSeal } from "./github-source-seal-schema";

const id = KnowledgeDocumentDto.shape.id;
const positive = z.number().int().positive().safe();
const ordinal = z.number().int().nonnegative().safe();
const header = z.object({ schemaVersion: z.literal(1), organisationId: id, workspaceId: id, id, revision: positive }).strict();
function row<S extends z.ZodTypeAny>(value: S) { return header.extend({ value }); }
const sourced = header.extend({ jobId: id, ordinal, bindingVersion: positive,createdBy: id,createdAt: IngestionJobDto.shape.createdAt });
const part = header.extend({ sessionId: id, ordinal });
const output = IngestionOutputDto.shape;
const extraction = z.discriminatedUnion("kind", [
  sourced.extend({ kind: z.literal("sources"), value: output.sources.element }),
  sourced.extend({ kind: z.literal("claims"), value: output.claims.element }),
  sourced.extend({ kind: z.literal("entities"), value: output.entities.element }),
  sourced.extend({ kind: z.literal("contradictions"), value: output.contradictions.element }),
  sourced.extend({ kind: z.literal("gaps"), value: output.gaps.element }),
  sourced.extend({ kind: z.literal("questions"), value: output.questions.element })
]);
const session = RefinementSessionDto.omit({ questions: true, answers: true });
const refinery = RefineryRecordDto.omit({ source: true, claims: true, evidence: true, assessments: true, questionEvidence: true })
  .extend({ session });
const approval = PublicationReviewDto.shape.approvals.element;
export const knowledgeSchemas = {
  knowledge_collections: row(KnowledgeCollectionDto).extend({ nameKey: z.string() }),
  knowledge_documents: row(KnowledgeDocumentDto),
  knowledge_revisions: row(DocumentRevisionDto),
  knowledge_notes: row(QuickNoteDto),
  knowledge_snapshots: row(SourceSnapshotDto).extend({ bindingVersion: positive, ordinal,githubAcquisition: githubSourceSeal.optional(),
    confluenceAcquisition: confluenceSourceSeal.optional() }),
  knowledge_jobs: row(IngestionJobDto).extend({ bindingVersion: positive,createdBy: id,updatedBy: id.nullable(),
    stageOperationId: id.optional(),stageAuthorityUntil: ordinal.nullable().optional(),updatedAt: IngestionJobDto.shape.createdAt }),
  knowledge_job_evidence: extraction,
  knowledge_refineries: row(refinery),
  knowledge_questions: part.extend({ value: RefinementSessionDto.shape.questions.element }),
  knowledge_answers: part.extend({ value: RefinementSessionDto.shape.answers.element }),
  knowledge_claims: part.extend({ value: ClaimDto }),
  knowledge_evidence: part.extend({ value: EvidenceDto }),
  knowledge_assessments: part.extend({ value: RefineryRecordDto.shape.assessments.element }),
  knowledge_evidence_links: part.extend({ value: RefineryRecordDto.shape.questionEvidence.element }),
  knowledge_reviews: row(PublicationReviewDto.omit({ approvals: true })).extend({
    authorization: z.object({ id, reviewerId: id, issuerId: id, purpose: z.literal("publication-review"),
      binding: z.string().regex(/^[a-f0-9]{64}$/u), entitlementId: id, entitlementVersion: positive,
      issuedAt: TimestampDto, expiresAt: TimestampDto, revokedAt: TimestampDto.nullable()
    }).strict().optional()
  }),
  knowledge_approvals: row(approval).extend({ reviewId: id, ordinal, auditId: id, authorityRevision: positive,
    dependencyRevision: positive, validUntil: z.number().int().safe().nullable(), invalidatedAt: TimestampDto.nullable(),
    scope: KnowledgeDocumentDto.pick({ collectionId: true,sourceNote: true,refinerySource: true }) }),
  knowledge_publications: row(PublicationDto).extend({ title: KnowledgeDocumentDto.shape.title }),
  knowledge_generations: header.extend({ publicationId: id, revisionId: id, attempt: positive, count: ordinal,
    digest: z.string().regex(/^[0-9a-f]{64}$/u), status: z.enum(["staged","active","retained","failed"]) }),
  knowledge_chunks: row(KnowledgeChunkDto),
  knowledge_datasets: header.extend({ nameKey: z.string() }),
  knowledge_dataset_versions: row(EvaluationDatasetDto.omit({ cases: true })),
  knowledge_cases: row(EvaluationCaseDto).extend({ datasetId: id, version: positive, ordinal }),
  knowledge_runs: row(EvaluationRunDto.omit({ results: true })).extend({ principalId: id }),
  knowledge_results: row(EvaluationRunDto.shape.results.element).extend({ runId: id, ordinal }),
  knowledge_receipts: header.extend({ principalId: id, sessionId: id, action: id, fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    failure: z.object({ jobId: id,attempt: positive,sourceId: id,bindingVersion: positive,stageRevision: positive,
      stageOperationId: id,admissionOperationId: id,priorDigest: id,auditId: id,requestId: id,completedAt: IngestionJobDto.shape.createdAt }).strict().optional(),
    command: z.object({ operation: id,digest: id,resourceId: id,resultDigest: id }).strict().optional() })
};
export type KnowledgeTable = keyof typeof knowledgeSchemas;
export function validKnowledgeRecord(table: string, record: Record<string,unknown>) {
  if (!(table in knowledgeSchemas)) return true;
  const value = record.value;
  if (!value || typeof value !== "object") return true;
  const payload = "session" in value && table === "knowledge_refineries" ? value.session : value;
  if (!payload || typeof payload !== "object") return false;
  for (const field of ["workspaceId","organisationId"] as const) {
    if (field in payload && (payload as Record<string,unknown>)[field] !== record[field]) return false;
  }
  if ("id" in payload && table !== "knowledge_cases" && payload.id !== record.id) return false;
  for (const field of ["version","revisionNumber","ordinal","indexingAttempt","attempt","datasetVersion"] as const) {
    if (field in value && !Number.isSafeInteger((value as Record<string,unknown>)[field])) return false;
  }
  if (table === "knowledge_collections" && "name" in value && typeof value.name === "string") return record.nameKey === value.name.toLowerCase();
  if (table === "knowledge_dataset_versions" && "version" in value) return value.version === record.revision;
  return true;
}
type Index = { collection: KnowledgeTable; name: string; keys: string[]; unique: boolean };
function index(collection: KnowledgeTable, suffix: string, fields: string[], unique = true): Index {
  return { collection, name: collection+"_"+suffix, keys: ["organisationId","workspaceId",...fields], unique };
}
const children = ["knowledge_questions","knowledge_answers","knowledge_claims","knowledge_evidence","knowledge_assessments","knowledge_evidence_links"] as const;
export const knowledgeIndexes = [
  ...(Object.keys(knowledgeSchemas) as KnowledgeTable[]).map(name =>
    index(name,"identity",name === "knowledge_dataset_versions" ? ["id","revision"] : ["id"])),
  index("knowledge_collections","name",["nameKey"]),
  index("knowledge_documents","slug",["value.collectionId","value.slug"]),
  index("knowledge_revisions","ordinal",["value.documentId","value.revisionNumber"]),
  index("knowledge_snapshots","ordinal",["value.sourceId","ordinal"]),
  index("knowledge_jobs","state",["value.sourceId","value.status"],false),
  index("knowledge_job_evidence","part",["jobId","kind","ordinal"]),
  ...children.map(name => index(name,"part",["sessionId","ordinal"])),
  index("knowledge_reviews","draft",["value.documentId","value.revisionId"]),
  index("knowledge_approvals","ordinal",["reviewId","ordinal"]),
  index("knowledge_publications","revision",["value.documentId","value.revisionId"]),
  index("knowledge_generations","attempt",["publicationId","attempt"]),
  index("knowledge_chunks","ordinal",["value.publicationId","value.ordinal"]),
  index("knowledge_datasets","name",["nameKey"]),
  index("knowledge_cases","ordinal",["datasetId","version","ordinal"]),
  index("knowledge_results","ordinal",["runId","ordinal"])
];
