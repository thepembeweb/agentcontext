import { fork } from "node:child_process";
import { once } from "node:events";
import { expect,it,vi } from "vitest";
import { canonicalFailure,createIngestionFixture } from "./ingestion-conformance";
import { apiContract } from "@agentcontext/contracts";
import { openDurableIam } from "../src/durable-iam";
import type { ControlledKnowledgeOptions } from "../src/durable-knowledge";
import { bootstrap,latch,options } from "./iam-fixture";
import { MongoInfrastructure,MongoKnowledgeSources } from "@agentcontext/adapters-mongodb";
import { credentials,login } from "./iam-conformance";
import { client } from "./knowledge-conformance";
import { inProcess } from "./knowledge-process-client";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";

async function withJob(work: (context: Awaited<ReturnType<typeof jobFixture>>) => Promise<void>,knowledge: ControlledKnowledgeOptions = {}) {
  const f = await testDatabase();
  try {
    await bootstrap(f.runtime);
    const host = await openDurableIam(testSettings(f.database),{ ...options,knowledge });
    try { await work(await jobFixture(host,f)); } finally { vi.restoreAllMocks(); await host.close(); }
  } finally { await f.close(); }
}
async function jobFixture(host: Awaited<ReturnType<typeof openDurableIam>>,f: Awaited<ReturnType<typeof testDatabase>>) {
  const headers = await login(host.app),call = client(host.app,headers);
  return { f,host,headers,call,...await createIngestionFixture(call) };
}

it("settles the canonical system failure after an admitted start",async () => {
  await withJob(async ({ f,call,jp }) => {
    await canonicalFailure(call,jp);
    expect(await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId })).toMatchObject({
      value: { status: "failed",currentStage: "failed",error: { code: "EXECUTION_INTERRUPTED" } } });
    expect(await f.db.collection("audit_events").find({ action: "ingestion:fail" }).toArray()).toMatchObject([
      { actorId: null,resourceId: jp.jobId,outcome: "failure" } ]);
    expect(await f.db.collection("knowledge_job_evidence").countDocuments()).toBe(0);
  });
},30000);

const brokenExtractor = { processSnapshot: () => { throw new Error("Synthetic local extraction failure"); } };
type Observation = ReturnType<MongoKnowledgeSources["prepareRunningFailure"]>;

