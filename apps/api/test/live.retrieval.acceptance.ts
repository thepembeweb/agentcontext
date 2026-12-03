import { execFileSync } from "node:child_process";
import { beforeAll,expect,it } from "vitest";
import { AtlasSearch,MongoInfrastructure,verifyFoundation } from "@agentcontext/adapters-mongodb";
import { apiContract } from "@agentcontext/contracts";
import { estimateMicroUsd,tokenBound,voyageV1,embeddingV1 } from "@agentcontext/domain";
import { openDurableIam } from "../src/durable-iam";
import { productionProviders } from "../src/production-providers";
import { voyageRerankEndpoint,VoyageRerankError,type VoyageFailure } from "../src/voyage-reranker";
import { options,bootstrap } from "./iam-fixture";
import { publishJournal,client } from "./knowledge-conformance";
import { journalFixture } from "./live-retrieval-journal";

async function preparePublication() {
  const env = process.env;
  const database = env.MONGODB_DATABASE ?? "";
  const maxRequests = Number(env.M67_MAX_REQUESTS), maxCost = Number(env.M67_MAX_MICRO_USD);
  if (env.M67_LIVE !== "approved" || env.M67_CORPUS !== journalFixture.corpus || !env.OPENAI_API_KEY || !env.VOYAGE_API_KEY ||
      !/^ac_m67_live_[a-f0-9]{32}$/u.test(database) || env.M67_APPROVED_DATABASE !== database ||
      maxRequests !== 3 ||
      !Number.isSafeInteger(maxCost) || maxCost < 3 || maxCost > 20 ||
      !env.MONGODB_URI?.startsWith("mongodb+srv://")) throw new Error("Explicit live approval, synthetic target and ceilings required");
  const url = new URL(env.MONGODB_URI);
  if (!url.hostname.endsWith(".mongodb.net") || url.hostname !== env.M67_APPROVED_HOST || url.search ||
      !["","/","/"+database].includes(url.pathname)) throw new Error("Unapproved Atlas target");
  const config = { database,uri: env.MONGODB_URI,environment: "test" as const };
  const runtime = await MongoInfrastructure.open(config);
  try {
    await verifyFoundation(runtime.db);
    const search = new AtlasSearch(runtime.db);
    if (!await search.ready()) throw new Error("Required Atlas indexes must be ready");
    for (const { name } of await runtime.db.listCollections({}, { nameOnly: true }).toArray()) {
      if (name !== "schema_control" && await runtime.db.collection(name).findOne({}, { projection: { _id: 1 } }))
        throw new Error("An empty, separately provisioned acceptance database is required");
    }
    await bootstrap(runtime);
    const legacy = await openDurableIam(config,{ ...options,knowledge: {} });
    const j = await publishJournal(legacy.app).finally(() => legacy.close());
    return { config,database,maxRequests,maxCost,j };
  } finally { await runtime.close(); }
}

let prepared: Awaited<ReturnType<typeof preparePublication>>;
// A failed setup hook skips the provider test. Its deadline covers only Atlas and the synthetic publication.
beforeAll(async () => {
  prepared = await preparePublication();
  console.info("Controlled live synthetic publication ready",new Date().toISOString());
},300_000);

