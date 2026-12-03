import type { EmbeddingConfiguration,KnowledgeChunk, SearchHit } from "@agentcontext/domain";

export interface EmbeddingProvider {
  readonly configuration: EmbeddingConfiguration;
  embed(texts: readonly string[], signal: AbortSignal): Promise<{ vectors: number[][]; tokens: number | null }>;
}
export interface RerankingProvider {
  rank(query: string, documents: readonly string[], signal: AbortSignal): Promise<{
    order: { index: number; score: number }[]; tokens: number | null
  }>;
}
export interface SearchScope {
  organisationId: string; workspaceId: string;
  members: readonly { generationId: string; chunkId: string; collectionId: string; documentId: string; revisionId: string; publicationId: string; contentHash: string }[];
}
export interface SearchProvider {
  lexical(scope: SearchScope, query: string, limit: number, timeoutMs: number): Promise<SearchHit[]>;
  vector(scope: SearchScope, vector: number[], limit: number, timeoutMs: number): Promise<SearchHit[]>;
}
export type DistributionPurpose = "document-embedding" | "query-embedding" | "rerank";
export interface RetrievalDistribution {
  /** Trusted server policy for the exact principal, provider purpose and canonical revision. */
  permits(input: Readonly<{ organisationId: string; workspaceId: string; principalId: string;
    purpose: DistributionPurpose; documentId: string | null; revisionId: string | null }>): Promise<boolean>;
}
export interface GenerationMember { generationId: string; chunk: KnowledgeChunk }
