import { chunkingV1,estimateMicroUsd,fuseRanks,retrievalDigest,retrievalLimits,retrievalProfiles,tokenBound,validVector,voyageV1,
  type KnowledgeDocument,type ProductionTiming,type RetrievalTier,type SearchHit } from "@agentcontext/domain";
import type { DistributionPurpose,EmbeddingProvider,GenerationMember,IdGenerator,RerankingProvider,SearchProvider } from "@agentcontext/ports";
import { toRetrievalResult,type RankedSearch,type RetrievalInput } from "./retrieval";
import { PlatformConflictError,PlatformInvalidInputError } from "./workspaces";

export interface ProductionRankingStore {
  pinProfile(tier: RetrievalTier): Promise<string>;
  pin(documents: readonly KnowledgeDocument[],publications: readonly string[]): Promise<GenerationMember[]>;
  permit(purpose: DistributionPurpose,documentId: string | null,revisionId: string | null): Promise<void>;
  issue(id: string,kind: Exclude<DistributionPurpose,"document-embedding">,profile: string,inputs: string[],reserved: number,generation: null): Promise<{ settle(tokens: number | null,success: boolean): Promise<void> }>;
}
export class ProductionRanker {
  constructor(private readonly deps: { store: ProductionRankingStore; embedding: EmbeddingProvider; voyage: RerankingProvider;
    resolve?: (vector: boolean) => Promise<{ embedding: EmbeddingProvider; version: string; search: SearchProvider; chunking: string }>;
    search: SearchProvider; ids: IdGenerator; defaultTier: RetrievalTier; monotonic: () => number; disclose: () => Promise<void>;
    narrow: (deadline: number | null) => void; remainingAuthorityMs: () => number; organisationId: string; workspaceId: string; chunking?: string }) {}

