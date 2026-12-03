import { expect,it } from "vitest";
import { MongoGraphState, MongoExecutionStore, MongoInfrastructure, type ExecutionAuthority, type Diagnostic } from "../src";
import { actor,workspace } from "./fixtures";
import { testDatabase,testSettings } from "./database";
import { executionConformance,executionFixture,native } from "./execution-conformance";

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
    const value = response(e,"one");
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

it("rolls back a renewal that reaches the original lease expiry during the database write",async () => {
  const f = await testDatabase();
  try {
    const e = executionFixture(),base = Date.parse(e.createdAt);
    const authority: ExecutionAuthority = { check: async () => ({ role: "owner",revision: 1,validUntil: base+60000 }) };
    let id = 0;
    const ids = { next: (prefix: string) => prefix+"-"+ ++id };
    const initial = new MongoExecutionStore(f.runtime,actor,1,authority,{ now: () => new Date(base) },ids);
    await initial.create(e,"renew-boundary");
    const acquired = await initial.acquireLease(e.id,"original",100);
    if (acquired.status !== "acquired") throw Error("Expected original lease");
    expect((await initial.transition(acquired.lease,1,"running",null)).status).toBe("updated");
    // Read while eligible, stage a longer lease, then reach equality on the final transaction clock check.
    const times = [base+50,base+50];
    const renewal = new MongoExecutionStore(f.runtime,actor,1,authority,{ now: () => new Date(times.shift() ?? base+100) },ids);
    await expect(renewal.renewLease(acquired.lease,1000)).rejects.toMatchObject({ code: "conflict" });
    expect(await f.db.collection("exec_records").findOne({ executionId: e.id })).toMatchObject({
      epoch: 1,firstClaimMs: base,lease: { expiresAt: new Date(base+100).toISOString() }
    });
    expect(await renewal.acquireLease(e.id,"replacement",100)).toMatchObject({ status: "acquired",lease: { fencingToken: 2 } });
  } finally { await f.close(); }
});

function response(e: ReturnType<typeof executionFixture>,callId: string) {
  const at = e.createdAt;
  return { outcome: { kind: "text" as const,text: "controlled" },metadata: { modelCallId: callId,
      executionId: e.id,organisationId: e.organisationId,workspaceId: e.workspaceId,agentProfileId: e.agentProfileId,
      agentProfileVersionId: e.compositionSnapshot.agentProfileVersionId,agentProfileVersion: e.compositionSnapshot.agentProfileVersion,
      providerId: "controlled",modelId: "fixture",startedAt: at,completedAt: at,latencyMs: 0 },attempts: [{ attempt: 1,startedAt: at,
        completedAt: at,latencyMs: 0,finishReason: "text" as const,usage: { inputTokens: 4,outputTokens: 2,totalTokens: 6,costUsdMicros: 8,provenance: "scripted" as const } }],
      usage: { inputTokens: 4,outputTokens: 2,totalTokens: 6,costUsdMicros: 8,provenance: "scripted" as const },usageComplete: true };
}

async function accountingFixture() {
  const f = await testDatabase(), e = executionFixture();
  let now = Date.parse(e.createdAt), id = 0;
  const clock = { now: () => new Date(now) }, ids = { next: (p: string) => p+"-"+ ++id };
  const config = { ...testSettings(f.database),appName: "historical-"+f.database.slice(-12) };
  const diagnostics: Diagnostic[] = [];
  const second = await MongoInfrastructure.open(config,event => diagnostics.push(event));
  const authority: ExecutionAuthority = { check: async () => ({ role: "owner",revision: 1,validUntil: now+60000 }) };
  const store = (runtime: MongoInfrastructure,who = actor) => new MongoExecutionStore(runtime,who,1,authority,clock,ids);
  const a = store(f.runtime), b = store(second);
  try {
    await a.create(e,"key","controlled");
    const claim = await a.acquireLease(e.id,"original",100);
    if (claim.status !== "acquired") throw Error("Missing first lease");
    expect((await a.transition(claim.lease,1,"running",null)).status).toBe("updated");
    return { ...f,e,a,b,store,config,diagnostics,first: claim.lease,advance: () => { now += 101; },
      close: async () => { await second.close(); await f.close(); } };
  } catch (error) { await second.close(); await f.close(); throw error; }
}

