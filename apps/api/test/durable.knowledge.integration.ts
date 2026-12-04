import { fork } from "node:child_process";
import { once } from "node:events";
import { expect,it,vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { KnowledgeRequest,MongoInfrastructure,MongoPublication,migrationStatus,validateRecords } from "@agentcontext/adapters-mongodb";
import { openDurableIam } from "../src/durable-iam";
import { bootstrap,counts,latch,options } from "./iam-fixture";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { verifyPopulatedCredentialUpgrade } from "../../../packages/adapters-mongodb/test/credential-upgrade-check";
import { actor } from "../../../packages/adapters-mongodb/test/fixtures";
import { client,knowledgeConformance } from "./knowledge-conformance";

it("persists the shared lifecycle, restores protected history in a separate process and serialises competing clients",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const config = { ...testSettings(f.database),appName: "m63-composite-recovery",retries: 0 };
    const host = await openDurableIam(config,{ ...options,knowledge: {} });
    const attempted = new Set<string>();
    const recovered = vi.spyOn(MongoInfrastructure.prototype,"readRecoveryReceipt");
    const original = KnowledgeRequest.prototype.commit;
    const intercept = vi.spyOn(KnowledgeRequest.prototype,"commit").mockImplementation(async function(this: KnowledgeRequest,...args) {
      const [action,input] = args;
      const eligible = ["draft-save","source-sync","refinery-save","index-activate","evaluation-run"].includes(action) ||
        (action === "job-update" && input && typeof input === "object" && "output" in input && input.output) ||
        (action === "review" && input && typeof input === "object" && "publication" in input && input.publication);
      if (eligible && !attempted.has(action)) {
        attempted.add(action);
        await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: config.retries+1 },data: {
          appName: config.appName,failCommands: ["commitTransaction"],writeConcernError: { code: 64,errmsg: "uncertain commit" },
          errorLabels: ["UnknownTransactionCommitResult"] } });
      }
      return original.apply(this,args);
    });
    const journey = await knowledgeConformance(host.app).finally(async () => {
      intercept.mockRestore();
      await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" });
      await host.close();
    });
    const recoveries = recovered.mock.calls.length;
    recovered.mockRestore();
    expect(recoveries).toBe(7);
    expect([...attempted].sort()).toEqual(["draft-save","evaluation-run","index-activate","job-update","refinery-save","review","source-sync"]);
    const { headers,p,document,cp,sp,jobId,sessionParams,dp,citation } = journey;
    await verifyPopulatedCredentialUpgrade(f.runtime);
    await counts(f,{ knowledge_collections: 1,knowledge_documents: 2,knowledge_notes: 1,knowledge_revisions: 3,
      source_bindings: 1,source_binding_versions: 3,knowledge_snapshots: 1,knowledge_jobs: 1,knowledge_refineries: 1,knowledge_answers: 1,
      knowledge_publications: 1,knowledge_reviews: 1,knowledge_approvals: 1,knowledge_chunks: 2,knowledge_generations: 1,
      knowledge_datasets: 1,knowledge_dataset_versions: 2,knowledge_cases: 2,knowledge_runs: 1,knowledge_results: 1,
      knowledge_receipts: 26,audit_events: 33,knowledge_job_evidence: 4,knowledge_claims: 2,knowledge_questions: 2,
      knowledge_evidence: 2,knowledge_assessments: 0,knowledge_evidence_links: 1 });
    const names = (await f.db.listCollections().toArray()).map(c => c.name).filter(n => n.startsWith("knowledge_") || ["source_bindings","source_binding_versions","audit_events"].includes(n));
    const persisted = Object.fromEntries(await Promise.all(names.map(async name => [name,await f.db.collection(name).countDocuments({})])));
    console.info("M6.3 shared journey persisted counts",JSON.stringify(persisted));
    expect(await f.db.collection("audit_events").countDocuments({ outcome: "success" })).toBe(33);
    expect(await f.db.collection("knowledge_documents").countDocuments({ "value.searchableRevisionId": { $ne: null } })).toBe(1);
    await validateRecords(f.db);
    const applied = (await migrationStatus(f.db))!.applied;
    const migration = applied.find(entry => entry.version === 4);
    expect(migration).toMatchObject({ version: 4,id: "004-durable-knowledge-workspace",checksum: "e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9" });
    expect(applied.find(entry => entry.version === 5)).toMatchObject({ version: 5,id: "005-sqs-execution-workers",checksum: "a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146" });
    expect(applied[5]).toMatchObject({ version: 6,id: "006-production-retrieval",checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" });
    expect(applied[6]).toMatchObject({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" });
    expect(applied[7]).toMatchObject({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" });
    expect(applied[8]).toMatchObject({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" });
    expect(applied[9]).toMatchObject({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" });
    expect(applied.at(-1)).toMatchObject({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" });
    const child = fork(new URL("./knowledge-process.ts",import.meta.url),[f.database],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
    const exit = once(child,"exit");
    try {
      const address = await Promise.race([once(child,"message").then(([url]) => String(url)),exit.then(() => { throw new Error("Knowledge host exited before readiness"); })]);
      async function read(op: keyof typeof apiContract,params: Record<string,string>) {
        const path = apiContract[op].path.replace(/:(\w+)/gu,(_m,k: string) => encodeURIComponent(params[k]!));
        const res = await fetch(address+path,{ headers });
        expect(res.status,op).toBe(200);
        return res.json();
      }
      expect(apiContract.listDocumentRevisions.responses[200].parse(await read("listDocumentRevisions",document)).data).toHaveLength(2);
      expect(apiContract.listSourceSnapshots.responses[200].parse(await read("listSourceSnapshots",sp)).data).toHaveLength(1);
      expect(apiContract.getIngestionOutput.responses[200].parse(await read("getIngestionOutput",{ ...p,jobId })).data.claims.length).toBeGreaterThan(0);
      expect(apiContract.getRefinementSession.responses[200].parse(await read("getRefinementSession",sessionParams)).data.session.answers).toHaveLength(1);
      expect(apiContract.getCitation.responses[200].parse(await read("getCitation",cp)).data).toEqual(citation);
      expect(apiContract.listEvaluationDatasetVersions.responses[200].parse(await read("listEvaluationDatasetVersions",dp)).data.map(d => d.version).sort()).toEqual([1,2]);
      expect(apiContract.listEvaluationRuns.responses[200].parse(await read("listEvaluationRuns",p)).data[0]?.datasetVersion).toBe(1);
      const second = await openDurableIam(config,{ ...options,knowledge: {} });
      try {
        const path = apiContract.saveDocument.path.replace(":id",p.id).replace(":documentId",document.documentId);
        const [one,two] = await Promise.all([fetch(address+path,{ method: "PATCH",headers: { ...headers,"content-type": "application/json" },body: JSON.stringify(journey.edit) }),
          second.app.inject({ method: "PATCH",url: path,headers,payload: journey.edit })]);
        expect([one.status,two.statusCode].sort()).toEqual([200,409]);
        await counts(f,{ knowledge_revisions: 4 });
        const call = client(second.app,headers);
        const entered = latch(),resume = latch(),select = MongoPublication.prototype.listSearchCandidates;
        const ranked = vi.spyOn(MongoPublication.prototype,"listSearchCandidates").mockImplementationOnce(async function(this: MongoPublication,...args) {
          const rows = await select.apply(this,args);
          entered.release(); await resume.wait; return rows;
        });
        const pending = second.app.inject({ method: "POST",url: apiContract.searchKnowledge.path.replace(":id",p.id),headers,
          payload: { query: "journal",strategy: "lexical" } }).then(response => response);
        try {
          await entered.wait;
          await call("createResourceGrant",p,{ subjectType: "user",subjectId: actor.principalId,resourceType: "knowledge-collection",
            resourceId: journey.collectionId,actions: ["knowledge:read"],effect: "deny",expiresAt: null },201);
        } finally { resume.release(); ranked.mockRestore(); }
        const suppressed = await pending;
        expect([403,404,409]).toContain(suppressed.statusCode);
        expect(suppressed.body).not.toContain(citation.chunkId);
        await call("getCitation",cp,undefined,404);
        expect(apiContract.listDocuments.responses[200].parse(await call("listDocuments",p)).data).toEqual([]);
        expect(apiContract.listCollections.responses[200].parse(await call("listCollections",p)).data).toEqual([]);
        expect(apiContract.listEvaluationRuns.responses[200].parse(await call("listEvaluationRuns",p)).data).toEqual([]);
        await call("listEvaluationDatasetVersions",dp,undefined,404);
        const freshness = JSON.stringify(await call("getKnowledgeFreshness",p));
        expect(freshness).not.toContain(document.documentId);
        expect(freshness).not.toContain(citation.chunkId);
      } finally { await second.close(); }
    } finally { if (child.connected) child.disconnect(); await exit; }
  } finally { await f.close(); }
},60000);
