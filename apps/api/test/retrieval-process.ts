import { openDurableIam } from "../src/durable-iam";
import { chunkingV1 } from "@agentcontext/domain";
import { actor,clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

const providers = fixtureProviders(process.argv[3] === "embedding" ? "compact" : "native");
if (process.argv[3] === "chunking") providers.chunking = { ...chunkingV1,version: "narrow-markdown-v1",target: 100,maximum: 200,overlap: 16 };
if (["interrupt","resume","after-issue"].includes(process.argv[3] ?? "")) {
  providers.chunking = { ...chunkingV1,version: "fixture-four-bytes-v1",maximum: 4,target: 4,overlap: 0 };
}
if (process.argv[3] === "interrupt") {
  let checks = 0;
  providers.distribution = { async permits(gate) {
    if (gate.purpose === "document-embedding" && ++checks === 4) {
      process.send?.("batch-persisted");
      await new Promise<void>(() => {});
    }
    return true;
  } };
}
if (process.argv[3] === "after-issue") {
  const embedding = providers.embedding;
  let entries = 0;
  providers.embedding = { configuration: embedding.configuration,async embed(inputs,signal) {
    if (++entries === 2) {
      process.send?.("second-issued");
      await new Promise<void>(resolve => process.once("message",() => resolve()));
    }
    return embedding.embed(inputs,signal);
  } };
}
const host = await openDurableIam(localSearchSettings(process.argv[2] ?? ""),{ organisationId: actor.organisationId,clock,
  origin: "https://iam.example.test",knowledge: { productionRetrieval: providers } });
process.send?.(await host.app.listen({ host: "127.0.0.1",port: 0 }));
process.once("disconnect",() => { void host.close(); });
