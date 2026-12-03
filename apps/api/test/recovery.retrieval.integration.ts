import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { chunkingV1 } from "@agentcontext/domain";
import { credentials,login } from "./iam-conformance";
import { apiContract } from "@agentcontext/contracts";
import { applyMigrations,AtlasSearch,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { bootstrap,latch,options } from "./iam-fixture";
import { client,knowledgeConformance } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

async function processor(database: string,mode: "interrupt" | "resume" | "after-issue") {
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

for (const outcome of ["killed","late-response","exhausted"] as const) it("recovers an issued batch across principals: "+outcome,async () => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  const runtime = await MongoInfrastructure.open(config);
  const hosts: Awaited<ReturnType<typeof openDurableIam>>[] = [];
  let worker: Awaited<ReturnType<typeof processor>> | undefined;
  const releaseResponse = latch();
  try {
    await applyMigrations(runtime,options.clock);
    await new AtlasSearch(runtime.db).provision();
    await bootstrap(runtime);
    let now = options.clock.now().getTime();
    const settings = { ...options,clock: { now: () => new Date(now) } };
    const host = await openDurableIam(config,{ ...settings,knowledge: {} }); hosts.push(host);
    const j = await knowledgeConformance(host.app);
    const owner = client(host.app,j.headers);
    const account = apiContract.addMember.responses[201].parse(await owner("addMember",j.p,{ email: "recovery@example.test",role: "owner" },201)).data;
    const temp = await login(host.app,account.user.email,account.temporaryPassword!);
    const rotated = await host.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temp,
      payload: { currentPassword: account.temporaryPassword,newPassword: "Synthetic-recovery-password" } });
    const next = credentials(rotated);
    const pub = await runtime.db.collection("knowledge_publications").findOne({ "value.documentId": j.document.documentId });
    const path = apiContract.retryPublicationIndexing.path.replace(":id",j.p.id).replace(":documentId",j.document.documentId).replace(":publicationId",String(pub!.id));
    const active = runtime.db.collection("retrieval_active");
    if (outcome === "late-response") {
      const serving = await openDurableIam(config,{ ...settings,knowledge: { productionRetrieval: fixtureProviders() } }); hosts.push(serving);
      await expect.poll(async () => (await serving.app.inject({ method: "POST",url: path,headers: j.headers,payload: {} })).statusCode,
        { timeout: 15000,interval: 300 }).toBe(200);
    }
    const oldPointer = await active.findOne({});
    const first = worker = await processor(config.database,"after-issue");
    const parked = once(first.child,"message").then(([m]) => m as unknown);
    const pending = fetch(first.address+path,{ method: "POST",headers: { ...j.headers,"content-type": "application/json" },body: "{}" }).catch(() => null);
    expect(await Promise.race([parked,pending.then(() => "not issued")])).toBe("second-issued");
    if (outcome !== "late-response") { first.child.kill(); await first.exit; await pending; }
    const ops = runtime.db.collection("retrieval_operations");
    const issued = await ops.findOne({ state: "issued" });
    expect(issued?.principalId).toBe("user-fixture");
    const providers = fixtureProviders();
    providers.chunking = { ...chunkingV1,version: "fixture-four-bytes-v1",maximum: 4,target: 4,overlap: 0 };
    providers.retryUncertain = true;
    let dispatched = 0;
    const transport = providers.embedding;
    let allow = true;
    providers.distribution = { permits: async () => allow };
    const entered = latch();
    providers.embedding = { ...transport,async embed(input,signal) {
      dispatched++; entered.release(); await releaseResponse.wait; return transport.embed(input,signal);
    } };
    const recovery = await openDurableIam(config,{ ...settings,knowledge: { productionRetrieval: providers } }); hosts.push(recovery);
    const attempt = () => recovery.app.inject({ method: "POST",url: path,headers: next,payload: {} }).then(r => r.statusCode);
    expect(await attempt()).toBe(409);
    expect(await ops.findOne({ id: issued!.id })).toEqual(issued);
    now += 10001;
    await owner("logout",{},{},204);
    allow = false;
    expect(await attempt()).toBe(409);
    expect(await ops.findOne({ id: issued!.id })).toEqual(issued);
    expect(dispatched).toBe(0);
    allow = true;
    const manager = client(host.app,next);
    const denial = apiContract.createResourceGrant.responses[201].parse(await manager("createResourceGrant",j.p,{ subjectType: "user",subjectId: account.user.id,
      resourceType: "knowledge-document",resourceId: j.document.documentId,actions: ["knowledge:publish"],effect: "deny",expiresAt: null },201)).data;
    expect([403,404]).toContain(await attempt());
    expect(await ops.findOne({ id: issued!.id })).toEqual(issued);
    expect(await active.findOne({})).toEqual(oldPointer);
    await manager("deleteResourceGrant",{ ...j.p,grantId: denial.id },undefined,204);
    // Reject the retry insert itself. The original classification and extra reservation must roll back together.
    await runtime.db.command({ collMod: "retrieval_operations",validator: { originalId: null } });
    try {
      expect(await attempt()).toBeGreaterThanOrEqual(400);
      expect(await ops.findOne({ id: issued!.id })).toEqual(issued);
      expect(await ops.countDocuments({ originalId: issued!.id })).toBe(0);
    } finally { await runtime.db.command({ collMod: "retrieval_operations",validator: {} }); }
    const recovering = attempt();
    expect(await Promise.race([entered.wait.then(() => "issued"),recovering])).toBe("issued");
    // A second, independently admitted request cannot consume a second retry.
    expect(await attempt()).toBe(409);
    if (outcome === "exhausted") {
      now += 10001;
      expect(await attempt()).toBe(409);
      expect(await ops.findOne({ originalId: issued!.id })).toMatchObject({ state: "unknown",tokens: null,recoveredBy: account.user.id });
    }
    releaseResponse.release();
    const afterLogout = await recovering;
    if (outcome === "late-response") {
      first.child.send("return-response");
      expect((await pending)?.status).toBeGreaterThanOrEqual(400);
      first.child.disconnect(); await first.exit;
    }
    const original = await ops.findOne({ id: issued!.id });
    console.info("Recovery evidence",JSON.stringify({ origin: issued!.principalId,recovery: account.user.id,issuedAt: issued!.issuedAt,
      generation: issued!.generationId,batch: issued!.id,reservation: issued!.reservedMicroUsd,afterLogout,state: original?.state,tokens: original?.tokens,dispatched }));
    expect(original?.state).toBe("unknown");
    expect(original?.principalId).toBe(issued!.principalId);
    expect(original?.recoveredBy).toBe(account.user.id);
    const retry = await ops.findOne({ originalId: issued!.id });
    expect(original?.tokens).toBe(outcome === "late-response" ? retry!.tokens : null);
    if (outcome === "late-response") expect(original?.tokens).toBeGreaterThan(0);
    expect(retry).toMatchObject({ principalId: account.user.id,inputs: issued!.inputs,profile: issued!.profile,reservedMicroUsd: issued!.reservedMicroUsd });
    expect(retry?.issueDigest).not.toBe(issued!.issueDigest);
    const projections = runtime.db.collection("retrieval_projections");
    expect(await projections.countDocuments({ operationId: issued!.id })).toBe(0);
    if (outcome === "exhausted") {
      expect(await attempt()).toBe(409);
      expect(await ops.countDocuments({ generationId: issued!.generationId })).toBe(3);
      expect(await projections.countDocuments({})).toBe(8);
      expect(dispatched).toBe(1);
      return;
    }
    await expect.poll(attempt,{ timeout: 15000,interval: 300 }).toBe(200);
    expect(await projections.countDocuments({ operationId: retry!.id })).toBe(issued!.inputs.length);
    if (oldPointer) expect(await runtime.db.collection("retrieval_generations").findOne({ id: oldPointer.generationId })).toMatchObject({ status: "retained" });
    expect(dispatched).toBe(1);
    expect(await ops.countDocuments({ generationId: issued!.generationId })).toBe(3);
    expect(await active.countDocuments({})).toBe(1);
    const evidence = await ops.find({ generationId: issued!.generationId },{ projection: { _id: 0,principalId: 1,recoveredBy: 1,
      originalId: 1,tokens: 1,state: 1,reservedMicroUsd: 1,estimatedMicroUsd: 1 } }).toArray();
    console.info("Completed recovery",outcome,JSON.stringify({ receipts: evidence,projections: await projections.countDocuments({ generationId: issued!.generationId }) }));
  } finally { releaseResponse.release(); if (worker?.child.connected) { worker.child.kill(); await worker.exit; } for (const host of hosts) await host.close(); await runtime.db.dropDatabase(); await runtime.close(); }
},90000);
