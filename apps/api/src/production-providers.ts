import { createEmbeddingProvider,environmentCredential } from "@agentcontext/adapters-openai";
import { embeddingProfiles,type RetrievalTier } from "@agentcontext/domain";
import type { RetrievalDistribution } from "@agentcontext/ports";
import type { ProductionRetrievalOptions } from "./durable-knowledge";
import { createVoyageReranker } from "./voyage-reranker";

export function productionProviders(distribution: RetrievalDistribution,defaultTier: RetrievalTier,
  embedding: keyof typeof embeddingProfiles = "native",allowProfileMigration = false): ProductionRetrievalOptions {
  const supportedEmbeddings = (["native","compact"] as const).map(key => createEmbeddingProvider(environmentCredential,globalThis.fetch,key));
  return { defaultTier,distribution,allowProfileMigration,supportedEmbeddings,embedding: supportedEmbeddings.find(p => p.configuration === embeddingProfiles[embedding])!,
    voyage: createVoyageReranker(() => process.env.VOYAGE_API_KEY) };
}
