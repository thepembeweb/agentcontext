import type {
  KnowledgeChunk, KnowledgeDocument, KnowledgeCitation, RetrievalResult, RetrievalSearchResponse
} from "@agentcontext/domain";
import type { PublicationDirectory, RetrievalDirectory } from "@agentcontext/ports";
import type { ProductionRanking, RetrievalTier, EvaluationRun } from "@agentcontext/domain";
import type { ProductionRanker } from "./production-ranking";
import { AuthorisationStateChangedError } from "./authorisation";
import type { KnowledgeService } from "./knowledge";
import type { RefineryService } from "./refinery";
import { PlatformNotFoundError, type RequestActor } from "./workspaces";

export interface RetrievalInput {
  query: string;
  strategy: "lexical" | "vector" | "hybrid";
  topK: number;
  collectionIds?: string[] | undefined;
  /** Trusted execution scope, never populated from transport filters. */
  documentScope?: (document: KnowledgeDocument) => boolean;
  tags?: string[] | undefined;
  rerank?: boolean | undefined;
  profile?: RetrievalTier | undefined;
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

interface ReferenceIds {
  documentIds: ReadonlySet<string>;
  revisionIds: ReadonlySet<string>;
  chunkIds: ReadonlySet<string>;
}

export interface RankedSearch {
  production?: ProductionRanking;
  corpus?: EvaluationRun["retrievalConfiguration"]["corpus"];
  results: RetrievalResult[];
  authorizedDocumentCount: number;
  eligibleChunkCount: number;
  matchedChunkCount: number;
}

/** A consistent authorisation snapshot of every input to ranking and diagnostics. */
interface EligibleCandidates {
  documents: readonly KnowledgeDocument[];
  publicationKeys: ReadonlySet<string>;
  activePublications: readonly { documentId: string; id: string }[];
  accessRevision: number;
  signature: string;
}

export class RetrievalService {
  constructor(private readonly deps: {
    production?: ProductionRanker;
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
    input = this.capture(input);
    const ranked = await this.searchCore(actor, workspaceId, input, false);
    return {
      data: ranked.results,
      evidenceAvailability: {
        status: ranked.results.length > 0 ? "available" : "unavailable",
        supportingChunkCount: ranked.results.length
      },
      diagnostics: {
        authorizedDocumentCount: ranked.authorizedDocumentCount,
        eligibleChunkCount: ranked.eligibleChunkCount,
        matchedChunkCount: ranked.matchedChunkCount,
        returnedResultCount: ranked.results.length,
        filtersApplied: Boolean(input.collectionIds?.length || input.tags?.length),
        rerankingApplied: ranked.production ? ranked.production.reranker !== null : input.rerank === true,
        ...(ranked.production && { production: ranked.production })
      }
    };
  }

  /** Non-auditing retrieval preview for authorised evaluation runs; denial yields no results. */
  async preview(actor: RequestActor, workspaceId: string, input: RetrievalInput): Promise<RetrievalResult[]> {
    return (await this.searchCore(actor, workspaceId, input, true)).results;
  }

  async getCitation(actor: RequestActor, workspaceId: string, documentId: string, revisionId: string,
    chunkId: string): Promise<KnowledgeCitation> {
    // Historical citation continuity: the exact published revision and chunk stay resolvable while the
    // publication is retained (published or superseded, indexed, not archived) and current workspace,
    // resource, source and connector authorisation still permit access. Old citations are never
    // redirected to newer revisions, and drafts or unindexed content are never exposed.
    const resolve = async (): Promise<{ chunk: KnowledgeChunk; accessRevision: number } | null> => {
      const snapshot = await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
      const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, snapshot.documents);
      if (authorized.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
      const document = authorized.documents.find((item) => item.id === documentId);
      if (!document || document.status === "archived" || document.archivedAt !== null) return null;
      const [publications, chunks] = await Promise.all([
        this.deps.publications.listAllPublications(workspaceId,[documentId]),
        this.deps.chunks.listChunks(workspaceId,{ chunkIds: [chunkId],documentIds: [documentId] })
      ]);
      const chunk = chunks.find((item) => item.id === chunkId && item.workspaceId === workspaceId &&
        item.documentId === documentId && item.revisionId === revisionId &&
        item.collectionId === document.collectionId &&
        publications.some((publication) => publication.workspaceId === workspaceId &&
          publication.id === item.publicationId && publication.documentId === documentId &&
          publication.revisionId === revisionId &&
          (publication.status === "published" || publication.status === "superseded") &&
          publication.indexingStatus === "indexed"));
      return chunk ? { chunk, accessRevision: snapshot.accessRevision } : null;
    };
    const first = await resolve();
    if (!first) throw new PlatformNotFoundError("Citation not found");
    const second = await resolve();
    const currentRevision = await this.deps.knowledge.currentAccessRevision(actor, workspaceId);
    if (!second || second.accessRevision !== first.accessRevision || currentRevision !== first.accessRevision ||
        JSON.stringify(second.chunk) !== JSON.stringify(first.chunk)) {
      throw new AuthorisationStateChangedError();
    }
    const chunk = first.chunk;
    const excerpt = chunk.content.length > 5000 ? `${chunk.content.slice(0, 4997)}...` : chunk.content;
    return { workspaceId: chunk.workspaceId, collectionId: chunk.collectionId, documentId: chunk.documentId,
      revisionId: chunk.revisionId, chunkId: chunk.id, headingPath: [...chunk.headingPath], excerpt,
      provenance: chunk.provenance.map((entry) => ({ ...entry })) };
  }

  previewRanked(actor: RequestActor, workspaceId: string, input: RetrievalInput) {
    return this.searchCore(actor,workspaceId,input,true);
  }

  private capture(input: RetrievalInput): RetrievalInput {
    return { ...input,collectionIds: input.collectionIds && [...input.collectionIds],tags: input.tags && [...input.tags] };
  }
  private async searchCore(actor: RequestActor, workspaceId: string, input: RetrievalInput,
    preview: boolean): Promise<RankedSearch> {
    // Rank, revalidate and re-snapshot; grant expiry changes the candidate signature without an
    // access-revision bump, so eligibility changes trigger a bounded rerun before failing closed.
    actor = { ...actor };
    input = this.capture(input);
    if (!this.deps.production && input.profile) throw new Error("Production profile requires production retrieval");
    const started = this.deps.production?.now() ?? 0;
    let candidates: EligibleCandidates | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const initial = candidates ?? await this.candidates(actor, workspaceId, preview);
      candidates = null;
      const current = async () => {
        const final = await this.candidates(actor,workspaceId,preview);
        if (final.signature !== initial.signature || final.accessRevision !== initial.accessRevision) throw new AuthorisationStateChangedError();
      };
      const ranked = this.deps.production ? await this.deps.production.rank(this.searchable(initial,input),
        initial.activePublications.map(p => p.id),input,current,started) : await this.rank(workspaceId, initial, input);
      try {
        const validated = await this.revalidate(actor, workspaceId, initial.accessRevision, ranked.results, preview);
        const final = await this.candidates(actor, workspaceId, preview);
        if (final.signature === initial.signature && final.accessRevision === initial.accessRevision &&
            validated.length === ranked.results.length) {
          return { ...ranked, results: validated };
        }
        if (this.deps.production) throw new AuthorisationStateChangedError();
        candidates = final;
      } catch (error) {
        if (this.deps.production || !(error instanceof AuthorisationStateChangedError)) throw error;
      }
    }
    throw new AuthorisationStateChangedError();
  }

