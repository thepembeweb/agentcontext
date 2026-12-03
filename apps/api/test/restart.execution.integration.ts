import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { IamPlatform,IamState, MongoInfrastructure, type Attribution } from "@agentcontext/adapters-mongodb";
import { modelId } from "@agentcontext/adapters-openai";
import { clock,timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { openDurableExecution } from "../src/durable-execution";
import { fixture,identity } from "./iam-fixture";
import { login } from "./iam-conformance";

const limits = { maxSteps: 30,maxDurationMs: 60000,maxToolInvocations: 2,maxRetries: 3,maxTotalTokens: 600000,maxCostUsdMicros: 1000000 };
async function startFixture() {
  const f = await fixture();
  try {
    const headers = await login(f.app);
    const created = await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers,
      payload: { type: "agent",name: "Durable execution",description: "" } });
    const workspaceId = apiContract.createWorkspace.responses[201].parse(created.json()).data.id;
    const actor = await identity(f,headers.cookie,workspaceId);
    await f.runtime.transaction("execution-fixtures",async tx => {
      const state = new IamState(tx,actor.organisationId);
      const scope = { organisationId: actor.organisationId,workspaceId,schemaVersion: 1 };
      const audit = { createdBy: actor.principalId,createdAt: timestamp };
      const archetype = { id: "knowledge",version: 1 };
      await state.insert("profile_bindings",{ ...scope,id: "agent",revision: 1,value: { organisationId: actor.organisationId,workspaceId,id: "agent",
        name: "Agent",description: "",status: "active",currentVersionId: "version-1",...audit,updatedAt: timestamp } });
      await state.insert("profile_versions",{ ...scope,value: { id: "version-1",agentProfileId: "agent",version: 1,...audit,archetype,
        skills: [],tools: [],modelConfiguration: { providerId: "openai",modelId,providerConfigurationVersion: 1,maxOutputTokens: 128 },
        policyReferences: [],connectorBindings: [],knowledgeScopes: [],executionLimits: limits } });
      await state.insert("exec_definitions",{ ...scope,kind: "archetype",value: { ...archetype,...audit,name: "Controlled knowledge",
        status: "active",description: "",category: "knowledge",graph: { id: "graph-knowledge",version: 1 },supportedCapabilities: ["knowledge"],requiredCapabilities: [] } });
    });
    const open = (runtime: MongoInfrastructure) => openDurableExecution(runtime,actor,1,{ clock,ids: { next: p => p+"-"+randomUUID() },ceilings: limits,
      providerId: "openai",modelId,model: { invoke: async () => { throw new Error("Admission must not dispatch"); } } });
    return { ...f,actor,execution: await open(f.runtime),open };
  } catch (error) { await f.close(); throw error; }
}
async function processRun(database: string, a: Attribution, id: string, advanceMs: number, barrier?: string, release?: () => Promise<void>) {
  const child = fork(new URL("./execution-process.ts",import.meta.url),[database,a.organisationId,a.workspaceId,a.principalId,a.sessionId,id,
    String(clock.now().getTime()+advanceMs),barrier ?? ""],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  let finished = false;
  try {
    const message = await Promise.race([once(child,"message").then(([m]) => m),
      exit.then(([code]) => { throw new Error("Execution worker exited before reporting: "+String(code)); })]);
    if (barrier) expect(message).toEqual({ point: barrier });
    if (release) {
      await release();
      const completion = once(child,"message").then(([m]) => m);
      child.send({ resume: true });
      const result = await Promise.race([completion,exit.then(() => { throw Error("Worker exited without settlement"); })]);
      finished = true;
      return result;
    }
    finished = !barrier;
    return message;
  } finally {
    if (!finished && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
}
it.each(["after-checkpoint","after-reservation","after-provider-entry","after-model-response","after-model-commit"])("recovers in another process after %s and counts actual provider entries",async point => {
  const f = await startFixture();
  try {
    const input = { agentProfileId: "agent",idempotencyKey: "once" };
    const [a,b] = await Promise.all([f.execution.admit(input),f.execution.admit(input)]);
    expect(a.id).toBe(b.id);
    await processRun(f.database,f.actor,a.id,0,point);
    const response = await processRun(f.database,f.actor,a.id,1001);
    const completes = point === "after-model-commit" || point === "after-checkpoint";
    expect(response.result).toMatchObject({ status: "updated",execution: { status: completes ? "succeeded" : "failed",workerAttempts: 2 } });
    for (const [name,count] of Object.entries({ exec_records: 1,exec_starts: 1,exec_models: 1,fixture_model_entries: point === "after-reservation" ? 0 : 1,
      exec_model_results: completes ? 1 : 0 })) expect(await f.db.collection(name).countDocuments({}),name).toBe(count);
    const { record,page } = await f.execution.store.observe(a.id,0);
    expect(page?.events.map(e => e.sequence)).toEqual(page?.events.map((_,i) => i+1));
    expect(await f.db.collection("exec_checkpoints").countDocuments({ executionId: a.id })).toBeGreaterThan(1);
    expect(await f.db.collection("exec_pending").countDocuments({ executionId: a.id })).toBeGreaterThan(0);
    const reservation = await f.db.collection("exec_models").findOne({ executionId: a.id });
    expect(reservation?.issuedAt === null).toBe(point === "after-reservation");
    if (completes) {
      expect(await f.execution.store.content(a.id,"result")).toBe("Controlled execution complete.");
      expect(record.budget.tokens.consumed).toBe(48);
      expect(record.budget.tokens.reserved).toBe(0);
    } else {
      expect(record.budget.tokens.reserved).toBe(300000);
      expect(record.budget.tokens.unknownUsage).toBe(true);
    }
  } finally { await f.close(); }
},60000);

it("settles incurred usage after cancellation while a provider response is pending",async () => {
  const f = await startFixture();
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "once" });
    const finished = await processRun(f.database,f.actor,e.id,0,"cancellable-provider",async () => {
      const current = await f.execution.store.findById(e.id);
      expect((await f.execution.store.requestCancellation(e.id,current.revision)).status).toBe("updated");
    });
    expect(finished.result).toMatchObject({ status: "updated",execution: { status: "cancelled" } });
    const current = await f.execution.store.findById(e.id);
    expect(current.budget.tokens.consumed).toBe(48);
    expect(current.budget.tokens.reserved).toBe(0);
    expect(await f.db.collection("fixture_model_entries").countDocuments({ executionId: e.id })).toBe(1);
    expect(await f.db.collection("exec_model_results").countDocuments({ executionId: e.id })).toBe(0);
    expect(await f.execution.store.content(e.id,"result")).toBeNull();
  } finally { await f.close(); }
},60000);

