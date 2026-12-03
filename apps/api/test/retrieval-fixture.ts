import type { ProductionRetrievalOptions } from "../src/durable-knowledge";
import type { EmbeddingProvider } from "@agentcontext/ports";
import { embeddingProfiles,tokenBound } from "@agentcontext/domain";

export function localSearchSettings(database: string) {
  if (!/^ac_m67_test_[a-f0-9]{32}$/u.test(database)) throw new Error("Invalid disposable search database");
  return { uri: "mongodb://127.0.0.1:27767/?directConnection=true",database,environment: "test" as const };
}
// Provider fixtures exist only in tests. Search queries execute against Atlas Local.
export function fixtureProviders(profile: keyof typeof embeddingProfiles = "native"): ProductionRetrievalOptions {
  const supportedEmbeddings: EmbeddingProvider[] = Object.values(embeddingProfiles).map(configuration => ({
    configuration,embed: async texts => ({ vectors: texts.map(() => [1,...Array<number>(configuration.dimensions-1).fill(0)]),tokens: texts.reduce((n,text) => n+Math.min(8,tokenBound(text)),0) }) }));
  return { defaultTier: "balanced",distribution: { permits: async () => true },allowProfileMigration: true,supportedEmbeddings,
    embedding: supportedEmbeddings.find(p => p.configuration.version === embeddingProfiles[profile].version)!,
    voyage: { rank: async (_query,docs) => ({ order: docs.map((_,index) => ({ index,score: 1/(index+1) })),tokens: docs.length*10 }) } };
}