  /** Captures the complete diagnostic candidate set under one authorisation evaluation. */
  private async candidates(actor: RequestActor, workspaceId: string, preview: boolean): Promise<EligibleCandidates> {
    const snapshot = preview
      ? await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId)
      : await this.deps.knowledge.retrievalSnapshot(actor, workspaceId);
    const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, snapshot.documents);
    if (authorized.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    this.deps.production?.narrow(snapshot.validUntil);
    this.deps.production?.narrow(authorized.validUntil);
    const retained = (await this.deps.publications.listAllPublications(workspaceId,authorized.documents.map(d => d.id)))
      .filter((item) => item.workspaceId === workspaceId &&
        (item.status === "published" || item.status === "superseded") && item.indexingStatus === "indexed");
    const publicationKeys = new Set(retained.map(item => `${item.documentId}\u0000${item.revisionId}\u0000${item.id}`));
    const active = new Map(authorized.documents.map(d => [d.id,d.searchableRevisionId]));
    const activePublications = retained.filter(p => active.get(p.documentId) === p.revisionId);
    const signature = JSON.stringify({
      documents: authorized.documents
        .map((document) => [document.id, document.collectionId, document.status, document.archivedAt,
          document.searchableRevisionId])
        .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
      publications: [...publicationKeys].sort()
    });
    return { documents: authorized.documents, publicationKeys, activePublications, accessRevision: snapshot.accessRevision, signature };
  }

  async accessibleReferenceIds(actor: RequestActor, workspaceId: string): Promise<ReferenceIds> {
    return this.referenceIds(actor, workspaceId, false);
  }

  /**
   * Historical authorised references: chunks of retained (published or superseded, indexed)
   * publications of currently accessible documents, independent of the active searchable revision.
   * Superseded content is not treated as revoked; actual permission loss still fails closed.
   */
  async historicalReferenceIds(actor: RequestActor, workspaceId: string): Promise<ReferenceIds> {
    return this.referenceIds(actor, workspaceId, true);
  }