it("validates historical provenance and commits concurrent receipts once alongside live work",async () => {
  const f = await accountingFixture(), { e,first,a,b } = f;
  try {
    const g = new MongoGraphState(a,first), other = new MongoGraphState(b,first);
    const hash = "a".repeat(64), value = response(e,"one");
    expect(await g.reserve("one",{ maxTotalTokens: 80,maxCostUsdMicros: 80 })).toBe("reserved");
    expect(await g.reconcile("one",value,hash,"unused")).toBe("conflict");
    const proof = await g.markModelIssue("one",hash);
    for (const field of ["organisationId","workspaceId","principalId","sessionId"]) {
      const foreign = new MongoGraphState(f.store(f.runtime,{ ...actor,[field]: "other" }),first);
      await expect(foreign.reconcile("one",value,hash,proof)).rejects.toMatchObject({ code: "not_found" });
    }
    for (const field of ["modelCallId","executionId","organisationId","workspaceId","agentProfileId","agentProfileVersionId","providerId","modelId","providerConfigurationVersion"]) {
      const metadata = { ...value.metadata,[field]: field === "providerConfigurationVersion" ? 2 : "other" };
      expect(await g.reconcile("one",{ ...value,metadata },hash,proof),field).toBe("unavailable");
    }
    expect(await g.reconcile("missing",value,hash,proof)).toBe("unavailable");
    expect(await g.reconcile("one",value,"b".repeat(64),proof)).toBe("conflict");
    expect(await g.reconcile("one",value,hash,"unused")).toBe("conflict");
    for (const field of ["leaseId","workerId"]) expect(await new MongoGraphState(a,{ ...first,[field]: "unused" })
      .reconcile("one",value,hash,proof)).toBe("conflict");
    expect(await new MongoGraphState(a,{ ...first,fencingToken: 22 }).reconcile("one",value,hash,proof)).toBe("unavailable");
    const invalid = structuredClone(value);
    invalid.attempts[0]!.usage.inputTokens = -1;
    expect(() => g.reconcile("one",invalid,hash,proof)).toThrow();
    expect(await f.db.collection("exec_events").countDocuments({ "value.type": "model-settled" })).toBe(0);

    f.advance();
    const next = await b.acquireLease(e.id,"replacement",100);
    if (next.status !== "acquired") throw Error("Missing second lease");
    const submitted = structuredClone(value);
    const settlement = g.reconcile("one",submitted,hash,proof);
    submitted.attempts[0]!.usage.inputTokens = 999;
    const [firstAck,secondAck,work] = await Promise.all([settlement,other.reconcile("one",value,hash,proof),b.transition(next.lease,2,"running",null)]);
    expect([firstAck,secondAck].sort()).toEqual(["reconciled","unchanged"]);
    expect(work.status).toBe("updated");
    const incompatible = structuredClone(value);
    incompatible.attempts[0]!.usage.costUsdMicros++;
    expect(await g.reconcile("one",incompatible,hash,proof)).toBe("conflict");
    expect(await f.db.collection("exec_records").findOne({ executionId: e.id })).toMatchObject({ lease: next.lease,epoch: 2,
      value: { status: "running",workerAttempts: 2,budget: { revision: 2,tokens: { consumed: 6,reserved: 0 },costUsdMicros: { consumed: 8 } } } });
    expect(await f.db.collection("exec_events").countDocuments({ "value.type": "model-settled" })).toBe(1);
    expect(await f.db.collection("exec_traces").countDocuments({ "value.detail.kind": "model-settlement" })).toBe(1);
    for (const coll of ["exec_model_results","exec_checkpoints"]) expect(await f.db.collection(coll).countDocuments({})).toBe(0);
  } finally { await f.close(); }
});

