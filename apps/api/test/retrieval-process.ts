import { openDurableIam } from "../src/durable-iam";
import { chunkingV1 } from "@agentcontext/domain";
import { MongoRetrieval } from "@agentcontext/adapters-mongodb";
import { actor,clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

const providers = fixtureProviders();
if (process.argv[3] === "interrupt" || process.argv[3] === "resume") {
  providers.chunking = { ...chunkingV1,version: "fixture-four-bytes-v1",maximum: 4,target: 4,overlap: 0 };
}
if (process.argv[3] === "interrupt") {
  const issue = MongoRetrieval.prototype.issue;
  let batches = 0;
  MongoRetrieval.prototype.issue = async function(...args) {
    if (args[1] === "document-embedding" && ++batches === 2) {
      process.send?.("batch-persisted");
      await new Promise<void>(() => {});
    }
    return issue.apply(this,args);
  };
}
const host = await openDurableIam(localSearchSettings(process.argv[2] ?? ""),{ organisationId: actor.organisationId,clock,
  origin: "https://iam.example.test",knowledge: { productionRetrieval: providers } });
process.send?.(await host.app.listen({ host: "127.0.0.1",port: 0 }));
process.once("disconnect",() => { void host.close(); });
