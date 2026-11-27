import type {
  KnowledgeChunk, KnowledgeDocument, KnowledgeCitation, RetrievalResult, RetrievalSearchResponse
} from "@agentcontext/domain";
import type { PublicationDirectory, RetrievalDirectory } from "@agentcontext/ports";
import { AuthorisationStateChangedError } from "./authorisation";
import type { KnowledgeService } from "./knowledge";
import type { RefineryService } from "./refinery";
import { PlatformNotFoundError, type RequestActor } from "./workspaces";

export interface RetrievalInput {
  query: string;
  strategy: "lexical" | "vector" | "hybrid";
  topK: number;
  collectionIds?: string[] | undefined;
  tags?: string[] | undefined;
  rerank?: boolean | undefined;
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

function deterministicRerankScore(query: string, chunk: KnowledgeChunk): number {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return 0;
  const bodyTerms = new Set(tokenize(chunk.content));
  const titleTerms = new Set(tokenize(chunk.metadata.title ?? ""));
  const headingTerms = new Set(tokenize(chunk.headingPath.join(" ")));
  const coverage = terms.reduce((score, term) => score + (bodyTerms.has(term) ? 1 : 0) +
    (titleTerms.has(term) ? 2 : 0) + (headingTerms.has(term) ? 1.5 : 0), 0);
  const phrase = terms.length > 1 && tokenize(`${chunk.metadata.title ?? ""} ${chunk.headingPath.join(" ")} ${chunk.content}`)
    .join(" ").includes(terms.join(" ")) ? 1 : 0;
  return (coverage + phrase) / (terms.length * 4.5 + (terms.length > 1 ? 1 : 0));
}

interface ChunkScores {
  lexical: number;
  vector: number | null;
}

interface RankedSearch {
  results: RetrievalResult[];
  authorizedDocumentCount: number;
  eligibleChunkCount: number;
  matchedChunkCount: number;
}

export class RetrievalService {
  constructor(private readonly deps: {
    chunks: RetrievalDirectory;
    publications: PublicationDirectory;
    knowledge: KnowledgeService;
    refinery: RefineryService;
  }) {}

  async search(actor: RequestActor, workspaceId: string, input: RetrievalInput): Promise<RetrievalResult[]> {
    return (await this.searchCore(actor, workspaceId, input, false)).results;
  }

  async searchWithDiagnostics(actor: RequestActor, workspaceId: string,
    input: RetrievalInput): Promise<RetrievalSearchResponse> {
    const ranked = await this.searchCore(actor, workspaceId, input, false);
    return {
      data: ranked.results,
      evidenceSufficiency: {
        status: ranked.results.length > 0 ? "sufficient" : "insufficient",
        supportingChunkCount: ranked.results.length
      },
      diagnostics: {
        authorizedDocumentCount: ranked.authorizedDocumentCount,
        eligibleChunkCount: ranked.eligibleChunkCount,
        matchedChunkCount: ranked.matchedChunkCount,
        returnedResultCount: ranked.results.length,
        filtersApplied: Boolean(input.collectionIds?.length || input.tags?.length),
        rerankingApplied: input.rerank === true
      }
    };
  }

  /** Non-auditing retrieval preview for authorised evaluation runs; denial yields no results. */
  async preview(actor: RequestActor, workspaceId: string, input: RetrievalInput): Promise<RetrievalResult[]> {
    return (await this.searchCore(actor, workspaceId, input, true)).results;
  }

  async getCitation(actor: RequestActor, workspaceId: string, documentId: string, revisionId: string,
    chunkId: string): Promise<KnowledgeCitation> {
    const snapshot = await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, snapshot.documents);
    if (authorized.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const document = authorized.documents.find((item) => item.id === documentId);
    if (!document || document.status === "archived" || document.archivedAt !== null ||
        document.searchableRevisionId !== revisionId) throw new PlatformNotFoundError("Citation not found");
    const [publications, chunks] = await Promise.all([
      this.deps.publications.listAllPublications(workspaceId),
      this.deps.chunks.listChunks(workspaceId)
    ]);
    const chunk = chunks.find((item) => item.id === chunkId && item.workspaceId === workspaceId &&
      item.documentId === documentId && item.revisionId === revisionId &&
      item.collectionId === document.collectionId &&
      publications.some((publication) => publication.workspaceId === workspaceId &&
        publication.id === item.publicationId && publication.documentId === documentId &&
        publication.revisionId === revisionId &&
        (publication.status === "published" || publication.status === "superseded") &&
        publication.indexingStatus === "indexed"));
    if (!chunk) throw new PlatformNotFoundError("Citation not found");
    const result = this.toResult(chunk, { lexical: 0, vector: null }, null, 1);
    const [validated] = await this.revalidate(actor, workspaceId, snapshot.accessRevision, [result], false);
    if (!validated) throw new PlatformNotFoundError("Citation not found");
    return validated.citation;
  }