it("recovers a committed observation after lost acknowledgement and a process restart, then retries exactly once",async () => {
  await withJob(async ({ f,call,headers,jp,job }) => {
    const config = { ...testSettings(f.database),appName: "m63-failure-recovery",retries: 0 };
    const observer = await MongoInfrastructure.open(config);
    let replay!: Observation;
    const recovered = vi.spyOn(MongoInfrastructure.prototype,"readRecoveryReceipt");
    vi.spyOn(MongoKnowledgeSources.prototype,"failRunningJob").mockImplementationOnce(async function(this: MongoKnowledgeSources,prior,next,event) {
      const invalid = [
        () => this.prepareRunningFailure({ ...prior,id: "other" },next,event),
        () => this.prepareRunningFailure({ ...prior,sourceId: "other" },next,event),
        () => this.prepareRunningFailure({ ...prior,attempt: prior.attempt+1 },next,event),
        () => this.prepareRunningFailure({ ...prior,snapshotIds: [] },next,event),
        () => this.prepareRunningFailure(prior,{ ...next,error: null },event),
        ...[{ action: "ingestion:complete" },{ actorId: job.id },{ outcome: "success" as const },{ requestId: "other" },
          { organisationId: "other" },{ workspaceId: "other" },{ metadata: { content: "private" } }].map(fields =>
          () => this.prepareRunningFailure(prior,next,{ ...event,...fields })),
        () => new MongoKnowledgeSources(this.request,[]).prepareRunningFailure(prior,next,event)
      ];
      for (const prepare of invalid) expect(prepare).toThrow();
      const conflict = this.prepareRunningFailure(prior,next,{ ...event,id: "different-observation" });
      replay = this.prepareRunningFailure(prior,next,event);
      // Isolate binding provenance from the job-value and revision comparisons.
      const jobs = f.db.collection("knowledge_jobs"),original = (await jobs.findOne({ id: prior.id }))!;
      await jobs.updateOne({ _id: original._id },{ $inc: { bindingVersion: 1 } });
      try { expect(await replay(f.runtime)).toBe("conflict"); }
      finally { await jobs.updateOne({ _id: original._id },{ $set: { bindingVersion: original.bindingVersion } }); }
      // Change caller-owned nested values after capture. Both the retry and its fingerprint use the original.
      prior.snapshotIds.length = 0; next.id = "other"; event.action = "other";
      await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
        appName: config.appName,failCommands: ["commitTransaction"],writeConcernError: { code: 64,errmsg: "lost acknowledgement" },
        errorLabels: ["UnknownTransactionCommitResult"] } });
      const result = await replay(observer);
      expect(await conflict(f.runtime)).toBe("conflict");
      return result;
    });
    try {
      await call("runIngestionJob",jp,{},409);
      expect(recovered).toHaveBeenCalledTimes(1);
      const receipt = await f.db.collection("knowledge_receipts").findOne({ action: "job-fail" });
      expect(receipt?.failure).toMatchObject({ jobId: job.id,sourceId: job.sourceId,attempt: 1,stageRevision: 4 });
      await inProcess(f.database,headers,async remote => {
        const failed = apiContract.getIngestionJob.responses[200].parse(await remote("getIngestionJob",jp)).data;
        expect(failed).toMatchObject({ status: "failed",completedAt: receipt!.failure.completedAt,snapshotIds: job.snapshotIds });
        const retried = apiContract.retryIngestionJob.responses[200].parse(await remote("retryIngestionJob",jp,{})).data;
        expect(retried).toMatchObject({ attempt: 2,status: "queued",snapshotIds: job.snapshotIds,sourceId: job.sourceId });
        expect(await replay(f.runtime)).toBe("updated");
      });
      const other = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
      try {
        const update = MongoKnowledgeSources.prototype.updateJob;
        vi.spyOn(MongoKnowledgeSources.prototype,"updateJob").mockImplementation(async function(this: MongoKnowledgeSources,...args) {
          if (args[1].currentStage === "analysing") {
            expect(await replay(f.runtime)).toBe("updated");
            expect(await f.db.collection("knowledge_jobs").findOne({ id: job.id })).toMatchObject({ value: { status: "running",attempt: 2 } });
          }
          return update.apply(this,args);
        });
        await client(other.app,headers)("runIngestionJob",jp,{});
      } finally { await other.close(); }
      expect(await replay(f.runtime)).toBe("updated");
      expect(await f.db.collection("knowledge_jobs").findOne({ id: job.id })).toMatchObject({ value: { status: "completed",attempt: 2 } });
      expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:fail" })).toBe(1);
      expect(await f.db.collection("knowledge_receipts").countDocuments({ action: "job-fail" })).toBe(1);
      expect(await f.db.collection("knowledge_job_evidence").countDocuments()).toBe(2);
    } finally { await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" }); await observer.close(); }
  },brokenExtractor);
},30000);

