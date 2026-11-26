import type { KnowledgeChunk, KnowledgeDocument, RetrievalResult } from "@agentcontext/domain";
import type { PublicationDirectory, RetrievalDirectory } from "@agentcontext/ports";
import type { KnowledgeService } from "./knowledge";
import type { RequestActor } from "./workspaces";

export interface RetrievalInput {
  query: string;
  strategy: "lexical" | "vector" | "hybrid";
  topK: number;
}

const EMBEDDING_DIMENSIONS = 256;

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/u).filter((term) => term.length > 1);
}

// FNV-1a over the term selects a stable dimension; no model or external provider is involved.
function termDimension(term: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < term.length; index++) {
    hash ^= term.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % EMBEDDING_DIMENSIONS;
}

/** Deterministic simulated embedding: an L2-normalised hashed bag-of-words term-frequency vector. */
export function embedText(text: string): Float64Array {
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);
  for (const term of tokenize(text)) {
    const dimension = termDimension(term);
    vector[dimension] = (vector[dimension] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((total, value) => total + value * value, 0));
  if (norm > 0) for (let index = 0; index < vector.length; index++) vector[index] = (vector[index] ?? 0) / norm;
  return vector;
}

export function cosineSimilarity(left: Float64Array, right: Float64Array): number {
  let dot = 0;
  for (let index = 0; index < left.length; index++) dot += (left[index] ?? 0) * (right[index] ?? 0);
  return Math.min(1, Math.max(0, dot));
}

interface ChunkScores {
  lexical: number;
  vector: number | null;
}

export class RetrievalService {
  constructor(private readonly deps: {
    chunks: RetrievalDirectory;
    publications: PublicationDirectory;
    knowledge: KnowledgeService;
  }) {}

  async search(actor: RequestActor, workspaceId: string, input: RetrievalInput): Promise<RetrievalResult[]> {
    const documents = await this.deps.knowledge.listDocuments(actor, workspaceId);
    const results = await this.rank(workspaceId, documents, input);
    const currentDocuments = await this.deps.knowledge.listDocuments(actor, workspaceId);
    const current = new Map(currentDocuments.map((document) => [document.id, document]));
    return results.filter((result) => {
      const document = current.get(result.documentId);
      return document?.status !== "archived" && document?.archivedAt === null &&
        document.searchableRevisionId === result.revisionId;
    });
  }

  /** Non-auditing retrieval preview for authorised evaluation runs; denial yields no results. */
  async preview(actor: RequestActor, workspaceId: string, input: RetrievalInput): Promise<RetrievalResult[]> {
    const documents = await this.deps.knowledge.previewAccessibleDocuments(actor, workspaceId);
    return this.rank(workspaceId, documents, input);
  }

  async accessibleReferenceIds(actor: RequestActor, workspaceId: string): Promise<{
    documentIds: ReadonlySet<string>;
    revisionIds: ReadonlySet<string>;
    chunkIds: ReadonlySet<string>;
  }> {
    const documents = await this.deps.knowledge.previewAccessibleDocuments(actor, workspaceId);
    const activeDocuments = new Map(documents
      .filter((document) => document.status !== "archived" && document.archivedAt === null &&
        document.searchableRevisionId !== null)
      .map((document) => [document.id, document.searchableRevisionId!]));
    const publications = new Set((await this.deps.publications.listAllPublications(workspaceId))
      .filter((item) => (item.status === "published" || item.status === "superseded") && item.indexingStatus === "indexed")
      .map((item) => `${item.documentId}\u0000${item.revisionId}\u0000${item.id}`));
    const chunks = (await this.deps.chunks.listChunks(workspaceId)).filter((chunk) =>
      activeDocuments.get(chunk.documentId) === chunk.revisionId &&
      publications.has(`${chunk.documentId}\u0000${chunk.revisionId}\u0000${chunk.publicationId}`));
    return {
      documentIds: new Set(chunks.map((chunk) => chunk.documentId)),
      revisionIds: new Set(chunks.map((chunk) => chunk.revisionId)),
      chunkIds: new Set(chunks.map((chunk) => chunk.id))
    };
  }

  private async rank(workspaceId: string, documents: readonly KnowledgeDocument[], input: RetrievalInput): Promise<RetrievalResult[]> {
    const published = new Map(documents
      .filter((document) => document.status !== "archived" && document.archivedAt === null &&
        document.searchableRevisionId !== null)
      .map((document) => [document.id, document]));
    const publications = new Set((await this.deps.publications.listAllPublications(workspaceId))
      .filter((item) => (item.status === "published" || item.status === "superseded") &&
        item.indexingStatus === "indexed").map((item) => item.id));
    const terms = tokenize(input.query);
    const queryVector = input.strategy === "lexical" ? null : embedText(input.query);
    const chunks = await this.deps.chunks.listChunks(workspaceId);
    const ranked: { chunk: KnowledgeChunk; score: number; scores: ChunkScores }[] = [];
    for (const chunk of chunks) {
      if (!publications.has(chunk.publicationId)) continue;
      const document = published.get(chunk.documentId);
      if (!document || document.searchableRevisionId !== chunk.revisionId) continue;
      const text = `${chunk.content}\n${chunk.metadata.title ?? ""}`;
      const lower = text.toLowerCase();
      const lexical = terms.reduce((total, term) => total + (lower.includes(term) ? 1 : 0), 0) / Math.max(terms.length, 1);
      const vector = queryVector ? cosineSimilarity(queryVector, embedText(text)) : null;
      const score = input.strategy === "lexical" ? lexical
        : input.strategy === "vector" ? vector ?? 0
          : (lexical + (vector ?? 0)) / 2;
      if (score > 0) ranked.push({ chunk, score, scores: { lexical, vector } });
    }
    return ranked.sort((left, right) => right.score - left.score || left.chunk.ordinal - right.chunk.ordinal ||
      left.chunk.id.localeCompare(right.chunk.id))
      .slice(0, input.topK).map(({ chunk, score, scores }, index) => {
        const excerpt = chunk.content.length > 5000 ? `${chunk.content.slice(0, 4997)}...` : chunk.content;
        return {
          chunkId: chunk.id, documentId: chunk.documentId, revisionId: chunk.revisionId,
          title: chunk.metadata.title ?? "Published document", excerpt,
          lexicalScore: input.strategy === "vector" ? null : scores.lexical,
          vectorScore: input.strategy === "lexical" ? null : scores.vector,
          fusionScore: input.strategy === "hybrid" ? score : null, rerankScore: null, rank: index + 1,
          citation: { workspaceId: chunk.workspaceId, collectionId: chunk.collectionId,
            documentId: chunk.documentId, revisionId: chunk.revisionId, chunkId: chunk.id,
            headingPath: [...chunk.headingPath], excerpt, provenance: chunk.provenance.map((entry) => ({ ...entry })) }
        };
      });
  }
}