  private async referenceIds(actor: RequestActor, workspaceId: string, historical: boolean): Promise<ReferenceIds> {
    const snapshot = await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId);
    const authorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, snapshot.documents);
    if (authorized.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const [publications, chunks] = await Promise.all([
      this.deps.publications.listAllPublications(workspaceId,authorized.documents.map(d => d.id)),
      this.deps.chunks.listChunks(workspaceId,{ documentIds: authorized.documents.map(d => d.id) })
    ]);
    const finalSnapshot = await this.deps.knowledge.previewAccessibleDocumentSnapshot(actor, workspaceId);
    if (finalSnapshot.accessRevision !== snapshot.accessRevision) throw new AuthorisationStateChangedError();
    const finalAuthorized = await this.deps.refinery.filterDocumentProvenance(actor, workspaceId, finalSnapshot.documents);
    const currentRevision = await this.deps.knowledge.currentAccessRevision(actor, workspaceId);
    if (finalAuthorized.accessRevision !== snapshot.accessRevision || currentRevision !== snapshot.accessRevision) {
      throw new AuthorisationStateChangedError();
    }

    const eligibleDocuments = new Map(finalAuthorized.documents
      .filter((document) => document.status !== "archived" && document.archivedAt === null &&
        (historical || document.searchableRevisionId !== null))
      .map((document) => [document.id, document.searchableRevisionId]));
    const indexedPublications = new Set(publications.filter((item) => item.workspaceId === workspaceId &&
      (item.status === "published" || item.status === "superseded") && item.indexingStatus === "indexed")
      .map((item) => `${item.documentId}\u0000${item.revisionId}\u0000${item.id}`));
    const activeChunks = this.deps.production && !historical ? await this.deps.production.activeChunks(finalAuthorized.documents.filter(d => eligibleDocuments.has(d.id)),
      publications.filter(p => eligibleDocuments.get(p.documentId) === p.revisionId).map(p => p.id)) : null;
    const eligibleChunks = chunks.filter((chunk) => (!activeChunks || activeChunks.has(chunk.id)) &&
      (historical ? eligibleDocuments.has(chunk.documentId) : eligibleDocuments.get(chunk.documentId) === chunk.revisionId) &&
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
      this.deps.publications.listAllPublications(workspaceId,[...documents.keys()]),
      this.deps.chunks.listChunks(workspaceId,{ chunkIds: results.map(r => r.chunkId) })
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

  private searchable(candidates: EligibleCandidates,input: RetrievalInput) {
    return candidates.documents.filter((document) => document.status !== "archived" && document.archivedAt === null &&
      document.searchableRevisionId !== null && (!input.documentScope || input.documentScope(document)) &&
      (!input.collectionIds?.length || input.collectionIds.includes(document.collectionId)) &&
      (!input.tags?.length || input.tags.every((tag) =>
        document.tags.some((documentTag) => documentTag.toLowerCase() === tag.toLowerCase()))));
  }
  private async rank(workspaceId: string, candidates: EligibleCandidates, input: RetrievalInput): Promise<RankedSearch> {
    const searchable = this.searchable(candidates,input);
    const published = new Map(searchable.map((document) => [document.id, document]));
    const publicationKeys = candidates.publicationKeys;
    const terms = tokenize(input.query);
    const queryVector = input.strategy === "lexical" ? null : embedText(input.query);
    const ids = candidates.activePublications.filter(p => published.has(p.documentId)).map(p => p.id);
    const chunks = await (this.deps.chunks.listSearchCandidates?.(workspaceId,ids) ?? this.deps.chunks.listChunks(workspaceId));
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
        toRetrievalResult(chunk,input.strategy === "vector" ? null : scores.lexical,input.strategy === "lexical" ? null : scores.vector,
          input.strategy === "hybrid" ? (scores.lexical+(scores.vector ?? 0))/2 : null,rerankScore,index+1))
    };
  }

}

export function toRetrievalResult(chunk: KnowledgeChunk,lexicalScore: number | null,vectorScore: number | null,
  fusionScore: number | null,rerankScore: number | null,rank: number): RetrievalResult {
    const excerpt = chunk.content.length > 5000 ? `${chunk.content.slice(0, 4997)}...` : chunk.content;
    return {
      chunkId: chunk.id, documentId: chunk.documentId, revisionId: chunk.revisionId,
      title: chunk.metadata.title ?? "Published document", excerpt,
      lexicalScore,vectorScore,fusionScore,
      rerankScore, rank,
      citation: { workspaceId: chunk.workspaceId, collectionId: chunk.collectionId,
        documentId: chunk.documentId, revisionId: chunk.revisionId, chunkId: chunk.id,
        headingPath: [...chunk.headingPath], excerpt, provenance: chunk.provenance.map((entry) => ({ ...entry })) }
    };
}
