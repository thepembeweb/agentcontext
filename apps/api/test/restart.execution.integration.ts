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
import { credentials,login } from "./iam-conformance";

const limits = { maxSteps: 30,maxDurationMs: 60000,maxToolInvocations: 2,maxRetries: 3,maxTotalTokens: 600000,maxCostUsdMicros: 1000000 };
async function startFixture(member = false) {
  const f = await fixture();
  try {
    const admin = await login(f.app);
    let headers = admin;
    const created = await f.app.inject({ method: "POST",url: apiContract.createWorkspace.path,headers: admin,
      payload: { type: "agent",name: "Durable execution",description: "" } });
    const workspaceId = apiContract.createWorkspace.responses[201].parse(created.json()).data.id;
    let membershipId = "";
    if (member) {
      const added = await f.app.inject({ method: "POST",url: "/api/v1/workspaces/"+workspaceId+"/members",headers: admin,
        payload: { email: "worker@example.test",role: "owner" } });
      const createdMember = apiContract.addMember.responses[201].parse(added.json()).data;
      membershipId = createdMember.membership.id;
      const temporary = await login(f.app,createdMember.user.email,createdMember.temporaryPassword);
      const rotated = await f.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: temporary,
        payload: { currentPassword: createdMember.temporaryPassword,newPassword: "Controlled-member-secret" } });
      headers = credentials(rotated);
    }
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
    const open = (runtime: MongoInfrastructure, who = actor) => openDurableExecution(runtime,who,1,{ clock,ids: { next: p => p+"-"+randomUUID() },ceilings: limits,
      providerId: "openai",modelId,model: { invoke: async () => { throw new Error("Admission must not dispatch"); } } });
    return { ...f,admin,headers,membershipId,actor,execution: await open(f.runtime),open };
  } catch (error) { await f.close(); throw error; }
}
async function processRun(database: string, a: Attribution, id: string, advanceMs: number, barrier?: string, release?: () => Promise<void | number>) {
  const child = fork(new URL("./execution-process.ts",import.meta.url),[database,a.organisationId,a.workspaceId,a.principalId,a.sessionId,id,
    String(clock.now().getTime()+advanceMs),barrier ?? ""],{ execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const exit = once(child,"exit");
  let finished = false;
  try {
    const message = await Promise.race([once(child,"message").then(([m]) => m),
      exit.then(([code]) => { throw new Error("Execution worker exited before reporting: "+String(code)); })]);
    if (barrier) expect(message).toEqual({ point: barrier });
    if (release) {
      const advanceMs = await release();
      const completion = once(child,"message").then(([m]) => m);
      child.send({ resume: true,advanceMs });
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

it("classifies an actual password change against both initiating principals",async () => {
  const f = await startFixture(true);
  try {
    const member = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "member-history" });
    const adminActor = await identity(f,f.admin.cookie,f.actor.workspaceId);
    const attribution = { ...adminActor };
    const opening = f.open(f.runtime,attribution);
    Object.assign(attribution,{ organisationId: "unused",workspaceId: "unused",principalId: "unused",sessionId: "unused" });
    const adminHost = await opening;
    expect(adminHost.store.actor).toEqual(adminActor);
    expect(Object.isFrozen(adminHost.store.actor)).toBe(true);
    const other = await adminHost.admit({ agentProfileId: "agent",idempotencyKey: "admin-history" });
    const session = await f.db.collection("iam_sessions").findOne({ id: f.actor.sessionId });
    const pinned = await f.db.collection("exec_records").findOne({ executionId: member.id });
    const changed = await f.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: f.headers,
      payload: { currentPassword: "Controlled-member-secret",newPassword: "Changed-controlled-member-secret" } });
    expect(changed.statusCode).toBe(200);
    const replacement = await identity(f,credentials(changed).cookie,f.actor.workspaceId);
    expect(replacement.sessionId).not.toBe(f.actor.sessionId);
    expect(await f.db.collection("iam_credentials").findOne({ userId: f.actor.principalId })).toMatchObject({ credentialVersion: session!.credentialVersion+1 });
    expect((await f.db.collection("iam_sessions").findOne({ id: f.actor.sessionId }))?.revokedAt).toBeTruthy();
    const history = await f.db.collection("iam_changes").find({ organisationId: f.actor.organisationId,revision: { $gt: pinned!.authorityRevision },
      principalId: f.actor.principalId,operation: "password:change" }).toArray();
    expect(history).toHaveLength(1);
    const newHost = await f.open(f.runtime,replacement);
    expect(await newHost.store.advanceHistory(member.id)).toMatchObject({ outcome: "interrupted",scanned: history[0]!.revision });
    expect(await adminHost.store.advanceHistory(other.id)).toMatchObject({ outcome: "complete" });
    await expect(newHost.store.acquireLease(member.id,"replacement",1000)).rejects.toMatchObject({ code: "not_found" });
    expect(await f.execution.store.recoverEligibility(member.id)).toBe("terminal");
    expect((await newHost.store.findById(member.id)).terminalOutcome).toMatchObject({ code: "AUTHORIZATION_REVOKED" });
    expect(await f.db.collection("exec_records").findOne({ executionId: member.id })).toMatchObject({ sessionId: f.actor.sessionId,authorityRevision: pinned!.authorityRevision });
  } finally { await f.close(); }
},30000);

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

it.each(["logout","reset","password-change","membership","disabled","expired","grant","lease-expiry","takeover","terminal"])("retains incurred accounting during %s",async action => {
  const f = await startFixture(["reset","password-change","membership","disabled"].includes(action));
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "once" });
    let checkpoints = 0;
    await processRun(f.database,f.actor,e.id,0,"historical-provider",async () => {
      checkpoints = await f.db.collection("exec_checkpoints").countDocuments({ executionId: e.id });
      if (action === "lease-expiry") return 1001;
      const { workspaceId,principalId } = f.actor;
      if (action === "takeover" || action === "terminal") {
        const replacement = await openDurableExecution(f.runtime,f.actor,1,{ clock: { now: () => new Date(clock.now().getTime()+1001) },
          ids: { next: p => p+"-replacement" },ceilings: limits,modelId,providerId: "openai",model: { invoke: async () => { throw Error("Unexpected dispatch"); } } });
        const acquired = await replacement.store.acquireLease(e.id,"replacement",1000);
        if (acquired.status !== "acquired") throw Error("Expected replacement lease");
        expect(acquired.lease.fencingToken).toBe(2);
        const running = await replacement.store.transition(acquired.lease,2,"running",null);
        expect(running.status).toBe("updated");
        if (action === "terminal") expect((await replacement.store.transition(acquired.lease,3,"failed",{
          status: "failed",code: "HANDLER_FAILED",message: "Controlled terminal state" })).status).toBe("updated");
      } else if (action === "grant") {
        await f.runtime.transaction("execution-withdraw-grant",async tx => {
          const state = new IamState(tx,f.actor.organisationId);
          const grant = { id: "execute-denial",workspaceId,subjectId: principalId,subjectType: "user" as const,resourceType: "agent" as const,
            resourceId: e.agentProfileId,actions: ["agent:execute" as const],effect: "deny" as const,createdBy: principalId,createdAt: timestamp,expiresAt: null };
          const event = { organisationId: f.actor.organisationId,workspaceId,id: "grant-added",actorId: principalId,requestId: "grant-added",
            resourceType: "resource-grant" as const,resourceId: grant.id,timestamp,action: "resource-grant:add",outcome: "success" as const,metadata: {} };
          expect(await new IamPlatform(state).addGrant(grant,event,await state.revision())).toBe("created");
        });
      } else if (action === "expired") {
        // The controlled clock is shared by the original host and provider.
        await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { expiresAt: clock.now().toISOString() } });
      } else {
        const response = action === "logout" ? await f.app.inject({ method: "POST",url: apiContract.logout.path,headers: f.headers,payload: {} }) :
          action === "reset" ? await f.app.inject({ method: "POST",url: "/api/v1/users/"+principalId+"/reset-credentials",headers: f.admin,payload: {} }) :
          action === "password-change" ? await f.app.inject({ method: "POST",url: apiContract.changePassword.path,headers: f.headers,payload: {
            currentPassword: "Controlled-member-secret",newPassword: "New-controlled-member-secret" } }) :
          action === "disabled" ? await f.app.inject({ method: "PATCH",url: "/api/v1/users/"+principalId,headers: f.admin,payload: { status: "disabled" } }) :
          await f.app.inject({ method: "DELETE",url: "/api/v1/workspaces/"+workspaceId+"/members/"+f.membershipId,headers: f.admin });
        expect(response.statusCode,response.body).toBe(action === "logout" || action === "membership" ? 204 : 200);
      }
    });
    const scope = { executionId: e.id };
    expect(await f.db.collection("exec_checkpoints").countDocuments(scope)).toBe(checkpoints);
    expect(await f.db.collection("fixture_model_entries").countDocuments(scope)).toBe(1);
    expect(await f.db.collection("exec_models").countDocuments(scope)).toBe(1);
    expect(await f.db.collection("exec_model_results").countDocuments(scope)).toBe(0);
    expect(await f.db.collection("exec_content").countDocuments({ ...scope,kind: "result" })).toBe(0);
    const record = await f.db.collection("exec_records").findOne(scope);
    expect(record?.value.budget.tokens).toMatchObject({ reserved: 0,consumed: 48 });
    expect(await f.db.collection("exec_events").countDocuments({ ...scope,"value.type": "model-settled" })).toBe(1);
    if (action === "takeover" || action === "terminal") {
      expect(record?.epoch).toBe(2);
      expect(record?.value.status).toBe(action === "terminal" ? "failed" : "running");
      expect(await f.execution.store.content(e.id,"result")).toBeNull();
    } else if (action === "lease-expiry") expect(await f.execution.store.content(e.id,"result")).toBeNull();
    else await expect(f.execution.store.content(e.id,"result")).rejects.toMatchObject({ code: "not_found" });
    const reservation = await f.db.collection("exec_models").findOne(scope);
    expect(reservation?.accounting.attempts[0].usage).toMatchObject({ inputTokens: 40,outputTokens: 8,totalTokens: 48,cachedInputTokens: 10,reasoningTokens: 2 });
    expect(reservation?.settlement.attempts[0].costUsdMicros).toBe(17);
    expect(record?.value.budget.costUsdMicros.consumed).toBe(reservation?.settlement.attempts[0].costUsdMicros);
  } finally { await f.close(); }
},60000);