  private async searchCore(actor: RequestActor, workspaceId: string, input: RetrievalInput,
    preview: boolean): Promise<RankedSearch> {
    const snapshot = preview
      ? await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId)
      : await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, snapshot.documents);
    if (authorized.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const ranked = await this.rank(workspaceId, authorized.documents, input);
    return {
      ...ranked,
      results: await this.revalidate(actor, workspaceId, snapshot.accessRevision, ranked.results, preview)
    };
  }

  async accessibleReferenceIds(actor: RequestActor, workspaceId: string): Promise<{
    documentIds: ReadonlySet<string>;
    revisionIds: ReadonlySet<string>;
    chunkIds: ReadonlySet<string>;
  }> {
    const snapshot = await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId);
    const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, snapshot.documents);
    if (authorized.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const [publications, chunks] = await Promise.all([
      this.deps.publications.listAllPublications(workspaceId),
      this.deps.chunks.listChunks(workspaceId)
    ]);
    const finalSnapshot = await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId);
    if (finalSnapshot.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const finalAuthorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, finalSnapshot.documents);
    const currentRevision = await this.deps.knowledge.currentAccessRevision(actor, workspaceId);
    if (finalAuthorized.accessRevision !== snapshot.accessRevision || currentRevision !== snapshot.accessRevision) {
      throw new AuthorisationStateChangedError();
    }

    const activeDocuments = new Map(finalAuthorized.documents
      .filter((document) => document.status !== "archived" && document.archivedAt === null &&
        document.searchableRevisionId !== null)
      .map((document) => [document.id, document.searchableRevisionId!]));
    const indexedPublications = new Set(publications.filter((item) => item.workspaceId === workspaceId &&
      (item.status === "published" || item.status === "superseded") && item.indexingStatus === "indexed")
      .map((item) => `${item.documentId}\u0000${item.revisionId}\u0000${item.id}`));
    const eligibleChunks = chunks.filter((chunk) =>
      activeDocuments.get(chunk.documentId) === chunk.revisionId &&
      chunk.workspaceId === workspaceId &&
      indexedPublications.has(`${chunk.documentId}\u0000${chunk.revisionId}\u0000${chunk.publicationId}`));
    return {
      documentIds: new Set(eligibleChunks.map((chunk) => chunk.documentId)),
      revisionIds: new Set(eligibleChunks.map((chunk) => chunk.revisionId)),
      chunkIds: new Set(eligibleChunks.map((chunk) => chunk.id))
    };
  }

  private async revalidate(actor: RequestActor, workspaceId: string, initialRevision: number,
    results: readonly RetrievalResult[], preview: boolean): Promise<RetrievalResult[]> {
    const snapshot = preview
      ? await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId)
      : await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    if (snapshot.accessRevision !== initialRevision) throw new AuthorisationStateChangedError();

    const resultDocumentIds = new Set(results.map((result) => result.documentId));
    const candidateDocuments = snapshot.documents.filter((document) => resultDocumentIds.has(document.id));
    const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, candidateDocuments);
    if (authorized.accessRevision !== initialRevision) throw new AuthorisationStateChangedError();
    const documents = new Map(authorized.documents.map((document) => [document.id, document]));
    const [publications, chunks] = await Promise.all([
      this.deps.publications.listAllPublications(workspaceId),
      this.deps.chunks.listChunks(workspaceId)
    ]);
    const chunksById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
    const indexedPublications = new Set(publications.filter((publication) => publication.workspaceId === workspaceId &&
      (publication.status === "published" || publication.status === "superseded") &&
      publication.indexingStatus === "indexed").map((publication) =>
      `${publication.documentId}\u0000${publication.revisionId}\u0000${publication.id}`));

    const currentRevision = await this.deps.knowledge.currentAccessRevision(actor, workspaceId);
    if (currentRevision !== initialRevision) throw new AuthorisationStateChangedError();
    return results.filter((result) => {
      const document = documents.get(result.documentId);
      const chunk = chunksById.get(result.chunkId);
      if (!document || !chunk || document.status === "archived" || document.archivedAt !== null ||
          document.searchableRevisionId !== result.revisionId || chunk.workspaceId !== workspaceId ||
          chunk.documentId !== document.id || chunk.revisionId !== result.revisionId ||
          chunk.collectionId !== document.collectionId ||
          !indexedPublications.has(`${document.id}\u0000${result.revisionId}\u0000${chunk.publicationId}`)) return false;
      const excerpt = chunk.content.length > 5000 ? `${chunk.content.slice(0, 4997)}...` : chunk.content;
      return result.excerpt === excerpt && result.title === (chunk.metadata.title ?? "Published document") &&
        result.citation.workspaceId === chunk.workspaceId && result.citation.collectionId === chunk.collectionId &&
        result.citation.documentId === chunk.documentId && result.citation.revisionId === chunk.revisionId &&
        result.citation.chunkId === chunk.id && result.citation.excerpt === excerpt &&
        JSON.stringify(result.citation.headingPath) === JSON.stringify(chunk.headingPath) &&
        JSON.stringify(result.citation.provenance) === JSON.stringify(chunk.provenance);
    });
  }

  private async rank(workspaceId: string, documents: readonly KnowledgeDocument[], input: RetrievalInput): Promise<RankedSearch> {
    const searchable = documents.filter((document) => document.status !== "archived" && document.archivedAt === null &&
      document.searchableRevisionId !== null &&
      (!input.collectionIds?.length || input.collectionIds.includes(document.collectionId)) &&
      (!input.tags?.length || input.tags.every((tag) =>
        document.tags.some((documentTag) => documentTag.toLowerCase() === tag.toLowerCase()))));
    const published = new Map(searchable.map((document) => [document.id, document]));
    const publicationKeys = new Set((await this.deps.publications.listAllPublications(workspaceId))
      .filter((item) => item.workspaceId === workspaceId && (item.status === "published" || item.status === "superseded") &&
        item.indexingStatus === "indexed")
      .map((item) => `${item.documentId}\u0000${item.revisionId}\u0000${item.id}`));
    const terms = tokenize(input.query);
    const queryVector = input.strategy === "lexical" ? null : embedText(input.query);
    const chunks = await this.deps.chunks.listChunks(workspaceId);
    const ranked: { chunk: KnowledgeChunk; score: number; scores: ChunkScores; rerankScore: number | null }[] = [];
    let eligibleChunkCount = 0;
    for (const chunk of chunks) {
      if (chunk.workspaceId !== workspaceId ||
          !publicationKeys.has(`${chunk.documentId}\u0000${chunk.revisionId}\u0000${chunk.publicationId}`)) continue;
      const document = published.get(chunk.documentId);
      if (!document || document.searchableRevisionId !== chunk.revisionId || document.collectionId !== chunk.collectionId) continue;
      eligibleChunkCount++;
      const text = `${chunk.content}\n${chunk.metadata.title ?? ""}`;
      const lower = text.toLowerCase();
      const lexical = terms.reduce((total, term) => total + (lower.includes(term) ? 1 : 0), 0) / Math.max(terms.length, 1);
      const vector = queryVector ? cosineSimilarity(queryVector, embedText(text)) : null;
      const score = input.strategy === "lexical" ? lexical
        : input.strategy === "vector" ? vector ?? 0
          : (lexical + (vector ?? 0)) / 2;
      if (score > 0) ranked.push({
        chunk, score, scores: { lexical, vector },
        rerankScore: input.rerank ? deterministicRerankScore(input.query, chunk) : null
      });
    }
    const ordered = ranked.sort((left, right) =>
      (input.rerank ? (right.rerankScore ?? 0) - (left.rerankScore ?? 0) : 0) ||
      right.score - left.score || left.chunk.ordinal - right.chunk.ordinal || left.chunk.id.localeCompare(right.chunk.id));
    return {
      authorizedDocumentCount: searchable.length,
      eligibleChunkCount,
      matchedChunkCount: ranked.length,
      results: ordered.slice(0, input.topK).map(({ chunk, scores, rerankScore }, index) =>
        this.toResult(chunk, scores, rerankScore, index + 1, input.strategy))
    };
  }

  private toResult(chunk: KnowledgeChunk, scores: ChunkScores, rerankScore: number | null, rank: number,
    strategy?: RetrievalInput["strategy"]): RetrievalResult {
    const excerpt = chunk.content.length > 5000 ? `${chunk.content.slice(0, 4997)}...` : chunk.content;
    return {
      chunkId: chunk.id, documentId: chunk.documentId, revisionId: chunk.revisionId,
      title: chunk.metadata.title ?? "Published document", excerpt,
      lexicalScore: strategy === "vector" ? null : scores.lexical,
      vectorScore: strategy === "lexical" ? null : scores.vector,
      fusionScore: strategy === "hybrid" ? (scores.lexical + (scores.vector ?? 0)) / 2 : null,
      rerankScore, rank,
      citation: { workspaceId: chunk.workspaceId, collectionId: chunk.collectionId,
        documentId: chunk.documentId, revisionId: chunk.revisionId, chunkId: chunk.id,
        headingPath: [...chunk.headingPath], excerpt, provenance: chunk.provenance.map((entry) => ({ ...entry })) }
    };
  }
}
