import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { applyMigrations,AtlasSearch,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { chunkingV1,embeddingProfiles } from "@agentcontext/domain";
import { openDurableIam } from "../src/durable-iam";
import { inProcess } from "./knowledge-process-client";
import { bootstrap,latch,options } from "./iam-fixture";
import { client,knowledgeConformance } from "./knowledge-conformance";
import { fixtureProviders,localSearchSettings } from "./retrieval-fixture";

for (const migration of ["embedding","chunking"] as const) {
  it("keeps every published document searchable during "+migration+" migration",async () => {
    const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
    const runtime = await MongoInfrastructure.open(config);
    const hosts: Awaited<ReturnType<typeof openDurableIam>>[] = [];
    try {
      await applyMigrations(runtime,options.clock);
      await bootstrap(runtime);
      for (const profile of Object.values(embeddingProfiles)) await new AtlasSearch(runtime.db,profile).provision();
      const legacy = await openDurableIam(config,{ ...options,knowledge: {} }); hosts.push(legacy);
      const j = await knowledgeConformance(legacy.app);
      const original = client(legacy.app,j.headers);
      for (const slug of ["journal-archive","journal-recovery"]) {
        const doc = apiContract.createDocument.responses[201].parse(await original("createDocument",j.p,{ collectionId: j.collectionId,
          title: slug,slug,description: "",tags: [],markdown: "Journal procedure "+slug,changeSummary: "Synthetic" },201)).data;
        const review = apiContract.submitPublicationReview.responses[201].parse(await original("submitPublicationReview",{ ...j.p,documentId: doc.id },
          { expectedRevisionId: doc.currentDraftRevisionId },201)).data;
        const rp = { ...j.p,reviewId: review.id };
        await original("approvePublicationReview",rp,{ expectedVersion: 1 });
        await original("publishReview",rp,{ expectedVersion: 2 });
      }
      const docs = (await runtime.db.collection("knowledge_publications").find({ "value.status": "published" }).sort({ id: 1 }).toArray())
        .map(row => ({ ...j.p,documentId: String(row.value.documentId),publicationId: String(row.id) }));
      expect(docs).toHaveLength(3);
      const native = fixtureProviders(),target = fixtureProviders(migration === "embedding" ? "compact" : "native");
      if (migration === "chunking") target.chunking = { ...chunkingV1,version: "narrow-markdown-v1",target: 100,maximum: 200,overlap: 16 };
      const entered = latch(),resume = latch();
      let hold = false;
      const normal = native.embedding;
      native.embedding = { ...normal,async embed(texts,signal) {
        if (hold) { entered.release(); await resume.wait; }
        return normal.embed(texts,signal);
      } };
      const readers = await Promise.all([native,target].map(productionRetrieval => openDurableIam(config,{ ...options,knowledge: { productionRetrieval } })));
      hosts.push(...readers);
      const [serving,candidate] = readers.map(host => client(host.app,j.headers)) as [ReturnType<typeof client>,ReturnType<typeof client>];
      const build = async (reader: typeof serving,doc: typeof docs[number]) => {
        await expect.poll(async () => {
          try { await reader("retryPublicationIndexing",doc,{}); return true; } catch { return false; }
        },{ timeout: 15000,interval: 300 }).toBe(true);
      };
      for (const doc of docs) await build(serving,doc);
      const search = async (reader: typeof serving,strategy: "lexical" | "hybrid" | "vector",rerank: boolean) =>
        apiContract.searchKnowledge.responses[200].parse(await reader("searchKnowledge",j.p,{ query: "journal",topK: 5,strategy,rerank }));
      const stages = [["lexical",false],["vector",false],["hybrid",false],["hybrid",true]] as const;
      for (const [stage,rerank] of stages) expect((await search(serving,stage,rerank)).data).toHaveLength(3);
      const before = await search(serving,"hybrid",true);
      const pointers = () => runtime.db.collection("retrieval_active").find({}).sort({ id: 1 }).toArray();
      const active = await pointers();
      const blocked = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: { ...target,allowProfileMigration: false } } });
      try {
        await client(blocked.app,j.headers)("retryPublicationIndexing",docs[0]!,{},409);
        expect(await runtime.db.collection("retrieval_migrations").countDocuments({})).toBe(0);
      } finally { await blocked.close(); }
      await inProcess(config.database,j.headers,call => build(call,docs[0]!),"retrieval-process",migration);
      const actual: string[] = [];
      for (const reader of [serving,candidate]) for (const [stage,rerank] of stages) {
        try { actual.push(String((await search(reader,stage,rerank)).data.length)); }
        catch (e) { actual.push(String(e).includes("409") ? "409" : String(e)); }
      }
      console.info("Phase one",migration,JSON.stringify({ original: active.map(p=>p.generationId),current: (await pointers()).map(p=>p.generationId),
        documents: docs.map(d=>d.documentId),priorCitations: before.data.map(r=>r.chunkId),outcomes: actual }));
      expect(actual).toEqual(Array(8).fill("3"));
      expect(await pointers()).toEqual(active);
      const freshness = apiContract.getKnowledgeFreshness.responses[200].parse(await serving("getKnowledgeFreshness",j.p));
      expect(freshness.data.find(doc => doc.documentId === docs[0]!.documentId)?.retrievalGenerations)
        .toMatchObject({ servingProfile: { embedding: native.embedding.configuration.version,chunking: chunkingV1.version },pending: 1,failed: 0 });
      await build(candidate,docs[1]!);
      const migrations = runtime.db.collection("retrieval_migrations");
      const plans = await migrations.find({ activatedAt: null }).toArray();
      expect(plans).toHaveLength(1);
      expect(plans[0]!.members).toHaveLength(3);
      // Force failure on a pointer write after the complete candidate is visible.
      const last = docs[2]!;
      const savedPointer = active.find(a => a.id === last.documentId)!;
      await runtime.db.command({ collMod: "retrieval_active",validator: { $or: [{ id: { $ne: last.documentId } },{ generationId: savedPointer.generationId }] } });
      try {
        await expect.poll(async () => {
          try { await candidate("retryPublicationIndexing",last,{}); } catch { /* Actual HTTP conflict or rolled-back write. */ }
          return runtime.db.collection("retrieval_generations").countDocuments({ status: "waiting" });
        },{ timeout: 15000,interval: 300 }).toBe(3);
        expect(await pointers()).toEqual(active);
        expect(await migrations.countDocuments({ activatedAt: { $ne: null } })).toBe(0);
      } finally { await runtime.db.command({ collMod: "retrieval_active",validator: {} }); }
      // Hold a real embedding callback after the native corpus was pinned.
      hold = true;
      const evaluation = migration === "chunking";
      const runs = runtime.db.collection("knowledge_runs");
      const previousRuns = await runs.countDocuments({});
      const heldWork = evaluation ? serving("runEvaluation",j.p,{ datasetId: j.dp.datasetId,datasetVersion: 1,strategy: "vector",rerank: false,topK: 2 },201) :
        search(serving,"vector",false);
      const held = heldWork.then(() => "disclosed",() => "withheld");
      try {
        expect(await Promise.race([entered.wait.then(() => "pinned"),held])).toBe("pinned");
        await inProcess(config.database,j.headers,async call => {
          const attempts = await Promise.allSettled([build(call,last),build(candidate,last)]);
          expect(attempts.filter(a => a.status === "fulfilled").length).toBeGreaterThan(0);
        },"retrieval-process",migration);
      } finally { resume.release(); hold = false; }
      expect(await held).toBe("withheld");
      if (evaluation) expect(await runs.countDocuments({})).toBe(previousRuns);
      expect(await migrations.countDocuments({ activatedAt: { $ne: null } })).toBe(1);
      expect(await runtime.db.collection("retrieval_generations").countDocuments({ status: "retained" })).toBe(3);
      expect(await runtime.db.collection("retrieval_projections").countDocuments({})).toBe(6);
      expect(await runtime.db.collection("retrieval_chunks").countDocuments({})).toBe(migration === "embedding" ? 3 : 6);
      for (const reader of [serving,candidate]) for (const [stage,rerank] of stages) {
        const result = await search(reader,stage,rerank);
        expect(result.data).toHaveLength(3);
        expect(result.diagnostics.production?.embedding).toBe(target.embedding.configuration.version);
        expect(result.diagnostics.production?.chunking).toBe(target.chunking?.version ?? chunkingV1.version);
      }
      console.info("Activated corpus",migration,JSON.stringify({ serving: await runtime.db.collection("retrieval_serving").findOne({},{
        projection: { _id: 0,embedding: 1,chunking: 1,activationId: 1 } }),documents: (await pointers()).length,
        activated: await migrations.countDocuments({ activatedAt: { $ne: null } }),retained: await runtime.db.collection("retrieval_generations").countDocuments({ status: "retained" }),
        projections: await runtime.db.collection("retrieval_projections").countDocuments({}),chunks: await runtime.db.collection("retrieval_chunks").countDocuments({}),
        audits: await runtime.db.collection("knowledge_receipts").countDocuments({ action: "retrieval-corpus-activate" }) }));
      for (const hit of before.data) expect(apiContract.getCitation.responses[200].parse(await serving("getCitation",{
        ...j.p,documentId: hit.documentId,revisionId: hit.revisionId,chunkId: hit.chunkId })).data).toEqual(hit.citation);
    } finally { for (const host of hosts) await host.close(); await runtime.db.dropDatabase(); await runtime.close(); }
  },120000);
}