it("recovers a committed historical receipt after a lost majority acknowledgement",async () => {
  const f = await accountingFixture(), admin = f.db.admin(), config = { ...f.config,retries: 0,appName: f.config.appName+"-ack" };
  const writer = await MongoInfrastructure.open(config);
  try {
    const graph = new MongoGraphState(f.store(writer),f.first), hash = "a".repeat(64), result = response(f.e,"one");
    await graph.reserve("one",{ maxTotalTokens: 80,maxCostUsdMicros: 80 });
    const proof = await graph.markModelIssue("one",hash);
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { failCommands: ["commitTransaction"],appName: config.appName,
      writeConcernError: { code: 64,errmsg: "controlled lost acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
    await expect(graph.reconcile("one",result,hash,proof)).rejects.toMatchObject({ code: "unknown_outcome" });
    await writer.close();
    const fresh = await MongoInfrastructure.open(f.config);
    try { expect(await new MongoGraphState(f.store(fresh),f.first).reconcile("one",result,hash,proof)).toBe("unchanged"); }
    finally { await fresh.close(); }
    expect((await f.a.findById(f.e.id)).budget.tokens).toMatchObject({ reserved: 0,consumed: 6 });
    expect(await f.db.collection("exec_events").countDocuments({ "value.type": "model-settled" })).toBe(1);
    expect(await f.db.collection("exec_models").countDocuments({})).toBe(1);
    expect(await f.db.collection("exec_model_results").countDocuments({})).toBe(0);
  } finally { await admin.command({ configureFailPoint: "failCommand",mode: "off" }); await writer.close(); await f.close(); }
});

it("detaches constructor identities and snapshots each queued command before a retried transaction",async () => {
  const f = await accountingFixture(), { e,a,b,first } = f;
  const admin = f.db.admin();
  try {
    const caller = { ...first }, graph = new MongoGraphState(b,caller);
    expect(graph.fence).not.toBe(caller);
    expect(Object.isFrozen(graph.fence)).toBe(true);
    expect(Reflect.set(graph.fence,"workerId","unused")).toBe(false);
    expect(Reflect.set(caller,"workerId","unused")).toBe(true);
    let resume!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; }), admission = new Promise<void>(resolve => { entered = resolve; });
    const blocked = b.withExecution(e.id,"observe",async () => { entered(); await held; });
    await admission;
    const submittedFence = { ...first };
    const command = native("parent",null);
    const checkpoint = graph.persistCheckpoint(command);
    const checkOwner = b.withExecution(e.id,"work",async u => u.row.lease!.workerId,submittedFence);
    Reflect.set(submittedFence,"workerId","unused");
    Reflect.set(command,"id","unused");
    Reflect.set(command.graph,"version",77);
    try {
      await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { failCommands: ["insert"],appName: f.config.appName,
        errorCode: 112,errorLabels: ["TransientTransactionError"] } });
    } finally { resume(); }
    await blocked;
    expect(await checkpoint).toBe("persisted");
    expect(await checkOwner).toBe(first.workerId);
    expect(f.diagnostics).toContainEqual(expect.objectContaining({ operation: "execution-work",bodyCalls: 2,result: "committed" }));
    expect(await f.db.collection("exec_checkpoints").findOne({ executionId: e.id })).toMatchObject({
      value: { id: "parent",workerId: first.workerId,leaseId: first.leaseId,fencingToken: 1,graph: { version: 1 } } });
    f.advance();
    const next = await a.acquireLease(e.id,"replacement",100);
    if (next.status !== "acquired") throw Error("Missing replacement");
    expect((await a.transition(next.lease,2,"running",null)).status).toBe("updated");
    const tracked = ["exec_checkpoints","exec_pending","exec_events","exec_traces","exec_models","exec_model_results","exec_attempts","exec_invocations","exec_approvals","exec_evidence","audit_events","exec_content"];
    const counts = () => Promise.all(tracked.map(name => f.db.collection(name).countDocuments({})));
    const before = await counts();
    await expect(graph.persistCheckpoint(native("child","parent"))).rejects.toMatchObject({ code: "conflict" });
    await expect(graph.reserve("stale",{ maxTotalTokens: 1,maxCostUsdMicros: 1 })).rejects.toMatchObject({ code: "conflict" });
    await expect(b.stageResult(first,"unused")).rejects.toMatchObject({ code: "conflict" });
    expect(await b.renewLease(first,100)).toBeNull();
    expect(await b.releaseLease(first)).toBe(false);
    expect(await b.transition(first,3,"failed",{ status: "failed",code: "HANDLER_FAILED",message: "unused" })).toMatchObject({ status: "stale_lease" });
    expect(await counts()).toEqual(before);
    expect(await f.db.collection("exec_records").findOne({ executionId: e.id })).toMatchObject({ lease: next.lease,epoch: 2,value: { revision: 3 } });
    const outcome = { status: "failed" as const,code: "HANDLER_FAILED" as const,message: "original outcome" };
    const ending = a.transition(next.lease,3,"failed",outcome);
    outcome.message = "unused";
    expect(await ending).toMatchObject({ status: "updated",execution: { terminalOutcome: { message: "original outcome" } } });
  } finally { await admin.command({ configureFailPoint: "failCommand",mode: "off" }); await f.close(); }
});
