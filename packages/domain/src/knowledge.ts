export const KnowledgeCollectionStatuses = ["active", "archived"] as const;
export const KnowledgeDocumentStatuses = ["draft", "in-review", "published", "archived"] as const;
export const KnowledgeEvidenceTypes = ["source", "interview", "inferred"] as const;

export interface KnowledgeCollection {
  id: string;
  organisationId: string;
  workspaceId: string;
  name: string;
  description: string;
  tags: string[];
  status: (typeof KnowledgeCollectionStatuses)[number];
  /** Optional configured review interval for published documents, in days. */
  reviewIntervalDays: number | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeDocument {
  id: string;
  organisationId: string;
  workspaceId: string;
  collectionId: string;
  title: string;
  slug: string;
  description: string;
  tags: string[];
  status: (typeof KnowledgeDocumentStatuses)[number];
  currentDraftRevisionId: string | null;
  publishedRevisionId: string | null;
  searchableRevisionId: string | null;
  sourceNote: { id: string; version: number } | null;
  refinerySource: { sourceId: string; sessionId: string } | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface DocumentProvenance {
  type: (typeof KnowledgeEvidenceTypes)[number];
  referenceId: string;
}

export interface DocumentRevision {
  id: string;
  documentId: string;
  workspaceId: string;
  revisionNumber: number;
  parentRevisionId: string | null;
  markdown: string;
  contentHash: string;
  changeSummary: string;
  provenance: DocumentProvenance[];
  createdBy: string;
  createdAt: string;
}
