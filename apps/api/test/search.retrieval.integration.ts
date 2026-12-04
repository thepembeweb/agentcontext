import { randomUUID } from "node:crypto";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { readKnowledgeTool } from "@agentcontext/application/execution";
import { knowledgeContext } from "@agentcontext/agent-framework";
import { KnowledgeSearchDto } from "@agentcontext/contracts/knowledge-assistant";
import { chunkingV1,embeddingProfiles } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { apiContract } from "@agentcontext/contracts";
import { applyMigrations,AtlasSearch,MongoInfrastructure,validateRecords } from "@agentcontext/adapters-mongodb";
import { bootstrap,options } from "./iam-fixture";
import { openDurableIam } from "../src/durable-iam";
import { client,knowledgeConformance } from "./knowledge-conformance";
import { inProcess } from "./knowledge-process-client";
import { verifyPopulatedCredentialUpgrade } from "../../../packages/adapters-mongodb/test/credential-upgrade-check";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

describe.sequential("production retrieval over an approved M6.3 publication",() => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  let runtime: MongoInfrastructure;
  let production: Awaited<ReturnType<typeof openDurableIam>>;
  let journey: Awaited<ReturnType<typeof knowledgeConformance>>;
  let params: Record<string,string>;
  let datasetId: string;
  let exact: typeof journey.citation;

  beforeAll(async () => {
    runtime = await MongoInfrastructure.open(config);
    await applyMigrations(runtime,options.clock);
    const search = new AtlasSearch(runtime.db);
    await search.provision();
    await bootstrap(runtime);
    const legacy = await openDurableIam(config,{ ...options,knowledge: {} });
    journey = await knowledgeConformance(legacy.app).catch(async e => { await legacy.close(); throw e; });
    const before = client(legacy.app,journey.headers);
    const docId = journey.document.documentId,revId = journey.cp.revisionId;
    const labels = [["journal",true],["sequence of events",true],["bananas",false]] as const;
    const dataset = await (async () => {
      try {
        const data = apiContract.createEvaluationDataset.responses[201].parse(await before("createEvaluationDataset",journey.p,{
          name: "Journal quality",description: "Exact term, paraphrase and an unanswerable question",cases: labels.map(([query,relevant]) => ({
            query,principalId: "user-fixture",expectedEvidenceAvailability: relevant ? "available" : "unavailable",
            expectedCitationRevisionIds: relevant ? [revId] : [],relevanceLabels: relevant ? [{ documentId: docId,chunkId: null,relevance: 3 }] : []
          })) },201)).data;
        const result = apiContract.runEvaluation.responses[201].parse(await before("runEvaluation",journey.p,
          { datasetId: data.id,datasetVersion: 1,strategy: "lexical",topK: 2 },201)).data;
        console.info("M6.7 deterministic baseline",JSON.stringify(result.aggregateMetrics));
        return data;
      } finally { await legacy.close(); }
    })();
    const row = await runtime.db.collection("knowledge_publications").findOne({ "value.documentId": journey.document.documentId });
    datasetId = dataset.id;
    params = { ...journey.document,publicationId: String(row!.id) };
    production = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: fixtureProviders() } });
  },90000);

  afterAll(async () => {
    try { await production?.close(); } finally {
      if (runtime?.db.databaseName === config.database) await runtime.db.dropDatabase();
      await runtime?.close();
    }
  });

  it("installs one complete searchable generation and preserves the original chunks",async () => {
    const call = client(production.app,journey.headers);
    await expect.poll(() => new AtlasSearch(runtime.db).ready(),{ timeout: 30000,interval: 500 }).toBe(true);
    // The asynchronous indexer can expose the committed projection after the first activation attempt.
    await expect.poll(async () => {
      try { await call("retryPublicationIndexing",params,{}); return "active"; }
      catch (error) { return String(error); }
    },{ timeout: 30000,interval: 500 }).toBe("active");
    await call("retryPublicationIndexing",params,{});
    for (const [name,count] of Object.entries({ retrieval_generations: 1,retrieval_chunks: 1,retrieval_projections: 1,
      retrieval_operations: 1,retrieval_active: 1,knowledge_chunks: 2 })) expect(await runtime.db.collection(name).countDocuments({}),name).toBe(count);
  },45000);

  for (const [strategy,rerank] of [["lexical",false],["vector",false],["hybrid",false],["hybrid",true]] as const) {
    it("evaluates "+strategy+(rerank ? " with Voyage reranking" : "")+" on the pinned synthetic corpus",async () => {
      const call = client(production.app,journey.headers);
      const input = { strategy,rerank,topK: 2,profile: "balanced" };
      const result = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",journey.p,{ ...input,query: "journal" }));
      expect(result.data).toHaveLength(1);
      expect(result.diagnostics.production?.reranker).toBe(rerank ? "voyage-lite-v1" : null);
      exact = result.data[0]!.citation;
      expect(exact.chunkId).not.toBe(journey.citation.chunkId);
      const run = apiContract.runEvaluation.responses[201].parse(await call("runEvaluation",journey.p,{ ...input,
        datasetId,datasetVersion: 1 },201)).data;
      expect(run.retrievalConfiguration.production?.corpusDigest).toBe(result.diagnostics.production?.corpusDigest);
      console.info("M6.7 synthetic evaluation",strategy,rerank,JSON.stringify({ metrics: run.aggregateMetrics,accounting: run.retrievalConfiguration.production }));
    },30000);
  }

  it("applies credential 007 twice over populated production retrieval and evaluation history",async () => {
    for (const name of ["retrieval_serving","retrieval_active","retrieval_generations","retrieval_chunks","retrieval_projections",
      "knowledge_documents","knowledge_revisions","knowledge_chunks","knowledge_runs","knowledge_results"]) {
      expect(await runtime.db.collection(name).countDocuments({}),name).toBeGreaterThan(0);
    }
    for (const kind of ["document-embedding","query-embedding","rerank"]) {
      expect(await runtime.db.collection("retrieval_operations").countDocuments({ kind,state: "settled" }),kind).toBeGreaterThan(0);
    }
    await verifyPopulatedCredentialUpgrade(runtime,localSearchSettings);
    const call = client(production.app,journey.headers);
    expect(apiContract.getCitation.responses[200].parse(await call("getCitation",journey.cp)).data).toEqual(journey.citation);
    expect(apiContract.getCitation.responses[200].parse(await call("getCitation",{ ...journey.cp,chunkId: exact.chunkId })).data).toEqual(exact);
  });

  it("delivers authorised production evidence to the Knowledge Assistant graph",async () => {
    const docId = journey.document.documentId,revId = journey.cp.revisionId;
    const retrieval = await production.assistantRetrieval(journey.headers.cookie.split("=")[1]!,journey.p.id);
    const execution = { organisationId: options.organisationId,principalId: "user-fixture",correlationId: "fixture",
      compositionSnapshot: { knowledgeScopes: [{ type: "document",workspaceId: journey.p.id,documentId: docId }] } } as unknown as ExecutionRecord;
    const args = { query: "journal",strategy: "hybrid",topK: 1,rerank: true };
    const tool = { kind: "search" as const,parameters: (input: Parameters<typeof KnowledgeSearchDto.parse>[0]) => KnowledgeSearchDto.parse(input) };
    const value = await readKnowledgeTool(retrieval,tool,execution,args);
    const graph = knowledgeContext([{ role: "user",text: "What order does the journal preserve?" },
      { role: "system",text: JSON.stringify({ maxSteps: 8,maxTools: 3 }) },
      { role: "assistant",toolCalls: [{ id: "lookup",modelCallId: "plan",tool: { id: "search-published",version: 3 },arguments: args }] },
      { role: "tool",toolCallId: "lookup",value }]);
    expect(graph.evidence[0]?.citation.revisionId).toBe(revId);
    expect(await readKnowledgeTool(retrieval,tool,{ ...execution,compositionSnapshot: { ...execution.compositionSnapshot,
      knowledgeScopes: [{ type: "document",workspaceId: journey.p.id,documentId: "unavailable" }] } },args)).toEqual({ hits: [] });
  },30000);

  it("resolves immutable current and historical citations in another process",async () => {
    expect(exact).toBeDefined();
    await inProcess(config.database,journey.headers,async call => {
      expect(apiContract.getCitation.responses[200].parse(await call("getCitation",journey.cp)).data).toEqual(journey.citation);
      expect(apiContract.getCitation.responses[200].parse(await call("getCitation",{ ...journey.cp,chunkId: exact.chunkId })).data).toEqual(exact);
      await call("retryPublicationIndexing",params,{});
      await call("listEvaluationRuns",journey.p);
    },"retrieval-process");
  },30000);

  it("prefilters foreign tenants and rejects stale projection content before reranking",async () => {
    const rows = runtime.db.collection("retrieval_projections");
    const member = await rows.findOne({});
    const { _id,...copy } = member!;
    const foreign = await rows.insertOne({ ...copy,organisationId: "other-tenant",content: "needle foreign knowledge",title: "needle" });
    const call = client(production.app,journey.headers);
    try {
      const scope = { ...journey.p };
      const result = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",scope,{ query: "needle",strategy: "lexical" }));
      expect(result.data).toEqual([]);
      const issued = await runtime.db.collection("retrieval_operations").countDocuments({ kind: "rerank" });
      await rows.updateOne({ _id },{ $set: { content: "journal tampered content" } });
      await call("searchKnowledge",scope,{ query: "journal",strategy: "lexical",rerank: true },409);
      expect(await runtime.db.collection("retrieval_operations").countDocuments({ kind: "rerank" })).toBe(issued);
    } finally {
      await rows.updateOne({ _id },{ $set: { content: copy.content } });
      await rows.deleteOne({ _id: foreign.insertedId });
    }
  },15000);

  it("protects the active pointer during a compact embedding profile migration",async () => {
    const compact = fixtureProviders("compact");
    const replacement = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: compact } });
    try {
      const call = client(replacement.app,journey.headers);
      const active = await runtime.db.collection("retrieval_active").findOne({});
      await call("retryPublicationIndexing",params,{},409);
      expect((await runtime.db.collection("retrieval_active").findOne({}))?.generationId).toBe(active!.generationId);
      const next = new AtlasSearch(runtime.db,embeddingProfiles.compact);
      await next.provision();
      await expect.poll(() => next.ready(),{ timeout: 60000,interval: 500 }).toBe(true);
      await expect.poll(async () => {
        const attempts = await Promise.allSettled([call("retryPublicationIndexing",params,{}),call("retryPublicationIndexing",params,{})]);
        return attempts.some(attempt => attempt.status === "fulfilled");
      },{ timeout: 30000,interval: 500 }).toBe(true);
      expect(await runtime.db.collection("retrieval_operations").countDocuments({ kind: "document-embedding",state: "settled" })).toBe(2);
      expect(await runtime.db.collection("retrieval_generations").countDocuments({ status: "retained" })).toBe(1);
      const migrated = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",journey.p,
        { query: "journal",strategy: "vector",topK: 1 }));
      expect(migrated.diagnostics.production?.embedding).toBe(embeddingProfiles.compact.version);
      expect(migrated.data[0]?.citation).toEqual(exact);
      expect(await runtime.db.collection("retrieval_chunks").countDocuments({})).toBe(1);
    } finally { await replacement.close(); }
    await validateRecords(runtime.db);
  },90000);

  it("preserves unknown-cost attempts, permits one separately reserved reissue and retains the active generation",async () => {
    const previous = await runtime.db.collection("retrieval_active").findOne({});
    const providers = fixtureProviders();
    providers.chunking = { ...chunkingV1,version: "fixture-unknown-v1" };
    let dispatches = 0;
    providers.embedding = { ...providers.embedding,async embed() { dispatches++; throw new Error("Synthetic response lost"); } };
    const attempt = async (retryUncertain: boolean) => {
      const host = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: { ...providers,retryUncertain } } });
      try {
        const route = apiContract.retryPublicationIndexing;
        return (await host.app.inject({ method: route.method,url: route.path.replace(/:(\w+)/gu,(_part,key: string) => params[key]!),
          headers: journey.headers,payload: {} })).statusCode;
      } finally { await host.close(); }
    };
    expect(await attempt(false)).toBeGreaterThanOrEqual(400);
    expect(await attempt(false)).toBe(409);
    expect(dispatches).toBe(1);
    expect(await attempt(true)).toBeGreaterThanOrEqual(400);
    expect(await attempt(true)).toBe(409);
    expect(dispatches).toBe(2);
    const candidate = await runtime.db.collection("retrieval_generations").findOne({ chunking: providers.chunking.version });
    expect(candidate?.status).toBe("failed");
    const receipts = await runtime.db.collection("retrieval_operations").find({ generationId: candidate!.id }).toArray();
    expect(receipts).toHaveLength(2);
    expect(receipts.every(r => r.state === "unknown" && r.tokens === null && r.estimatedMicroUsd === null && r.reservedMicroUsd > 0)).toBe(true);
    expect(candidate!.reservedMicroUsd).toBe(receipts.reduce((total,r) => total+Number(r.reservedMicroUsd),0));
    expect(await runtime.db.collection("retrieval_projections").countDocuments({ generationId: candidate!.id })).toBe(0);
    expect(await runtime.db.collection("retrieval_active").findOne({})).toEqual(previous);
  },30000);

  it("rolls back failed activation and rejects a missing manifest member before recovering the same batch",async () => {
    const pointers = runtime.db.collection("retrieval_active"), projections = runtime.db.collection("retrieval_projections");
    const previous = await pointers.findOne({});
    const providers = fixtureProviders();
    providers.chunking = { ...chunkingV1,version: "fixture-rollback-v1" };
    const host = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: providers } });
    const retry = async () => {
      const route = apiContract.retryPublicationIndexing;
      return (await host.app.inject({ method: route.method,url: route.path.replace(/:(\w+)/gu,(_part,key: string) => params[key]!),
        headers: journey.headers,payload: {} })).statusCode;
    };
    try {
      await runtime.db.command({ collMod: "retrieval_active",validator: { generationId: previous!.generationId } });
      const readMember = (generationId: string) => projections.findOne({ generationId });
      let member: Awaited<ReturnType<typeof readMember>> = null;
      try {
        await expect.poll(async () => {
          expect(await retry()).toBeGreaterThanOrEqual(400);
          return runtime.db.collection("retrieval_generations").findOne({ chunking: providers.chunking!.version,status: "waiting" });
        },{ timeout: 15000,interval: 400 }).toBeTruthy();
        const candidate = await runtime.db.collection("retrieval_generations").findOne({ chunking: providers.chunking.version });
        member = await readMember(String(candidate!.id));
        expect(member).toBeTruthy();
        await expect.poll(async () => (await new AtlasSearch(runtime.db).lexical({ organisationId: options.organisationId,workspaceId: journey.p.id,
          members: [{ generationId: candidate!.id,chunkId: member!.chunkId,collectionId: member!.collectionId,documentId: member!.documentId,
            revisionId: member!.revisionId,publicationId: member!.publicationId,contentHash: member!.contentHash }] },"journal",1,8000)).length,
          { timeout: 15000,interval: 400 }).toBe(1);
        expect(await retry()).toBeGreaterThanOrEqual(400);
        expect(await pointers.findOne({})).toEqual(previous);
      } finally { await runtime.db.command({ collMod: "retrieval_active",validator: {} }); }
      await projections.deleteOne({ _id: member!._id });
      expect(await retry()).toBe(409);
      expect(await pointers.findOne({})).toEqual(previous);
      await projections.insertOne(member!);
      await expect.poll(retry,{ timeout: 15000,interval: 400 }).toBe(200);
      expect(await retry()).toBe(200);
      expect(await runtime.db.collection("retrieval_operations").countDocuments({ generationId: member!.generationId,state: "settled" })).toBe(1);
      expect((await pointers.findOne({}))?.generationId).toBe(member!.generationId);
    } finally { await host.close(); }
  },45000);
});
