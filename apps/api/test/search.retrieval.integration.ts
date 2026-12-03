import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { readKnowledgeTool } from "@agentcontext/application/execution";
import { knowledgeContext } from "@agentcontext/agent-framework";
import { KnowledgeSearchDto } from "@agentcontext/contracts/knowledge-assistant";
import { embeddingProfiles } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { apiContract } from "@agentcontext/contracts";
import { applyMigrations,AtlasSearch,MongoInfrastructure,validateRecords } from "@agentcontext/adapters-mongodb";
import { bootstrap,options } from "./iam-fixture";
import { openDurableIam } from "../src/durable-iam";
import { client,knowledgeConformance } from "./knowledge-conformance";
import { inProcess } from "./knowledge-process-client";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

it("upgrades an approved M6.3 publication, serves all search stages and recovers exact citations in another process",async () => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  const runtime = await MongoInfrastructure.open(config);
  try {
    await applyMigrations(runtime,options.clock);
    const search = new AtlasSearch(runtime.db);
    await search.provision();
    await bootstrap(runtime);
    const legacy = await openDurableIam(config,{ ...options,knowledge: {} });
    const journey = await knowledgeConformance(legacy.app).catch(async e => { await legacy.close(); throw e; });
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
    const params = { ...journey.document,publicationId: String(row!.id) };
    await expect.poll(() => search.ready(),{ timeout: 60000,interval: 500 }).toBe(true);
    const production = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: fixtureProviders() } });
    let citation;
    try {
      const call = client(production.app,journey.headers);
      // The asynchronous indexer can expose the committed projection after the first activation attempt.
      await expect.poll(async () => {
        try { await call("retryPublicationIndexing",params,{}); return "active"; }
        catch (error) { return String(error); }
      },{ timeout: 30000,interval: 500 }).toBe("active");
      await call("retryPublicationIndexing",params,{});
      for (const [name,count] of Object.entries({ retrieval_generations: 1,retrieval_chunks: 1,retrieval_projections: 1,
        retrieval_operations: 1,retrieval_active: 1,knowledge_chunks: 2 })) expect(await runtime.db.collection(name).countDocuments({}),name).toBe(count);
      for (const [strategy,rerank] of [["lexical",false],["vector",false],["hybrid",false],["hybrid",true]] as const) {
        const input = { strategy,rerank,topK: 2,profile: "balanced" };
        const result = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",journey.p,{ ...input,query: "journal" }));
        expect(result.data).toHaveLength(1);
        expect(result.diagnostics.production?.reranker).toBe(rerank ? "voyage-lite-v1" : null);
        citation = result.data[0]!.citation;
        expect(citation.chunkId).not.toBe(journey.citation.chunkId);
        const run = apiContract.runEvaluation.responses[201].parse(await call("runEvaluation",journey.p,{ ...input,
          datasetId: dataset.id,datasetVersion: 1 },201)).data;
        expect(run.retrievalConfiguration.production?.corpusDigest).toBe(result.diagnostics.production?.corpusDigest);
        console.info("M6.7 synthetic evaluation",strategy,rerank,JSON.stringify({ metrics: run.aggregateMetrics,accounting: run.retrievalConfiguration.production }));
      }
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
    } finally { await production.close(); }
    expect(citation).toBeDefined();
    const exact = citation!;
    await inProcess(config.database,journey.headers,async call => {
      expect(apiContract.getCitation.responses[200].parse(await call("getCitation",journey.cp)).data).toEqual(journey.citation);
      expect(apiContract.getCitation.responses[200].parse(await call("getCitation",{ ...journey.cp,chunkId: exact.chunkId })).data).toEqual(exact);
      await call("retryPublicationIndexing",params,{});
      await call("listEvaluationRuns",journey.p);
    },"retrieval-process");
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
        try { await call("retryPublicationIndexing",params,{}); return true; } catch { return false; }
      },{ timeout: 30000,interval: 500 }).toBe(true);
      expect(await runtime.db.collection("retrieval_generations").countDocuments({ status: "retained" })).toBe(1);
      const migrated = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",journey.p,
        { query: "journal",strategy: "vector",topK: 1 }));
      expect(migrated.diagnostics.production?.embedding).toBe(embeddingProfiles.compact.version);
      expect(migrated.data[0]?.citation).toEqual(exact);
      expect(await runtime.db.collection("retrieval_chunks").countDocuments({})).toBe(1);
    } finally { await replacement.close(); }
    await validateRecords(runtime.db);
  } finally {
    if (runtime.db.databaseName === config.database) await runtime.db.dropDatabase();
    await runtime.close();
  }
},120000);
