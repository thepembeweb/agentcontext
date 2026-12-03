import { chunkingV1,estimateMicroUsd,fuseRanks,retrievalDigest,retrievalLimits,retrievalProfiles,tokenBound,validVector,voyageV1,
  type KnowledgeDocument,type RetrievalTier,type SearchHit } from "@agentcontext/domain";
import type { DistributionPurpose,EmbeddingProvider,GenerationMember,IdGenerator,RerankingProvider,SearchProvider } from "@agentcontext/ports";
import { toRetrievalResult,type RankedSearch,type RetrievalInput } from "./retrieval";
import { PlatformConflictError,PlatformInvalidInputError } from "./workspaces";

export interface ProductionRankingStore {
  pinProfile(tier: RetrievalTier): Promise<string>;
  pin(documents: readonly KnowledgeDocument[],publications: readonly string[]): Promise<GenerationMember[]>;
  permit(purpose: DistributionPurpose,documentId: string | null,revisionId: string | null): Promise<void>;
  issue(id: string,kind: DistributionPurpose,profile: string,inputs: string[],reserved: number,generation: null): Promise<void>;
  settle(id: string,tokens: number | null,success: boolean): Promise<void>;
}
export class ProductionRanker {
  constructor(private readonly deps: { store: ProductionRankingStore; embedding: EmbeddingProvider; voyage: RerankingProvider;
    search: SearchProvider; ids: IdGenerator; defaultTier: RetrievalTier; monotonic: () => number; disclose: () => Promise<void>;
    narrow: (deadline: number | null) => void; remainingAuthorityMs: () => number; organisationId: string; workspaceId: string; chunking?: string }) {}

