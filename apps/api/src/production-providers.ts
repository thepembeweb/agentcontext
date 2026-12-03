import { createEmbeddingProvider,environmentCredential } from "@agentcontext/adapters-openai";
import { embeddingProfiles,type RetrievalTier } from "@agentcontext/domain";
import type { RetrievalDistribution } from "@agentcontext/ports";
import type { ProductionRetrievalOptions } from "./durable-knowledge";
import { createVoyageReranker } from "./voyage-reranker";

export function productionProviders(distribution: RetrievalDistribution,defaultTier: RetrievalTier,
  embedding: keyof typeof embeddingProfiles = "native"): ProductionRetrievalOptions {
  return { defaultTier,distribution,embedding: createEmbeddingProvider(environmentCredential,globalThis.fetch,embedding),
    voyage: createVoyageReranker(() => process.env.VOYAGE_API_KEY) };
}
