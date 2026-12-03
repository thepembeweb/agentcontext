import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { applyMigrations,AtlasSearch,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { bootstrap,options } from "./iam-fixture";
import { knowledgeConformance } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";
import { localSearchSettings } from "./retrieval-fixture";

async function processor(database: string,mode: "interrupt" | "resume") {
  const child = fork(new URL("./retrieval-process.ts",import.meta.url),[database,mode],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  const address = await Promise.race([once(child,"message").then(([m]) => String(m)),exit.then(() => { throw new Error("Processor failed to start"); })]);
  return { child,exit,address };
}

it("recovers a killed processor without replaying its settled first batch or replacing evidence early",async () => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  const runtime = await MongoInfrastructure.open(config);
  try {
    await applyMigrations(runtime,options.clock);
    const search = new AtlasSearch(runtime.db);
    await search.provision();
    await bootstrap(runtime);
    const host = await openDurableIam(config,{ ...options,knowledge: {} });
    const j = await knowledgeConformance(host.app).finally(() => host.close());
    const publication = await runtime.db.collection("knowledge_publications").findOne({ "value.documentId": j.document.documentId });
    const path = apiContract.retryPublicationIndexing.path.replace(":id",j.p.id).replace(":documentId",j.document.documentId)
      .replace(":publicationId",String(publication!.id));
    const retry = (address: string) => fetch(address+path,{ method: "POST",headers: { ...j.headers,"content-type": "application/json" },body: "{}" });
    const first = await processor(config.database,"interrupt");
    const parked = once(first.child,"message").then(([message]) => message as unknown);
    const interrupted = retry(first.address).catch(() => null);
    try {
      expect(await Promise.race([parked,interrupted.then(() => "not parked")])).toBe("batch-persisted");
      expect(await runtime.db.collection("retrieval_projections").countDocuments({})).toBe(8);
      expect(await runtime.db.collection("retrieval_operations").countDocuments({ state: "settled" })).toBe(1);
      expect(await runtime.db.collection("retrieval_active").countDocuments({})).toBe(0);
    } finally { first.child.kill(); await first.exit; await interrupted; }
    const receipt = await runtime.db.collection("retrieval_operations").findOne({});
    const second = await processor(config.database,"resume");
    try {
      await expect.poll(async () => (await retry(second.address)).status,{ timeout: 30000,interval: 500 }).toBe(200);
      expect(await runtime.db.collection("retrieval_operations").findOne({ id: receipt!.id })).toEqual(receipt);
      expect(await runtime.db.collection("retrieval_operations").countDocuments({ state: "settled" })).toBe(2);
      const active = await runtime.db.collection("retrieval_generations").findOne({ status: "active" });
      expect(await runtime.db.collection("retrieval_projections").countDocuments({ generationId: active!.id })).toBe(active!.manifest.length);
      expect(await runtime.db.collection("knowledge_chunks").countDocuments({})).toBe(2);
    } finally { second.child.disconnect(); await second.exit; }
  } finally { if (runtime.db.databaseName === config.database) await runtime.db.dropDatabase(); await runtime.close(); }
},90000);
