import { fork } from "node:child_process";
import { once } from "node:events";
import { expect,it,vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { MongoKnowledgeSources } from "@agentcontext/adapters-mongodb";
import { bootstrap,counts,latch,options } from "./iam-fixture";
import { login } from "./iam-conformance";
import { client } from "./knowledge-conformance";
import { openDurableIam } from "../src/durable-iam";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";

async function inProcess<T>(database: string,headers: Awaited<ReturnType<typeof login>>,work: (call: ReturnType<typeof client>) => Promise<T>) {
  const child = fork(new URL("./knowledge-process.ts",import.meta.url),[database],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  try {
    const address = await Promise.race([once(child,"message").then(([url]) => String(url)),exit.then(() => { throw new Error("Child failed to start"); })]);
    return await work(async (op,params = {},body,status = 200) => {
      const route = apiContract[op];
      const path = route.path.replace(/:(\w+)/gu,(_match,key: string) => encodeURIComponent(params[key]!));
      const response = await fetch(address+path,{ method: route.method,headers: { ...headers,...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }) });
      const json: unknown = await response.json();
      expect(response.status,op+" "+JSON.stringify(json)).toBe(status);
      return json;
    });
  } finally { if (child.connected) child.disconnect(); await exit; }
}

it("retains multi-resource refresh history, rejects a superseded sync and resumes extraction and interview in fresh processes",async () => {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    try {
      const headers = await login(host.app),call = client(host.app,headers);
      const ws = apiContract.createWorkspace.responses[201].parse(await call("createWorkspace",{},{
        type: "knowledge",name: "Refresh",description: "" },201)).data;
      const p = { id: ws.id };
      const notes = [];
      for (const title of ["Alpha","Bravo","Charlie"]) notes.push(apiContract.createQuickNote.responses[201].parse(
        await call("createQuickNote",p,{ title,content: title+" uses ordered events. The reason is not documented.",tags: [] },201)).data);
      const [a,b,c] = notes;
      const input = { name: "Selection",type: "quick-notes",connectorId: null,configuration: { noteIds: [a!.id,b!.id] } };
      const source = apiContract.createSource.responses[201].parse(await call("createSource",p,input,201)).data;
      const sp = { ...p,sourceId: source.id };
      const first = apiContract.syncSource.responses[200].parse(await call("syncSource",sp,{})).data;
      expect(first.source.currentSnapshotIds).toEqual(first.snapshots.map(s => s.id));
      await call("updateQuickNote",{ ...p,noteId: a!.id },{ title: a!.title,content: "Updated ordering. The rationale is unknown.",tags: [],expectedVersion: 1 });
      const original = MongoKnowledgeSources.prototype.commitSourceSync,entered = latch(),resume = latch();
      vi.spyOn(MongoKnowledgeSources.prototype,"commitSourceSync").mockImplementationOnce(async function(this: MongoKnowledgeSources,cmd) {
        entered.release(); await resume.wait; return original.call(this,cmd);
      });
      const obsolete = call("syncSource",sp,{},409);
      try {
        await entered.wait;
        await call("updateSource",sp,{ ...input,configuration: { noteIds: [a!.id,c!.id] } });
      } finally { resume.release(); }
      await obsolete;
      await counts(f,{ knowledge_jobs: 1,knowledge_snapshots: 2,source_binding_versions: 3 });
      const latest = apiContract.syncSource.responses[200].parse(await call("syncSource",sp,{})).data;
      expect(latest.snapshots.map(s => s.externalResourceId)).toEqual([a!.id,c!.id]);
      expect(latest.source.currentSnapshotIds).toEqual(latest.snapshots.map(s => s.id));
      const history = apiContract.listSourceSnapshots.responses[200].parse(await call("listSourceSnapshots",sp)).data;
      expect(history).toEqual(expect.arrayContaining(first.snapshots));
      const jp = { ...p,jobId: latest.job!.id };
      const transition = MongoKnowledgeSources.prototype.updateJob;
      vi.spyOn(MongoKnowledgeSources.prototype,"updateJob").mockImplementation(async function(this: MongoKnowledgeSources,...args) {
        if (args[1].currentStage === "analysing") return "conflict";
        return transition.apply(this,args);
      });
      await call("runIngestionJob",jp,{},409);
      expect(await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId })).toMatchObject({ value: { currentStage: "extracting",progress: 45 } });
      await host.close();
      const answered = await inProcess(f.database,headers,async remote => {
        await remote("runIngestionJob",jp,{});
        const session = apiContract.createRefinementSession.responses[201].parse(await remote("createRefinementSession",p,{
          ingestionJobId: jp.jobId,title: "Ordering",objective: "Record the original reasons" },201)).data;
        return apiContract.answerRefinementQuestion.responses[200].parse(await remote("answerRefinementQuestion",{ ...p,sessionId: session.session.id },{
          expectedVersion: session.version,questionId: session.session.questions[0]!.id,text: "Ordering is required to preserve causality." })).data;
      });
      await inProcess(f.database,headers,async remote => {
        const rp = { ...p,sessionId: answered.session.id };
        expect(apiContract.getRefinementSession.responses[200].parse(await remote("getRefinementSession",rp)).data).toEqual(answered);
        const claim = answered.claims[0]!;
        const assessed = apiContract.assessRefinementEvidence.responses[200].parse(await remote("assessRefinementEvidence",rp,{
          expectedVersion: answered.version,target: "claim",targetId: claim.id,evidenceIds: claim.evidenceIds,
          rationale: "Checked against the original excerpt",status: "supported" })).data;
        expect(assessed.claims[0]).toMatchObject({ statement: claim.statement,verificationStatus: "supported" });
        expect(assessed.evidence).toEqual(answered.evidence);
        const next = apiContract.generateRefinementDraft.responses[200].parse(await remote("generateRefinementDraft",rp,{ expectedVersion: assessed.version })).data;
        expect(next.version).toBe(assessed.version+1);
        expect(next.session.answers).toEqual(answered.session.answers);
      });
      await counts(f,{ knowledge_jobs: 2,knowledge_snapshots: 4,knowledge_answers: 1,knowledge_refineries: 1,knowledge_assessments: 1 });
      expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:complete",resourceId: jp.jobId })).toBe(1);
    } finally { vi.restoreAllMocks(); await host.close(); }
  } finally { await f.close(); }
},60000);
