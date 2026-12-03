import type { DocumentRevision, KnowledgeDocument } from './knowledge';
import type { KnowledgeChunk, Publication } from './knowledge-resources';

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createChunks(document: KnowledgeDocument, revision: DocumentRevision, publication: Publication): Promise<KnowledgeChunk[]> {
  const blocks = revision.markdown.split(/\n{2,}/u).map((text) => text.trim()).filter(Boolean).slice(0, 1000);
  if (blocks.length === 0) blocks.push(document.title);
  const chunks: KnowledgeChunk[] = [];
  let headingPath: string[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    const heading = block.match(/^#{1,6}\s+(.+)$/mu);
    if (heading) {
      headingPath = [heading[1]!.trim()];
    }
    const content = block.slice(0, 500000);
    chunks.push({ id: `chunk-${publication.id}-${index + 1}`, workspaceId: document.workspaceId,
      collectionId: document.collectionId, documentId: document.id, revisionId: revision.id,
      publicationId: publication.id, content, headingPath: [...headingPath], ordinal: index,
      contentHash: await sha256(content), metadata: { title: document.title, publicationId: publication.id },
      provenance: revision.provenance.map((entry) => ({ ...entry })),
      embeddingReference: null, indexVersion: "simulated-v1" });
  }
  return chunks;
}