it("reconciles publication changes, enforces provenance on every member and replaces an ordinary revision on its serving profile",async () => {
  const config = localSearchSettings("ac_m67_test_"+randomUUID().replaceAll("-",""));
  const runtime = await MongoInfrastructure.open(config);
  const hosts: Awaited<ReturnType<typeof openDurableIam>>[] = [];
  try {
    await applyMigrations(runtime,options.clock);
    await bootstrap(runtime);
    for (const profile of Object.values(embeddingProfiles)) await new AtlasSearch(runtime.db,profile).provision();
    const legacy = await openDurableIam(config,{ ...options,knowledge: {} }); hosts.push(legacy);
    const j = await knowledgeConformance(legacy.app), original = client(legacy.app,j.headers);
    async function host(profile: "native" | "compact") {
      const app = await openDurableIam(config,{ ...options,knowledge: { productionRetrieval: fixtureProviders(profile) } });
      hosts.push(app); return client(app.app,j.headers);
    }
    const native = await host("native"),compact = await host("compact");
    async function publish(reader: typeof native,documentId: string,revisionId: string) {
      const review = apiContract.submitPublicationReview.responses[201].parse(await reader("submitPublicationReview",{ ...j.p,documentId },
        { expectedRevisionId: revisionId },201)).data;
      const rp = { ...j.p,reviewId: review.id };
      await reader("approvePublicationReview",rp,{ expectedVersion: 1 });
      // Atlas may still be indexing the newly committed publication when the HTTP call returns.
      try { await reader("publishReview",rp,{ expectedVersion: 2 }); } catch (e) { expect(String(e)).toContain("409"); }
      const publication = await runtime.db.collection("knowledge_publications").findOne({ "value.documentId": documentId,"value.revisionId": revisionId });
      expect(publication).toBeTruthy();
      return { ...j.p,documentId,publicationId: String(publication!.id) };
    }
    async function add(reader: typeof native,slug: string) {
      const doc = apiContract.createDocument.responses[201].parse(await reader("createDocument",j.p,{ collectionId: j.collectionId,title: slug,
        description: "",tags: [],slug,markdown: "Journal "+slug,changeSummary: "Synthetic" },201)).data;
      return publish(reader,doc.id,doc.currentDraftRevisionId!);
    }
    async function build(reader: typeof native,doc: { id: string; documentId: string; publicationId: string }) {
      await expect.poll(async () => {
        try { await reader("retryPublicationIndexing",doc,{}); return true; } catch { return false; }
      },{ timeout: 15000,interval: 300 }).toBe(true);
    }
    const archived = await add(original,"first-supplement");
    const row = await runtime.db.collection("knowledge_publications").findOne({ "value.documentId": j.document.documentId });
    const journal = { ...j.document,publicationId: String(row!.id) };
    await build(native,journal); await build(native,archived);
    await build(compact,journal);
    const migrations = runtime.db.collection("retrieval_migrations");
    const staged = await migrations.findOne({});
    expect(staged?.members).toHaveLength(2);
    const added = await add(compact,"second-supplement");
    await build(native,added);
    await native("archivePublication",archived,{},204);
    const head = runtime.db.collection("retrieval_serving"),before = await head.findOne({});
    const grant = apiContract.createResourceGrant.responses[201].parse(await original("createResourceGrant",j.p,{ subjectType: "user",subjectId: "user-fixture",
      resourceType: "quick-note",resourceId: j.noteId,actions: ["knowledge:read"],effect: "deny",expiresAt: null },201)).data;
    const denied = apiContract.searchKnowledge.responses[200].parse(await native("searchKnowledge",j.p,{ query: "journal",strategy: "lexical",topK: 5 }));
    expect(denied.data.map(hit => hit.documentId)).toEqual([added.documentId]);
    try { await compact("retryPublicationIndexing",added,{}); } catch { /* Current provenance blocks full activation. */ }
    expect(await head.findOne({})).toEqual(before);
    await original("deleteResourceGrant",{ ...j.p,grantId: grant.id },undefined,204);
    await build(compact,added);
    const after = await head.findOne({});
    expect(after?.embedding).toBe(embeddingProfiles.compact.version);
    expect(await migrations.findOne({ id: staged!.id })).toMatchObject({ activatedAt: null });
    const committed = await migrations.findOne({ id: after!.activationId });
    expect(committed!.members.map((m: {documentId: string}) => m.documentId).sort()).toEqual([journal.documentId,added.documentId].sort());
    const pointers = runtime.db.collection("retrieval_active");
    const other = await pointers.findOne({ id: added.documentId });
    const revision = apiContract.saveDocument.responses[200].parse(await native("saveDocument",j.document,{ ...j.edit,markdown: "Journal revised." })).data;
    const revised = await publish(native,journal.documentId,revision.currentDraftRevisionId!);
    await build(compact,revised);
    expect(await pointers.findOne({ id: added.documentId })).toEqual(other);
    expect(await migrations.countDocuments({ activatedAt: { $ne: null } })).toBe(1);
    expect(await runtime.db.collection("retrieval_generations").findOne({ documentId: journal.documentId,status: "active" }))
      .toMatchObject({ revisionId: revision.currentDraftRevisionId,embedding: embeddingProfiles.compact.version });
  } finally { for (const app of hosts) await app.close(); await runtime.db.dropDatabase(); await runtime.close(); }
},120000);

