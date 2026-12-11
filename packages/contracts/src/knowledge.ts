import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { KnowledgeCollectionStatuses, KnowledgeDocumentStatuses, KnowledgeEvidenceTypes } from "@agentcontext/domain";

const id = z.string().min(1).max(128);
const timestamp = TimestampDto;
const tags = z.array(z.string().trim().min(1).max(50)).max(50);

export const KnowledgeCollectionDto = z.object({
  id, organisationId: id, workspaceId: id, name: z.string().trim().min(1).max(100),
  description: z.string().max(1000), tags, status: z.enum(KnowledgeCollectionStatuses),
  reviewIntervalDays: z.number().int().min(1).max(3650).nullable(),
  createdBy: id, createdAt: timestamp, updatedAt: timestamp
}).strict();

export const KnowledgeDocumentDto = z.object({
  id, organisationId: id, workspaceId: id, collectionId: id, title: z.string().trim().min(1).max(200),
  slug: z.string().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().max(1000), tags, status: z.enum(KnowledgeDocumentStatuses),
  currentDraftRevisionId: id.nullable(), publishedRevisionId: id.nullable(), searchableRevisionId: id.nullable().default(null),
  sourceNote: z.object({ id, version: z.number().int().positive() }).strict().nullable(),
  refinerySource: z.object({ sourceId: id, sessionId: id }).strict().nullable().default(null),
  createdBy: id, createdAt: timestamp, updatedAt: timestamp, archivedAt: timestamp.nullable()
}).strict();

export const DocumentRevisionDto = z.object({
  id, documentId: id, workspaceId: id, revisionNumber: z.number().int().positive(),
  parentRevisionId: id.nullable(), markdown: z.string().max(500000),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/), changeSummary: z.string().max(1000),
  provenance: z.array(z.object({ type: z.enum(KnowledgeEvidenceTypes), referenceId: id }).strict()).max(1000),
  createdBy: id, createdAt: timestamp
}).strict();

export const CollectionInput = z.object({
  name: KnowledgeCollectionDto.shape.name,
  description: KnowledgeCollectionDto.shape.description,
  tags,
  reviewIntervalDays: z.number().int().min(1).max(3650).nullable().default(null)
}).strict();

export const CreateDocumentInput = z.object({
  collectionId: id,
  title: KnowledgeDocumentDto.shape.title,
  slug: KnowledgeDocumentDto.shape.slug,
  description: KnowledgeDocumentDto.shape.description,
  tags,
  markdown: DocumentRevisionDto.shape.markdown,
  changeSummary: DocumentRevisionDto.shape.changeSummary
}).strict();

export const SaveDocumentInput = CreateDocumentInput.omit({ collectionId: true }).extend({
  expectedRevisionId: id
}).strict();

export const RestoreDocumentInput = z.object({
  expectedRevisionId: id,
  revisionId: id,
  changeSummary: DocumentRevisionDto.shape.changeSummary
}).strict();
export const ArchiveDocumentInput = z.object({ expectedRevisionId: id }).strict();
export const CollectionResponse = z.object({ data: KnowledgeCollectionDto }).strict();
export const CollectionsResponse = z.object({ data: z.array(KnowledgeCollectionDto) }).strict();
export const DocumentResponse = z.object({ data: KnowledgeDocumentDto }).strict();
export const DocumentsResponse = z.object({ data: z.array(KnowledgeDocumentDto) }).strict();
export const RevisionsResponse = z.object({ data: z.array(DocumentRevisionDto) }).strict();