it("exercises the approved synthetic publication against real Atlas, OpenAI and Voyage",async () => {
  const { config,database,maxRequests,maxCost,j } = prepared;
  const runtime = await MongoInfrastructure.open(config);
  try {
    const provider = productionProviders({ permits: async gate => gate.organisationId === options.organisationId && gate.workspaceId === j.p.id &&
      (gate.purpose === "query-embedding" || (gate.documentId === j.document.documentId && gate.revisionId === j.cp.revisionId)) },"balanced");
    const { markdown: allowedText,query } = journalFixture;
    const startedAt = new Date().toISOString();
    const issued = new Set<string>();
    let reserved = 0;
    function reserve(stage: string,tokens: number,rate: number) {
      const exposure = estimateMicroUsd(tokens,rate);
      if (issued.has(stage) || issued.size >= maxRequests || reserved+exposure > maxCost) throw new Error("Controlled live ceiling exceeded");
      issued.add(stage);
      reserved += exposure;
    }
    const embedding = provider.embedding, voyage = provider.voyage;
    let voyageFailure: VoyageFailure | null = null;
    const host = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: { ...provider,supportedEmbeddings: [],allowProfileMigration: false,retryUncertain: false,
      embedding: { configuration: embedding.configuration,async embed(texts,signal) {
        if (texts.length !== 1 || (texts[0] !== query && texts[0] !== allowedText)) throw new Error("Unapproved embedding input");
        reserve(texts[0] === query ? "query-embedding" : "document-embedding",tokenBound(texts[0]!),embeddingV1.microUsdPerMillion);
        const response = await embedding.embed(texts,signal);
        expect(response.tokens).toBeGreaterThan(0);
        return response;
      } },voyage: { async rank(q,texts,signal) {
        if (q !== query || texts.length !== 1 || texts[0] !== allowedText) throw new Error("Unapproved rerank input");
        reserve("rerank",tokenBound(q)+tokenBound(allowedText),voyageV1.microUsdPerMillion);
        try {
          const response = await voyage.rank(q,texts,signal);
          expect(response.tokens).toBeGreaterThan(0);
          return response;
        } catch (error) {
          if (error instanceof VoyageRerankError) voyageFailure = error.diagnostic;
          throw error;
        }
      } }
    } } });
    let verified = false;
    let ranking: unknown = null;
    try {
      const call = client(host.app,j.headers);
      const pub = await runtime.db.collection("knowledge_publications").findOne({ "value.documentId": j.document.documentId });
      await expect.poll(async () => {
        try { await call("retryPublicationIndexing",{ ...j.document,publicationId: String(pub!.id) },{}); return true; }
        catch { return false; }
      },{ timeout: 30000,interval: 500 }).toBe(true);
      const result = apiContract.searchKnowledge.responses[200].parse(await call("searchKnowledge",j.p,{ query,strategy: "hybrid",rerank: true,topK: 1 }));
      expect(result.data[0]?.revisionId).toBe(j.cp.revisionId);
      expect(result.diagnostics.production?.reranker).toBe("voyage-lite-v1");
      expect(issued.size).toBe(3);
      const hit = result.data[0]!;
      for (const score of [hit.lexicalScore,hit.vectorScore,hit.fusionScore,hit.rerankScore]) expect(Number.isFinite(score)).toBe(true);
      const citation = apiContract.getCitation.responses[200].parse(await call("getCitation",{ ...j.cp,chunkId: hit.chunkId })).data;
      expect(citation).toEqual(hit.citation);
      expect(apiContract.getCitation.responses[200].parse(await call("getCitation",j.cp)).data).toEqual(j.citation);
      ranking = { profile: result.diagnostics.production?.profile,lexical: hit.lexicalScore,vector: hit.vectorScore,fusion: hit.fusionScore,rerank: hit.rerankScore };
      verified = true;
    } finally {
      await host.close();
      const usage = await runtime.db.collection("retrieval_operations").find({},{ projection: {
        _id: 0,kind: 1,model: 1,pricing: 1,billingUnit: 1,state: 1,tokens: 1,reservedMicroUsd: 1,estimatedMicroUsd: 1 } }).toArray();
      console.info("Controlled live synthetic evidence",JSON.stringify({ commit: execFileSync("git",["rev-parse","HEAD"],{ encoding: "utf8" }).trim(),
        startedAt,finishedAt: new Date().toISOString(),node: process.version,pnpm: process.env.npm_config_user_agent?.split(" ")[0],
        deployment: "MongoDB Atlas",database,embedding: embedding.configuration.model,dimensions: embedding.configuration.dimensions,
        reranker: voyageV1.model,rerankEndpoint: voyageRerankEndpoint,
        stagesDispatched: [...issued],requests: issued.size,reservedMicroUsd: reserved,usage,missingUsage: usage.filter(r => r.tokens === null).length,
        ranking,voyageFailure,citationVerified: verified,testOutcome: verified ? "passed" : "failed",scope: "single synthetic query" }));
    }
  } finally { await runtime.close(); }
},120000);
