import { expect,it } from "vitest";
import { MongoGraphState, MongoExecutionStore, MongoInfrastructure, type ExecutionAuthority } from "../src";
import { actor,workspace } from "./fixtures";
import { testDatabase,testSettings } from "./database";
import { executionConformance,executionFixture } from "./execution-conformance";

it("serializes claims and accounting between independent clients and preserves the original deadline",async () => {
  const f = await testDatabase(), second = await MongoInfrastructure.open(testSettings(f.database));
  try {
    const e = executionFixture();
    let ms = Date.parse(e.createdAt), id = 0;
    const clock = { now: () => new Date(ms) },ids = { next: (p: string) => p+"-"+ ++id };
    await f.db.collection("workspace_modes").insertOne(workspace);
    const authority: ExecutionAuthority = { async check(tx) {
      const locked = await tx.collection("workspace_modes").updateOne({ workspaceId: actor.workspaceId,organisationId: actor.organisationId,status: "active" },{ $inc: { fence: 1 } });
      if (locked.modifiedCount !== 1) throw new Error("Fixture authority unavailable");
      return { role: "owner",revision: 1,validUntil: ms+60000 };
    } };
    const a = new MongoExecutionStore(f.runtime,actor,1,authority,clock,ids), b = new MongoExecutionStore(second,actor,1,authority,clock,ids);
    await executionConformance({
      create: input => a.create(e,"key",input),acquire: worker => (worker === "one" ? a : b).acquireLease(e.id,worker,100),
      claim: (fence,revision) => b.transition(fence,revision,"running",null),
      reserve: (fence,id) => new MongoGraphState(id === "first" ? a : b,fence).reserve(id,{ maxTotalTokens: 80,maxCostUsdMicros: 80 }),
      checkpoint: (f,data) => new MongoGraphState(a,f).persistCheckpoint(data),
      history: f => new MongoGraphState(b,f).checkpoints(),
      input: () => a.content(e.id,"input"),result: () => b.content(e.id,"result"),
      events: async () => (await b.observe(e.id,0)).page?.events ?? [],
      release: f => a.releaseLease(f),renew: f => a.renewLease(f,100),
      cancel: revision => a.requestCancellation(e.id,revision),read: () => b.findById(e.id)
    },n => { ms += n; });
    const doc = await f.db.collection("exec_records").findOne({ executionId: e.id });
    expect(doc).toMatchObject({ epoch: 2,firstClaimMs: Date.parse(e.createdAt),deadlineMs: Date.parse(e.createdAt)+2000 });
    expect(await f.db.collection("exec_models").countDocuments({})).toBe(1);
    expect(await f.db.collection("exec_starts").countDocuments({})).toBe(1);
    expect(await a.content(e.id,"input")).toBe("original");
    expect(await a.observe(e.id,0)).toMatchObject({ page: { events: [{ type: "queued" },{ type: "running" },{ type: "checkpoint" },{ type: "model-reserved" },
      { type: "recovered" },{ type: "checkpoint" },{ type: "cancellation-requested" }] } });
    expect(await a.observe(e.id,999)).toMatchObject({ page: null });
    await expect(new MongoGraphState(a,doc!.lease).reserve("cancelled",{ maxTotalTokens: 1 })).rejects.toMatchObject({ code: "conflict" });
  } finally { await second.close(); await f.close(); }
});

it("rolls back admission, transition and reservation when their last writes fail",async () => {
  const f = await testDatabase();
  try {
    const e = executionFixture();
    const store = new MongoExecutionStore(f.runtime,actor,1,{ async check(tx) {
      if (!(await tx.collection("workspace_modes").updateOne({ organisationId: actor.organisationId,workspaceId: actor.workspaceId },{ $inc: { fence: 1 } })).modifiedCount) throw Error("Invalid scope");
      return { role: "owner",revision: 1,validUntil: Date.parse(e.createdAt)+60000 };
    } },{ now: () => new Date(e.createdAt) },{ next: prefix => prefix+"-rollback" });
    await f.db.collection("workspace_modes").insertOne(workspace);
    async function rejectWrite(collection: string,field: string,value: string,operation: () => Promise<unknown>) {
      await f.db.command({collMod: collection,validator: { [field]: { $ne: value } },validationLevel: "strict",validationAction: "error"});
      try { await expect(operation()).rejects.toThrow(); }
      finally { await f.db.command({collMod: collection,validator: {}}); }
    }
    await rejectWrite("audit_events","action","execution:start",() => store.create(e,"retry","private"));
    for (const name of ["exec_records","exec_content","exec_events","exec_traces","exec_starts","audit_events"]) {
      expect(await f.db.collection(name).countDocuments({}),name).toBe(0);
    }
    expect(await store.create(e,"retry","private")).toBe("created");
    const claim = await store.acquireLease(e.id,"worker",100);
    if (claim.status !== "acquired") throw Error("Lease not acquired");
    await rejectWrite("exec_events","value.type","running",() => store.transition(claim.lease,1,"running",null));
    expect(await store.findById(e.id)).toMatchObject({status: "queued",revision: 1,workerAttempts: 0});
    expect((await store.transition(claim.lease,1,"running",null)).status).toBe("updated");
    const graph = new MongoGraphState(store,claim.lease);
    await rejectWrite("exec_traces","value.detail.kind","model-reservation",() => graph.reserve("one",{ maxTotalTokens: 80,maxCostUsdMicros: 80 }));
    expect(await f.db.collection("exec_models").countDocuments({})).toBe(0);
    expect(await f.db.collection("exec_events").countDocuments({ "value.type": "model-reserved" })).toBe(0);
    expect((await store.findById(e.id)).budget.tokens.reserved).toBe(0);
    expect(await graph.reserve("one",{ maxTotalTokens: 80,maxCostUsdMicros: 80 })).toBe("reserved");
    const hash = "a".repeat(64);
    await graph.markModelIssue("one",hash);
    const at = e.createdAt, value = { outcome: { kind: "text" as const,text: "controlled" },metadata: { modelCallId: "one",
      executionId: e.id,organisationId: e.organisationId,workspaceId: e.workspaceId,agentProfileId: e.agentProfileId,
      agentProfileVersionId: e.compositionSnapshot.agentProfileVersionId,agentProfileVersion: e.compositionSnapshot.agentProfileVersion,
      providerId: "controlled",modelId: "fixture",startedAt: at,completedAt: at,latencyMs: 0 },attempts: [{ attempt: 1,startedAt: at,
        completedAt: at,latencyMs: 0,finishReason: "text" as const,usage: { inputTokens: 4,outputTokens: 2,totalTokens: 6,costUsdMicros: 8,provenance: "scripted" as const } }],
      usage: { inputTokens: 4,outputTokens: 2,totalTokens: 6,costUsdMicros: 8,provenance: "scripted" as const },usageComplete: true };
    await rejectWrite("exec_model_results","callId","one",() => graph.completeModel("one",hash,value));
    expect(await f.db.collection("exec_model_results").countDocuments({})).toBe(0);
    expect(await f.db.collection("exec_events").countDocuments({ "value.type": "model-settled" })).toBe(0);
    expect((await store.findById(e.id)).budget.tokens).toMatchObject({ reserved: 80,consumed: 0 });
    await graph.completeModel("one",hash,value);
    await graph.completeModel("one",hash,value);
    expect((await store.findById(e.id)).budget.tokens).toMatchObject({ reserved: 0,consumed: 6 });
    expect(await f.db.collection("exec_model_results").countDocuments({})).toBe(1);
  } finally { await f.close(); }
});
