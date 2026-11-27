import { describe, expect, it } from "vitest";
import { DocumentRevisionDto, KnowledgeCollectionDto, KnowledgeDocumentDto } from "./knowledge";

const time = "2026-01-01T00:00:00.000Z";
const collection = {
  id: "collection", organisationId: "org", workspaceId: "workspace", name: "Architecture", description: "",
  tags: ["checkout"], status: "active", reviewIntervalDays: null, createdBy: "owner", createdAt: time, updatedAt: time
};
const document = {
  id: "document", organisationId: "org", workspaceId: "workspace", collectionId: "collection", title: "Architecture",
  slug: "architecture", description: "", tags: [], status: "draft", currentDraftRevisionId: "revision", sourceNote: null, refinerySource: null,
  publishedRevisionId: null, archivedAt: null, createdBy: "owner", createdAt: time, updatedAt: time
};
const revision = {
  id: "revision", documentId: "document", workspaceId: "workspace", revisionNumber: 1, parentRevisionId: null,
  markdown: "draft", contentHash: "a".repeat(64), changeSummary: "", provenance: [], createdBy: "owner", createdAt: time
};

describe("knowledge DTOs", () => {
  it("validates scoped documents, immutable revision metadata and strict fields", () => {
    expect(KnowledgeCollectionDto.safeParse(collection).success).toBe(true);
    expect(KnowledgeDocumentDto.safeParse(document).success).toBe(true);
    expect(DocumentRevisionDto.safeParse(revision).success).toBe(true);
    expect(KnowledgeCollectionDto.safeParse({ ...collection, credential: "secret" }).success).toBe(false);
    expect(KnowledgeDocumentDto.safeParse({ ...document, status: "approved" }).success).toBe(false);
    expect(DocumentRevisionDto.safeParse({ ...revision, contentHash: "not-a-hash" }).success).toBe(false);
    expect(DocumentRevisionDto.safeParse({ ...revision, revisionNumber: 0 }).success).toBe(false);
  });
});