  async rank(documents: readonly KnowledgeDocument[],publications: readonly string[],input: RetrievalInput,
    current: () => Promise<void>,started: number): Promise<RankedSearch> {
    const d = this.deps, { store } = d, tier = input.profile ?? d.defaultTier, profile = retrievalProfiles[tier];
    const rerank = input.rerank ?? (profile.rerank > 0 && input.strategy === "hybrid");
    if (!input.query.trim() || tokenBound(input.query) > retrievalLimits.queryBytes || !Number.isSafeInteger(input.topK) ||
        input.topK < 1 || input.topK > profile.topK || (rerank && !profile.rerank)) throw new PlatformInvalidInputError("Retrieval profile limit exceeded");
    const remaining = () => {
      const ms = Math.floor(Math.min(profile.latencyMs-(d.monotonic()-started),d.remainingAuthorityMs(),retrievalLimits.timeoutMs));
      if (!(ms > 0)) throw new PlatformConflictError("Retrieval deadline exceeded");
      return ms;
    };
    remaining();
    const version = await store.pinProfile(tier);
    const members = await store.pin(documents,publications);
    const scope = { organisationId: d.organisationId,workspaceId: d.workspaceId,
      members: members.map(({ generationId,chunk }) => ({ generationId,chunkId: chunk.id,collectionId: chunk.collectionId,documentId: chunk.documentId,
        revisionId: chunk.revisionId,publicationId: chunk.publicationId,contentHash: chunk.contentHash })) };
    const canonical = new Map(members.map(m => [m.chunk.id,m]));
    const corpus = [...new Map(members.map(({ generationId,chunk }) => [generationId,{ generationId,documentId: chunk.documentId,
      revisionId: chunk.revisionId,publicationId: chunk.publicationId }])).values()].sort((a,b) => a.generationId.localeCompare(b.generationId));
    const corpusDigest = await retrievalDigest(JSON.stringify(corpus));
    let reserved = 0, estimated: number | null = 0, requests = 0;
    async function paid<T extends { tokens: number | null }>(kind: "query-embedding" | "rerank",texts: string[],bound: number,
      invoke: (signal: AbortSignal) => Promise<T>) {
      const exposure = estimateMicroUsd(bound);
      if (reserved+exposure > profile.microUsd) throw new PlatformConflictError("Retrieval provider budget exhausted");
      remaining();
      const id = d.ids.next("retrieval-operation");
      await store.issue(id,kind,kind === "rerank" ? voyageV1.version : d.embedding.configuration.version,
        await Promise.all(texts.map(retrievalDigest)),exposure,null);
      reserved += exposure;
      requests++;
      let tokens: number | null = null;
      try {
        await d.disclose();
        const result = await invoke(AbortSignal.timeout(remaining()));
        tokens = result.tokens;
        await store.settle(id,tokens,true);
        estimated = estimated === null || tokens === null ? null : estimated+estimateMicroUsd(tokens);
        remaining();
        return result;
      } catch (error) { await store.settle(id,tokens,false); throw error; }
    }
    await current();
    let lex: SearchHit[] = [], vec: SearchHit[] = [];
    if (members.length && input.strategy !== "vector") lex = await d.search.lexical(scope,input.query,profile.lexical,remaining());
    if (members.length && input.strategy !== "lexical") {
      await store.permit("query-embedding",null,null);
      const response = await paid("query-embedding",[input.query],tokenBound(input.query),signal => d.embedding.embed([input.query],signal));
      if (response.vectors.length !== 1 || !validVector(response.vectors[0],d.embedding.configuration.dimensions)) throw new PlatformConflictError("Invalid query vector");
      vec = await d.search.vector(scope,response.vectors[0],profile.vector,remaining());
    }
    const ranked = fuseRanks(lex,vec);
    for (const hit of ranked) if (canonical.get(hit.chunkId)?.generationId !== hit.generationId)
      throw new PlatformConflictError("Search generation changed");
    let order = ranked.map(hit => ({ hit,score: null as number | null }));
    if (rerank && order.length) {
      const pool = ranked.slice(0,profile.rerank);
      const chunks = pool.map(hit => canonical.get(hit.chunkId)!.chunk);
      await current();
      for (const chunk of chunks) await store.permit("rerank",chunk.documentId,chunk.revisionId);
      const texts = chunks.map(chunk => chunk.content);
      const response = await paid("rerank",texts,texts.reduce((n,t) => n+tokenBound(t)+tokenBound(input.query),0),
        signal => d.voyage.rank(input.query,texts,signal));
      if (response.order.length !== pool.length || new Set(response.order.map(v => v.index)).size !== pool.length ||
          response.order.some(v => !Number.isSafeInteger(v.index) || !pool[v.index] || !Number.isFinite(v.score)))
        throw new PlatformConflictError("Invalid reranking response");
      order = response.order.map(({ index,score }) => ({ hit: pool[index]!,score }));
    }
    await current();
    await d.disclose();
    remaining();
    const results = order.slice(0,input.topK).map(({ hit,score },i) => toRetrievalResult(canonical.get(hit.chunkId)!.chunk,
      hit.lexical,hit.vector,input.strategy === "hybrid" ? hit.fusion : null,score,i+1));
    return { results,authorizedDocumentCount: documents.length,eligibleChunkCount: members.length,matchedChunkCount: ranked.length,corpus,
      production: { profile: version,chunking: d.chunking ?? chunkingV1.version,embedding: d.embedding.configuration.version,
        fusion: input.strategy === "hybrid" ? "rrf-v1" : null,reranker: rerank && order.length ? voyageV1.version : null,
        corpusDigest,elapsedMs: Math.ceil(d.monotonic()-started),reservedMicroUsd: reserved,estimatedMicroUsd: estimated,requests } };
  }
  now() { return this.deps.monotonic(); }
  narrow(deadline: number | null) { this.deps.narrow(deadline); }
  async activeChunks(documents: readonly KnowledgeDocument[],publications: readonly string[]) {
    return new Set((await this.deps.store.pin(documents,publications)).map(m => m.chunk.id));
  }
}
