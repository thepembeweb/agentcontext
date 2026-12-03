import { execFileSync } from "node:child_process";
import { expect,it } from "vitest";
import { AtlasSearch,MongoInfrastructure,verifyFoundation } from "@agentcontext/adapters-mongodb";
import { apiContract } from "@agentcontext/contracts";
import { estimateMicroUsd,tokenBound } from "@agentcontext/domain";
import { openDurableIam } from "../src/durable-iam";
import { productionProviders } from "../src/production-providers";
import { options,bootstrap } from "./iam-fixture";
import { knowledgeConformance,client } from "./knowledge-conformance";

it("exercises the approved synthetic publication against real Atlas, OpenAI and Voyage",async () => {
  const env = process.env;
  const database = env.MONGODB_DATABASE ?? "";
  const maxRequests = Number(env.M67_MAX_REQUESTS), maxCost = Number(env.M67_MAX_MICRO_USD);
  if (env.M67_LIVE !== "approved" || env.M67_CORPUS !== "journal-v1" || !env.OPENAI_API_KEY || !env.VOYAGE_API_KEY ||
      !/^ac_m67_live_[a-f0-9]{32}$/u.test(database) || env.M67_APPROVED_DATABASE !== database ||
      !Number.isInteger(maxRequests) || maxRequests < 3 || maxRequests > 8 ||
      !Number.isSafeInteger(maxCost) || maxCost < 3 || maxCost > 1000 ||
      !env.MONGODB_URI?.startsWith("mongodb+srv://")) throw new Error("Explicit live approval, synthetic target and ceilings required");
  const url = new URL(env.MONGODB_URI);
  if (!url.hostname.endsWith(".mongodb.net") || url.hostname !== env.M67_APPROVED_HOST || url.search ||
      !["","/","/"+database].includes(url.pathname)) throw new Error("Unapproved Atlas target");
  const config = { database,uri: env.MONGODB_URI,environment: "test" as const };
  const runtime = await MongoInfrastructure.open(config);
  try {
    await verifyFoundation(runtime.db);
    const search = new AtlasSearch(runtime.db);
    if (!await search.ready() || await runtime.db.collection("iam_organisations").countDocuments({}) ||
        await runtime.db.collection("knowledge_documents").countDocuments({}) || await runtime.db.collection("retrieval_projections").countDocuments({}))
      throw new Error("An empty, separately provisioned acceptance database is required");
    await bootstrap(runtime);
    const legacy = await openDurableIam(config,{ ...options,knowledge: {} });
    const j = await knowledgeConformance(legacy.app).finally(() => legacy.close());
    const provider = productionProviders({ permits: async gate => gate.organisationId === options.organisationId && gate.workspaceId === j.p.id &&
      (gate.purpose === "query-embedding" || (gate.documentId === j.document.documentId && gate.revisionId === j.cp.revisionId)) },"balanced");
    const allowedText = "# Journal\n\nJournal records preserve order.";
    let reserved = 0, requests = 0, knownTokens = 0;
    function reserve(tokens: number) {
      reserved += estimateMicroUsd(tokens);
      if (++requests > maxRequests || reserved > maxCost) throw new Error("Controlled live ceiling exceeded");
    }
    const embedding = provider.embedding, voyage = provider.voyage, query = "journal";
    const host = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: { ...provider,
      embedding: { configuration: embedding.configuration,async embed(texts,signal) {
        if (texts.length !== 1 || ![query,allowedText].includes(texts[0]!)) throw new Error("Unapproved embedding input");
        reserve(tokenBound(texts[0]!));
        const response = await embedding.embed(texts,signal);
        expect(response.tokens).toBeGreaterThan(0);
        knownTokens += response.tokens!;
        return response;
      } },voyage: { async rank(q,texts,signal) {
        if (q !== query || texts.length !== 1 || texts[0] !== allowedText) throw new Error("Unapproved rerank input");
        reserve(tokenBound(q)+tokenBound(allowedText));
        const response = await voyage.rank(q,texts,signal);
        expect(response.tokens).toBeGreaterThan(0);
        knownTokens += response.tokens!;
        return response;
      } }
    } } });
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
      expect(requests).toBe(3);
      console.info("Controlled live synthetic evidence",JSON.stringify({ commit: execFileSync("git",["rev-parse","HEAD"],{ encoding: "utf8" }).trim(),
        requests,knownTokens,reservedMicroUsd: reserved,ranking: result.diagnostics.production,hitAtOne: 1 }));
    } finally { await host.close(); }
  } finally { await runtime.close(); }
},120000);