it.each(["complete","cancel","logout","deny-source","rebind"] as const)("settles held failure correctly after independent %s",async action => {
  await withJob(async ({ f,call,headers,jp,job,p,sp,owner }) => {
    const other = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    const entered = latch(),release = latch(),remote = client(other.app,headers);
    vi.spyOn(MongoKnowledgeSources.prototype,"failRunningJob").mockImplementationOnce(async function(this: MongoKnowledgeSources,...args) {
      const settle = this.prepareRunningFailure(...args);
      entered.release(); await release.wait;
      return settle(this.request.runtime);
    });
    const pending = call("runIngestionJob",jp,{},409);
    const snapshots = await f.db.collection("knowledge_snapshots").find().toArray();
    try {
      await entered.wait;
      if (action === "complete") await remote("runIngestionJob",jp,{});
      if (action === "cancel") await remote("cancelIngestionJob",jp,{});
      if (action === "logout") await remote("logout",{},{},204);
      if (action === "deny-source") await remote("createResourceGrant",p,{ subjectType: "user",subjectId: owner,
        resourceType: "knowledge-source",resourceId: job.sourceId,actions: ["knowledge:read"],effect: "deny",expiresAt: null },201);
      if (action === "rebind") {
        const note = apiContract.createQuickNote.responses[201].parse(await remote("createQuickNote",p,{ title: "Replacement",content: "New.",tags: [] },201)).data;
        await remote("updateSource",sp,{ name: "Notes",type: "quick-notes",connectorId: null,configuration: { noteIds: [note.id] } });
      }
    } finally { release.release(); await other.close(); }
    expect(await pending).not.toHaveProperty("data");
    const failed = !["complete","cancel"].includes(action);
    expect(await f.db.collection("knowledge_jobs").findOne({ id: job.id })).toMatchObject({ value: { attempt: 1,
      status: failed ? "failed" : action === "complete" ? "completed" : "cancelled",snapshotIds: job.snapshotIds } });
    expect(await f.db.collection("knowledge_snapshots").find().toArray()).toEqual(snapshots);
    expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:fail" })).toBe(Number(failed));
    expect(await f.db.collection("knowledge_receipts").countDocuments({ action: "job-fail" })).toBe(Number(failed));
    expect(await f.db.collection("knowledge_job_evidence").countDocuments()).toBe(action === "complete" ? 2 : 0);
  },brokenExtractor);
},30000);

it.each(["complete","cancel"] as const)("rejects protected %s when the observed failure wins first",async action => {
  await withJob(async ({ f,call,headers,jp }) => {
    const other = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    const ready = latch(),release = latch(),held = latch(),resume = latch();
    vi.spyOn(MongoKnowledgeSources.prototype,"failRunningJob").mockImplementationOnce(async function(this: MongoKnowledgeSources,...args) {
      const settle = this.prepareRunningFailure(...args);
      ready.release(); await release.wait; return settle(this.request.runtime);
    });
    const pending = call("runIngestionJob",jp,{},409);
    try {
      await ready.wait;
      const update = MongoKnowledgeSources.prototype.updateJob;
      vi.spyOn(MongoKnowledgeSources.prototype,"updateJob").mockImplementationOnce(async function(this: MongoKnowledgeSources,...args) {
        held.release(); await resume.wait; return update.apply(this,args);
      });
      const losing = client(other.app,headers)(action === "complete" ? "runIngestionJob" : "cancelIngestionJob",jp,{},409);
      await held.wait; release.release(); await pending; resume.release(); await losing;
      expect(await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId })).toMatchObject({ value: { status: "failed",attempt: 1 } });
      expect(await f.db.collection("knowledge_job_evidence").countDocuments()).toBe(0);
      expect(await f.db.collection("audit_events").countDocuments({ action: { $in: ["ingestion:cancel","ingestion:complete","ingestion:fail"] } })).toBe(1);
    } finally { release.release(); resume.release(); await other.close(); }
  },brokenExtractor);
},30000);

it("rolls back job, timestamp and audit when failure receipt insertion fails",async () => {
  await withJob(async ({ f,host,headers,jp }) => {
    await f.db.command({ collMod: "knowledge_receipts",validator: { action: { $ne: "job-fail" } } });
    const path = apiContract.runIngestionJob.path.replace(":id",jp.id).replace(":jobId",jp.jobId);
    const res = await host.app.inject({ method: "POST",url: path,headers,payload: {} });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId })).toMatchObject({ value: {
      status: "running",currentStage: "extracting",attempt: 1,completedAt: null,error: null } });
    for (const [table,filter] of [["knowledge_receipts",{ action: "job-fail" }],["audit_events",{ action: "ingestion:fail" }],
      ["knowledge_job_evidence",{}]] as const) expect(await f.db.collection(table).countDocuments(filter)).toBe(0);
  },brokenExtractor);
},30000);