  async rank(documents: readonly KnowledgeDocument[],publications: readonly string[],input: RetrievalInput,
    current: () => Promise<void>,started: number): Promise<RankedSearch> {
    input = { ...input };
    documents = structuredClone(documents);
    publications = [...publications];
    const serving = await this.deps.resolve?.(input.strategy !== "lexical");
    const d = { ...this.deps,...serving }, { store } = d, tier = input.profile ?? d.defaultTier, profile = retrievalProfiles[tier];
    const rerank = input.rerank ?? (profile.rerank > 0 && input.strategy === "hybrid");
    if (!input.query.trim() || tokenBound(input.query) > retrievalLimits.queryBytes || !Number.isSafeInteger(input.topK) ||
        input.topK < 1 || input.topK > profile.topK || (rerank && !profile.rerank)) throw new PlatformInvalidInputError("Retrieval profile limit exceeded");
    const timing: ProductionTiming = { lexicalMs: 0,embeddingMs: 0,vectorMs: 0,fusionMs: 0,rerankMs: 0,revalidationMs: 0 };
    async function measure<T>(stage: keyof ProductionTiming,work: () => Promise<T>) {
      const start = d.monotonic();
      try { return await work(); } finally { timing[stage] += Math.max(0,Math.round(d.monotonic()-start)); }
    }
    const revalidate = () => measure("revalidationMs",current);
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
      permit: () => Promise<void>,invoke: (signal: AbortSignal) => Promise<T>) {
      const rate = kind === "rerank" ? voyageV1.microUsdPerMillion : d.embedding.configuration.microUsdPerMillion;
      const exposure = estimateMicroUsd(bound,rate);
      if (reserved+exposure > profile.microUsd) throw new PlatformConflictError("Retrieval provider budget exhausted");
      remaining();
      await permit();
      const id = d.ids.next("retrieval-operation");
      const attempt = await store.issue(id,kind,kind === "rerank" ? voyageV1.version : d.embedding.configuration.version,
        await Promise.all(texts.map(retrievalDigest)),exposure,null);
      reserved += exposure;
      requests++;
      let tokens: number | null = 0;
      try {
        await permit();
        await d.disclose();
        const signal = AbortSignal.timeout(remaining());
        tokens = null;
        const result = await invoke(signal);
        tokens = result.tokens;
        await attempt.settle(tokens,true);
        estimated = estimated === null || tokens === null ? null : estimated+estimateMicroUsd(tokens,rate);
        remaining();
        return result;
      } catch (error) { await attempt.settle(tokens,false); throw error; }
    }
    await revalidate();
    let lex: SearchHit[] = [], vec: SearchHit[] = [];
    if (members.length && input.strategy !== "vector") lex = await measure("lexicalMs",() => d.search.lexical(scope,input.query,profile.lexical,remaining()));
    if (members.length && input.strategy !== "lexical") {
      const response = await paid("query-embedding",[input.query],tokenBound(input.query),() => store.permit("query-embedding",null,null),
        signal => measure("embeddingMs",() => d.embedding.embed([input.query],signal)));
      if (response.vectors.length !== 1 || !validVector(response.vectors[0],d.embedding.configuration.dimensions)) throw new PlatformConflictError("Invalid query vector");
      const vector = response.vectors[0];
      vec = await measure("vectorMs",() => d.search.vector(scope,vector,profile.vector,remaining()));
    }
    const fusionStart = d.monotonic();
    const ranked = fuseRanks(lex,vec);
    timing.fusionMs = Math.max(0,Math.round(d.monotonic()-fusionStart));
    for (const hit of ranked) if (canonical.get(hit.chunkId)?.generationId !== hit.generationId)
      throw new PlatformConflictError("Search generation changed");
    let order = ranked.map(hit => ({ hit,score: null as number | null }));
    if (rerank && order.length) {
      const pool = ranked.slice(0,profile.rerank);
      const chunks = pool.map(hit => canonical.get(hit.chunkId)!.chunk);
      await revalidate();
      const permit = async () => {
        for (const chunk of chunks) await store.permit("rerank",chunk.documentId,chunk.revisionId);
      };
      const texts = chunks.map(chunk => chunk.content);
      const response = await paid("rerank",[input.query,...texts],texts.reduce((n,t) => n+tokenBound(t)+tokenBound(input.query),0),permit,
        signal => measure("rerankMs",() => d.voyage.rank(input.query,texts,signal)));
      if (response.order.length !== pool.length || new Set(response.order.map(v => v.index)).size !== pool.length ||
          response.order.some(v => !Number.isSafeInteger(v.index) || !pool[v.index] || !Number.isFinite(v.score)))
        throw new PlatformConflictError("Invalid reranking response");
      order = response.order.map(({ index,score }) => ({ hit: pool[index]!,score }));
    }
    await revalidate();
    await d.disclose();
    remaining();
    const results = order.slice(0,input.topK).map(({ hit,score },i) => toRetrievalResult(canonical.get(hit.chunkId)!.chunk,
      hit.lexical,hit.vector,input.strategy === "hybrid" ? hit.fusion : null,score,i+1));
    return { results,authorizedDocumentCount: documents.length,eligibleChunkCount: members.length,matchedChunkCount: ranked.length,corpus,
      production: { profile: version,chunking: d.chunking ?? chunkingV1.version,embedding: serving?.version ?? d.embedding.configuration.version,
        fusion: input.strategy === "hybrid" ? "rrf-v1" : null,reranker: rerank && order.length ? voyageV1.version : null,
        corpusDigest,timing,elapsedMs: Math.ceil(d.monotonic()-started),reservedMicroUsd: reserved,estimatedMicroUsd: estimated,requests } };
  }
  now() { return this.deps.monotonic(); }
  narrow(deadline: number | null) { this.deps.narrow(deadline); }
  async activeChunks(documents: readonly KnowledgeDocument[],publications: readonly string[]) {
    return new Set((await this.deps.store.pin(documents,publications)).map(m => m.chunk.id));
  }
}
