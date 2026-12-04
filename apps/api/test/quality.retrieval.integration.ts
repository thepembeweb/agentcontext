import { randomUUID } from "node:crypto";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { applyMigrations,AtlasSearch,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { apiContract } from "@agentcontext/contracts";
import { openDurableIam } from "../src/durable-iam";
import { bootstrap,options } from "./iam-fixture";
import { client,knowledgeConformance } from "./knowledge-conformance";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

describe.sequential("labelled retrieval across two collections and restricted ancestry",() => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  let runtime: MongoInfrastructure;
  let legacy: Awaited<ReturnType<typeof openDurableIam>>;
  let production: typeof legacy;
  let call: ReturnType<typeof client>, baseline: typeof call;
  let journey: Awaited<ReturnType<typeof knowledgeConformance>>;
  let datasetId: string;
  const publications: Record<string,string>[] = [];
  const denied: string[] = [];
  let sourceDerived: string,privateDoc: string;
  const issued: string[] = [];
  const sequence = new Map<string,number>();
  const ids = { next(prefix: string) {
    const ordinal = (sequence.get(prefix) ?? 0)+1;
    sequence.set(prefix,ordinal);
    return prefix+"-quality-"+ordinal;
  } };

  beforeAll(async () => {
    runtime = await MongoInfrastructure.open(config);
    await applyMigrations(runtime,options.clock);
    await new AtlasSearch(runtime.db).provision();
    await bootstrap(runtime);
    legacy = await openDurableIam(config,{ ...options,ids,knowledge: {} });
    journey = await knowledgeConformance(legacy.app);
    baseline = client(legacy.app,journey.headers);
    const providers = fixtureProviders();
    const fixtureVoyage = providers.voyage;
    providers.voyage = { async rank(query,texts,signal) {
      issued.push(...texts);
      return fixtureVoyage.rank(query,texts,signal);
    } };
    production = await openDurableIam(config,{ ...options,ids,knowledge: { productionRetrieval: providers } });
    call = client(production.app,journey.headers);
  },60000);

  afterAll(async () => {
    try { await production?.close(); await legacy?.close(); } finally {
      if (runtime?.db.databaseName === config.database) await runtime.db.dropDatabase();
      await runtime?.close();
    }
  });

  it("publishes conflicting revisions, a distractor, and evidence subject to two different restrictions",async () => {
    const p = journey.p;
    async function publish(documentId: string,revisionId: string) {
      const review = apiContract.submitPublicationReview.responses[201].parse(await baseline("submitPublicationReview",{ ...p,documentId },
        { expectedRevisionId: revisionId },201)).data;
      const rp = { ...p,reviewId: review.id };
      await baseline("approvePublicationReview",rp,{ expectedVersion: review.version });
      await baseline("publishReview",rp,{ expectedVersion: review.version+1 });
    }
    const col = apiContract.createCollection.responses[201].parse(await baseline("createCollection",p,{ name: "Service manuals",description: "",tags: [] },201)).data;
    const create = async (slug: string,markdown: string) => apiContract.createDocument.responses[201].parse(await baseline("createDocument",p,
      { collectionId: col.id,title: slug,slug,markdown,description: "",tags: [],changeSummary: "Synthetic corpus" },201)).data;
    const old = await create("restoration","The replica restoration deadline is sixty minutes.");
    await publish(old.id,old.currentDraftRevisionId!);
    const replacement = apiContract.saveDocument.responses[200].parse(await baseline("saveDocument",{ ...p,documentId: old.id },
      { title: old.title,slug: old.slug,markdown: "The replica restoration deadline is twenty minutes.",description: "",tags: [],
        changeSummary: "Revised recovery target",expectedRevisionId: old.currentDraftRevisionId })).data;
    await publish(old.id,replacement.currentDraftRevisionId!);
    const distractor = await create("receipt-journal","A stationery receipt journal records the delivery of paper notebooks.");
    await publish(distractor.id,distractor.currentDraftRevisionId!);
    const restricted = await create("sealed","CLASSIFIED-SYNTHETIC pinwheel protocol");
    privateDoc = restricted.id;
    await publish(privateDoc,restricted.currentDraftRevisionId!);
    const derived = await runtime.db.collection("knowledge_documents").findOne({ workspaceId: p.id,"value.slug": "journal-evidence" });
    sourceDerived = String(derived!.id);
    await publish(sourceDerived,String(derived!.value.currentDraftRevisionId));
    denied.push(privateDoc,sourceDerived);
    for (const pub of await runtime.db.collection("knowledge_publications").find({ workspaceId: p.id,"value.status": "published" }).toArray())
      publications.push({ ...p,documentId: String(pub.value.documentId),publicationId: String(pub.id) });
    expect(publications).toHaveLength(5);
    const cases: [string,string | null,string | null][] = [
      ["journal event order",journey.document.documentId,journey.cp.revisionId],
      ["in what sequence are events saved",journey.document.documentId,journey.cp.revisionId],
      ["replica restoration deadline",old.id,replacement.currentDraftRevisionId],
      ["time allowed to recover a copy",old.id,replacement.currentDraftRevisionId],
      ["paper notebooks",distractor.id,distractor.currentDraftRevisionId],["pinwheel",null,null],["bananas",null,null]
    ];
    datasetId = apiContract.createEvaluationDataset.responses[201].parse(await baseline("createEvaluationDataset",p,{
      name: "Recovery and journal evidence",description: "Keywords, synonyms, paraphrases, competing revisions and forbidden evidence",
      cases: cases.map(([query,documentId,revision]) => ({ query,principalId: "user-fixture",expectedEvidenceAvailability: documentId ? "available" : "unavailable",
        expectedCitationRevisionIds: revision ? [revision] : [],relevanceLabels: documentId ? [{ documentId,chunkId: null,relevance: 3 }] : [] })) },201)).data.id;
  },60000);

  it("indexes the full corpus before restricting a document and the originating source",async () => {
    for (const params of publications) {
      await expect.poll(async () => {
        try { await call("retryPublicationIndexing",params,{}); return true; } catch { return false; }
      },{ timeout: 30000,interval: 300 }).toBe(true);
    }
    for (const [resourceType,resourceId] of [["knowledge-document",privateDoc],["knowledge-source",journey.sp.sourceId]]) {
      await baseline("createResourceGrant",journey.p,{ subjectType: "user",subjectId: "user-fixture",resourceType,resourceId,
        actions: ["knowledge:read"],effect: "deny",expiresAt: null },201);
    }
    expect(await runtime.db.collection("retrieval_active").countDocuments({})).toBe(5);
  },60000);

  for (const [engine,strategy,rerank] of [["deterministic","lexical",false],["atlas","lexical",false],["atlas","vector",false],
    ["atlas","hybrid",false],["atlas","hybrid",true]] as const) {
    it("evaluates "+engine+" "+strategy+" rerank="+rerank,async () => {
      const evaluate = engine === "atlas" ? call : baseline;
      const run = apiContract.runEvaluation.responses[201].parse(await evaluate("runEvaluation",journey.p,{
        datasetId,datasetVersion: 1,strategy,rerank,topK: 2 },201)).data;
      expect(run.results).toHaveLength(7);
      if (engine === "atlas") {
        expect(run.retrievalConfiguration.corpus).toHaveLength(3);
        for (const doc of run.retrievalConfiguration.corpus!) expect(denied).not.toContain(doc.documentId);
        for (const result of run.results) for (const hit of result.retrieved!) expect(denied).not.toContain(hit.documentId);
      }
      expect(issued.some(text => text.includes("CLASSIFIED-SYNTHETIC") || text.includes("Delivery must preserve"))).toBe(false);
      console.info("M6.7 seven-case corpus",engine,strategy,rerank,JSON.stringify({ datasetId,datasetVersion: run.datasetVersion,metrics: run.aggregateMetrics,
        accounting: run.retrievalConfiguration.production,failures: run.results.map(r => r.failureCategory) }));
    },60000);
  }

  it("withholds recorded results and metrics after a new denial on a corpus member",async () => {
    const list = async () => apiContract.listEvaluationRuns.responses[200].parse(await call("listEvaluationRuns",journey.p)).data;
    expect((await list()).some(run => run.datasetId === datasetId)).toBe(true);
    await baseline("createResourceGrant",journey.p,{ subjectType: "user",subjectId: "user-fixture",resourceType: "knowledge-document",
      resourceId: journey.document.documentId,actions: ["knowledge:read"],effect: "deny",expiresAt: null },201);
    expect((await list()).some(run => run.datasetId === datasetId)).toBe(false);
  },15000);
});