it("scans through unrelated changes, detects revoke-and-restore and fences a history gap",async () => {
  const f = await startFixture();
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "history" });
    const missing = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "history-gap" });
    const store = f.execution.store, actor = f.actor;
    const grant = { id: "execute-denial",workspaceId: actor.workspaceId,subjectId: actor.principalId,subjectType: "user" as const,resourceType: "agent" as const,
      resourceId: e.agentProfileId,actions: ["agent:execute" as const],effect: "deny" as const,createdBy: actor.principalId,createdAt: timestamp,expiresAt: null };
    const event = (id: string,action: string) => ({ organisationId: actor.organisationId,workspaceId: actor.workspaceId,id,actorId: actor.principalId,
      requestId: id,resourceType: "resource-grant" as const,resourceId: grant.id,timestamp,action,outcome: "success" as const,metadata: {} });
    async function unrelated(id: string) {
      await f.runtime.transaction("execution-history-fixture",async tx => {
        const state = new IamState(tx,actor.organisationId);
        await state.change(event(id,"user:update"),{ principalId: "another-user" });
      });
    }
    await unrelated("first");
    await unrelated("second");
    const first = await store.advanceHistory(e.id,1);
    expect(first.outcome).toBe("pending");
    expect(first.scanned).toBe(first.start+1);
    await unrelated("third");
    const cursors = f.db.collection("exec_continuity");
    const scope = { executionId: e.id,operationId: "continuation" };
    await cursors.updateOne(scope,{ $set: { watermark: first.watermark+100 } });
    await expect(store.advanceHistory(e.id,1)).rejects.toMatchObject({ code: "invalid_record" });
    await cursors.updateOne(scope,{ $set: { watermark: first.watermark } });
    await cursors.insertOne({ ...first,executionId: missing.id });
    await expect(store.advanceHistory(missing.id,1)).rejects.toMatchObject({ code: "invalid_record" });
    await cursors.deleteOne({ executionId: missing.id,operationId: "continuation" });
    await f.db.command({ collMod: "exec_continuity",validator: { scanned: { $lte: first.scanned } } });
    try { await expect(store.advanceHistory(e.id,1)).rejects.toMatchObject({ code: "invalid_record" }); }
    finally { await f.db.command({ collMod: "exec_continuity",validator: {} }); }
    expect(await cursors.findOne(scope)).toMatchObject({ scanned: first.scanned,outcome: "pending" });
    const other = await MongoInfrastructure.open(f.config);
    const second = await (async () => {
      try { return await (await f.open(other)).store.advanceHistory(e.id,1); } finally { await other.close(); }
    })();
    expect(second).toMatchObject({ watermark: first.watermark,outcome: "complete",scanned: first.watermark });
    await expect(store.acquireLease(e.id,"old-watermark",100)).rejects.toMatchObject({ code: "conflict" });
    async function setDenied(add: boolean) {
      return f.runtime.transaction("execution-grant-fixture",async tx => {
        const state = new IamState(tx,actor.organisationId),platform = new IamPlatform(state),rev = await state.revision();
        return add ? platform.addGrant(grant,event("added","resource-grant:add"),rev) :
          platform.removeGrant(actor.workspaceId,grant.id,event("removed","resource-grant:remove"),rev);
      });
    }
    expect(await setDenied(true)).toBe("created");
    await expect(store.observe(e.id,0)).rejects.toMatchObject({ code: "not_found" });
    expect(await setDenied(false)).toBe("updated");
    const interrupted = await store.advanceHistory(e.id,8);
    expect(interrupted.outcome).toBe("interrupted");
    expect(await store.recoverEligibility(e.id)).toBe("terminal");
    expect((await store.findById(e.id)).terminalOutcome).toMatchObject({ code: "AUTHORIZATION_REVOKED" });
    await f.db.collection("iam_changes").deleteOne({ organisationId: actor.organisationId,revision: first.start+1 });
    expect((await store.advanceHistory(missing.id,1)).outcome).toBe("gap");
    await expect(store.acquireLease(missing.id,"gapped",100)).rejects.toMatchObject({ code: "conflict" });
  } finally { await f.close(); }
},30000);