it("fences held protected stage installation after membership removal without inventing a failure",async () => {
  await withJob(async ({ f,call,p,jp }) => {
    const other = await openDurableIam(testSettings(f.database),{ ...options,knowledge: {} });
    const entered = latch(),release = latch();
    try {
      const added = apiContract.addMember.responses[201].parse(await call("addMember",p,{ email: "processor@example.test",role: "owner" },201)).data;
      const temp = await login(other.app,added.user.email,added.temporaryPassword!);
      const rotation = await other.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temp,
        payload: { currentPassword: added.temporaryPassword,newPassword: "Synthetic-processor-password" } });
      const processor = client(other.app,credentials(rotation)),update = MongoKnowledgeSources.prototype.updateJob;
      vi.spyOn(MongoKnowledgeSources.prototype,"updateJob").mockImplementation(async function(this: MongoKnowledgeSources,...args) {
        if (args[1].currentStage === "analysing") { entered.release(); await release.wait; }
        return update.apply(this,args);
      });
      const pending = processor("runIngestionJob",jp,{},409);
      await Promise.race([entered.wait,pending.then(() => { throw new Error("Processor ended before its stage barrier"); })]);
      await call("removeMember",{ ...p,memberId: added.membership.id },undefined,204);
      release.release(); expect(await pending).not.toHaveProperty("data");
      await processor("getIngestionJob",jp,undefined,404);
      expect(await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId })).toMatchObject({ value: { status: "running",currentStage: "extracting" } });
      expect(await f.db.collection("knowledge_job_evidence").countDocuments()).toBe(0);
      expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:fail" })).toBe(0);
    } finally { release.release(); await other.close(); }
  });
},30000);

it.each(["recover","fail"] as const)("preserves an extracting attempt after actual child termination and can %s under fresh admission",async outcome => {
  await withJob(async ({ f,headers,jp,call }) => {
    const child = fork(new URL("./knowledge-process.ts",import.meta.url),[f.database,"hold-extraction"],{
      execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
    const exit = once(child,"exit"),earlyExit = exit.then(() => { throw new Error("Processor exited before checkpoint"); });
    try {
      const [address] = await Promise.race([once(child,"message"),earlyExit]);
      const checkpoint = once(child,"message");
      const path = apiContract.runIngestionJob.path.replace(":id",jp.id).replace(":jobId",jp.jobId);
      const request = fetch(String(address)+path,{ method: "POST",headers: { ...headers,"content-type": "application/json" },body: "{}" }).catch(() => null);
      const [held] = await Promise.race([checkpoint,earlyExit,request.then(() => { throw new Error("Missing extraction checkpoint"); })]);
      expect(held).toEqual({ extracting: jp.jobId });
    } finally { child.kill(); await exit; }
    expect(await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId })).toMatchObject({ value: { status: "running",attempt: 1,currentStage: "extracting" } });
    expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:fail" })).toBe(0);
    if (outcome === "recover") await inProcess(f.database,headers,remote => remote("runIngestionJob",jp,{}));
    else await call("runIngestionJob",jp,{},409);
    const row = await f.db.collection("knowledge_jobs").findOne({ id: jp.jobId });
    expect(row).toMatchObject({ value: { status: outcome === "recover" ? "completed" : "failed",attempt: 1 } });
    expect(await f.db.collection("knowledge_receipts").countDocuments({ action: "job-resume" })).toBe(1);
    expect(await f.db.collection("knowledge_job_evidence").countDocuments()).toBe(outcome === "recover" ? 2 : 0);
    expect(await f.db.collection("audit_events").countDocuments({ action: "ingestion:fail" })).toBe(outcome === "recover" ? 0 : 1);
  },brokenExtractor);
},30000);
