import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { IamState, MongoExecutionOutbox, MongoExecutionTools, MongoTriggers, PersistenceError, fingerprint } from "@agentcontext/adapters-mongodb";
import { apiContract } from "@agentcontext/contracts";
import { ExecutionRecordDto } from "@agentcontext/contracts/execution";
import { modelId } from "@agentcontext/adapters-openai";
import { occurrenceExecutionId, showcaseGraphs, type TriggerSchedule } from "@agentcontext/domain";
import { event, initial } from "../../../packages/adapters-mongodb/test/task-fixture";
import { timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { durableTaskAdmission, taskWebhookSigningData } from "../src/task-background-admission";
import { grantTaskBackground, reviewTaskBackground, revokeTaskBackground, taskWebhookEndpoint } from "../src/task-background-authority";
import { openDurableIam } from "../src/durable-iam";
import { composeExecution as composePilotExecution } from "../src/pilot-execution";
import { openDurableExecution, type DurableExecutionDependencies } from "../src/durable-execution";
import { limits, startFixture } from "./queue-execution-fixture";

async function setup(schedule: TriggerSchedule = { kind: "interval", minutes: 60 }) {
  const f = await startFixture();
  try {
    const actor = f.actor, { organisationId, workspaceId, principalId } = actor;
    const scope = { organisationId, workspaceId, ownerId: principalId, generation: 1 };
    const row = initial("background-checkout"), definition = row.definition;
    Object.assign(definition,scope,{ principalId, nextDue: schedule.kind === "webhook" ? null : definition.nextDue });
    const version = row.versions[0]!;
    const graph = { id: "graph-investigator", version: 2 };
    const archetype = { id: showcaseGraphs.investigation.archetype, version: 1 };
    const tool = { id: "lambda-config", version: 2 };
    const connectorId = "connector";
    version.composition = { ...version.composition, organisationId,workspaceId, agentProfileId: "agent", agentProfileVersionId: "version-1",
      archetype,graph,skills: [],tools: [{ tool,connectorId }],connectorBindings: [{ connectorId,mode: "managed",
        requiredCapabilities: ["lambda:configuration"],resourceIds: ["checkout"],regions: ["eu-west-1"] }], policyReferences: [],
      knowledgeScopes: [],modelConfiguration: { providerId: "openai",modelId,providerConfigurationVersion: 1,maxOutputTokens: 128 },
      executionLimits: limits };
    Object.assign(version.input,{ agentProfileId: "agent",agentProfileVersionId: "version-1",schedule });
    version.bindings[0]!.capability = "lambda:configuration";
    row.task!.versions[0]!.configuration.trigger = { ...version.input,investigation: { question: "Inspect checkout duration" } };
    await f.runtime.transaction("background-fixture",async tx => {
      const state = new IamState(tx,organisationId), tenant = { organisationId,workspaceId,schemaVersion: 1 as const };
      const { graph: _graph, organisationId: _org,workspaceId: _space,schemaVersion: _schema,
        agentProfileVersion: ordinal,agentProfileVersionId: id,...pinned } = version.composition;
      await tx.collection("profile_versions").replaceOne({ organisationId,workspaceId,"value.id": id },{ ...tenant,
        value: { ...pinned,version: ordinal,id,createdAt: timestamp,createdBy: principalId } });
      const base = { description: "",status: "active" as const,createdAt: timestamp,createdBy: principalId };
      await state.insert("exec_definitions",{ ...tenant,kind: "archetype",value: { ...base,...archetype,name: "Investigation",
        category: "investigator",graph,supportedCapabilities: ["external-read","structured-output","knowledge"],requiredCapabilities: [] } });
      await state.insert("exec_definitions",{ ...tenant,kind: "tool",value: { ...base,...tool,name: "Lambda configuration",
        capabilities: ["external-read"],sideEffect: "read-only",inputSchema: tool,outputSchema: tool,timeoutMs: 1000,maxAttempts: 1,
        connectorRequirement: { providerId: "aws",capabilities: ["lambda:configuration"] } } });
      const repo = await MongoTriggers.open(tx,scope);
      expect(await repo.commit(row,0,{ ...event("create-background-task",row.task!.id),organisationId,workspaceId,actorId: principalId },() => true)).toBe(true);
    });
    let now = Date.parse(timestamp), nonce = 0, pin = fingerprint("synthetic-connector");
    const clock = { now: () => new Date(now) }, ids = { next: (prefix: string) => prefix+"-"+ ++nonce };
    const unavailable = (): never => { throw Error("Provider calls are outside this fixture"); };
    const deps: DurableExecutionDependencies = { clock,ids,ceilings: limits,providerId: "openai",modelId,model: { invoke: unavailable },
      background: { async check() { return { digest: pin, validUntil: Date.parse(timestamp)+86_400_000 }; },
        aws: { effects: unavailable,gateway: { forDurableProtectedReads: unavailable },checkDisclosure: async () => Date.parse(timestamp)+86_400_000 } } };
    const admission = durableTaskAdmission(f.runtime,deps);
    const read = () => f.runtime.transaction("test-task-read",tx => MongoTriggers.read(tx,scope,definition.id));
    const command = { expectedRevision: 1, generation: 1, expectedVersionId: "background-checkout-v1", expiresAt: "2026-01-01T09:00:00.000Z" };
    const taskId = row.task!.id;
    const review = (webhookPublicKey?: string) => f.runtime.transaction("test-review",tx => reviewTaskBackground(tx,actor,taskId,
      { ...command, ...(webhookPublicKey && { webhookPublicKey }) },deps));
    const grant = async (webhookPublicKey?: string, digest?: string) => {
      const rendered = await review(webhookPublicKey);
      return f.runtime.transaction("test-grant",tx => grantTaskBackground(tx,actor,taskId,{ ...command, confirmed: true,
        reviewedDigest: digest ?? rendered.reviewedDigest, ...(webhookPublicKey && { webhookPublicKey }) },deps));
    };
    const t = { organisationId,workspaceId,triggerId: definition.id,generation: 1,version: 1,scheduleRevision: 1 };
    return { ...f,admission, deps, read, review, grant, taskId, t, command, advance(ms: number) { now += ms; },
      replaceConnector() { pin = fingerprint("replaced-credential"); } };
  } catch (error) { await f.close(); throw error; }
}

it("admits one concurrent Scheduler occurrence after owner logout and recovers a revoked run",async () => {
  const f = await setup();
  try {
    await expect(f.grant(undefined,"1".repeat(64))).rejects.toMatchObject({ code: "conflict" });
    const grant = await f.grant();
    expect(grant.principalId).not.toBe(f.actor.principalId);
    const wakeup = { ...f.t,dueAt: "2026-01-01T01:00:00.000Z" };
    expect(await f.admission.scheduled(wakeup)).toEqual({ status: "obsolete" });
    await f.runtime.transaction("test-logout",async tx => {
      const session = await tx.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { revokedAt: timestamp } });
      expect(session.modifiedCount).toBe(1);
    });
    f.advance(3_600_000);
    expect(await f.admission.scheduled({ ...wakeup,scheduleRevision: 2 })).toEqual({ status: "obsolete" });
    expect(await f.admission.scheduled({ ...wakeup,workspaceId: "unrelated" })).toEqual({ status: "obsolete" });
    expect(await f.admission.scheduled({ ...wakeup,generation: 2 })).toEqual({ status: "obsolete" });
    const replies = await Promise.all([f.admission.scheduled(wakeup),f.admission.scheduled(wakeup)]);
    expect(replies.map(result => result.status).sort()).toEqual(["admitted","duplicate"]);
    const admitted = replies.find(result => result.status === "admitted")!;
    if (admitted.status === "obsolete") throw Error("Missing reservation");
    const id = occurrenceExecutionId(admitted.occurrenceId);
    const stored = await f.db.collection("exec_records").findOne({ executionId: id });
    const execution = ExecutionRecordDto.parse(stored?.value);
    expect(execution.background).toMatchObject({ principalId: grant.principalId,taskRunId: admitted.taskRunId });
    expect(stored).not.toHaveProperty("foreground");
    expect(await f.db.collection("exec_starts").countDocuments()).toBe(1);
    expect(await f.db.collection("exec_content").findOne({ executionId: id,kind: "input" })).toMatchObject({
      value: { question: "Inspect checkout duration",taskInstructions: "Inspect checkout duration" } });
    const queue = await f.db.collection("exec_outbox").findOne({ executionId: id });
    expect(queue).toBeTruthy();
    const outbox = new MongoExecutionOutbox(f.runtime,f.deps.clock);
    const principal = await outbox.resolve({ executionId: id,simulationGeneration: 1 },queue!.logicalId);
    expect(principal?.sessionId).toBe(grant.principalId);
    vi.stubEnv("AGENTCONTEXT_PILOT","true");
    try {
      const pilot = await openDurableExecution(f.runtime,principal!,1,composePilotExecution());
      await expect(pilot.store.recoverEligibility(id)).rejects.toMatchObject({ code: "unavailable" });
    } finally { vi.unstubAllEnvs(); }
    const worker = await openDurableExecution(f.runtime,principal!,1,f.deps);
    for (const delivery of ["queue","foreground"] as const)
      await expect(worker.store.create(execution,undefined,undefined,delivery)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await f.db.collection("exec_outbox").countDocuments({ executionId: id })).toBe(1);
    expect(await worker.store.recoverEligibility(id)).toBe("complete");
    f.replaceConnector();
    expect(await worker.store.recoverEligibility(id)).toBe("terminal");
    await expect(worker.store.content(id,"result")).rejects.toMatchObject({ code: "not_found" });
    expect(await f.admission.settle(principal!,id,1)).toBe(true);
    expect((await f.read())?.definition.status).toBe("blocked");
    expect(await f.admission.settle(principal!,id,1)).toBe(false);
  } finally { await f.close(); }
},60000);

it("rolls back the reservation and outbox when the exact durable composition cannot be proved",async () => {
  const f = await setup();
  try {
    await f.grant();
    await f.db.collection("exec_definitions").updateOne({ kind: "tool" },{ $set: { "value.status": "disabled" } });
    f.advance(3_600_000);
    await expect(f.admission.scheduled({ ...f.t,dueAt: "2026-01-01T01:00:00.000Z" })).rejects.toBeInstanceOf(PersistenceError);
    expect((await f.read())?.task?.runs).toEqual([]);
    for (const collection of ["exec_records","exec_outbox","exec_starts","exec_content"])
      expect(await f.db.collection(collection).countDocuments()).toBe(0);
  } finally { await f.close(); }
},60000);

it("runs the pinned V2 LangGraph with protected instructions and settles a one-time run",async () => {
  const dueAt = "2026-01-01T01:00:00.000Z", f = await setup({ kind: "once",at: dueAt });
  try {
    await f.grant();
    f.advance(3_600_000);
    const admitted = await f.admission.scheduled({ ...f.t,dueAt });
    expect(admitted.status).toBe("admitted");
    if (admitted.status === "obsolete") throw Error("Missing reservation");
    const executionId = occurrenceExecutionId(admitted.occurrenceId);
    const intent = await f.db.collection("exec_outbox").findOne({ executionId });
    const actor = await new MongoExecutionOutbox(f.runtime,f.deps.clock).resolve({ executionId,simulationGeneration: 1 },intent!.logicalId);
    const unavailable = (): never => { throw Error("The controlled model uses no provider tools"); };
    const deps: DurableExecutionDependencies = { ...f.deps,background: { ...f.deps.background!, aws: {
      ...f.deps.background!.aws,
      gateway: { forDurableProtectedReads() { return { supports: () => false,eligible: async () => false,
        selectResource: unavailable,dispatch: unavailable,retrieve: unavailable }; } },
      effects: (store,fence,check) => new MongoExecutionTools(store,fence,check,undefined,unavailable)
    } },model: { async invoke(request,options) {
      const guarded = await options?.dispatchGuard?.();
      expect(guarded?.()).toBeGreaterThan(0);
      expect(request.messages.filter(m => m.role === "user").map(m => "text" in m && m.text)).toEqual([
        "Inspect checkout duration","Inspect checkout duration"
      ]);
      const c = request.composition, now = f.deps.clock.now().toISOString();
      const usage = { inputTokens: 9,outputTokens: 1,totalTokens: 10,costUsdMicros: 1,provenance: "scripted" as const };
      return { usage,usageComplete: true,attempts: [{ attempt: 1,startedAt: now,completedAt: now,latencyMs: 0,finishReason: "structured",usage }],
        outcome: { kind: "structured",schema: { id: "investigation-decision",version: 1 },value: { action: "synthesize" } },
        metadata: { modelCallId: request.modelCallId,executionId: request.executionId,organisationId: c.organisationId,workspaceId: c.workspaceId,
          agentProfileId: c.agentProfileId,agentProfileVersionId: c.agentProfileVersionId,agentProfileVersion: c.agentProfileVersion,
          providerId: "openai",modelId,providerConfigurationVersion: 1,startedAt: now,completedAt: now,latencyMs: 0 } };
    } } };
    const original = await openDurableExecution(f.runtime,actor!,1,deps);
    const claim = await original.store.acquireLease(executionId,"original-worker",1000);
    expect(claim.status).toBe("acquired");
    if (claim.status !== "acquired") throw Error("Missing original lease");
    expect(await original.store.transition(claim.lease,1,"running",null)).toMatchObject({ status: "updated" });
    expect(await original.store.recoverEligibility(executionId)).toBe("busy");
    f.advance(1001);
    const worker = await openDurableExecution(f.runtime,actor!,1,deps);
    const result = await worker.run(executionId,"task-worker",10_000,new AbortController().signal);
    expect(result).toMatchObject({ status: "updated",execution: { status: "succeeded",workerAttempts: 2 } });
    expect((await f.read())?.definition.status).toBe("active");
    expect(await f.admission.settle(actor!,executionId,1)).toBe(true);
    expect((await f.read())?.definition.status).toBe("completed");
    expect(await worker.store.content(executionId,"result")).toMatchObject({ kind: "lambda-investigation",executionId,synthetic: true });
    expect(await worker.store.recoverEligibility(executionId)).toBe("terminal");
    expect(await f.db.collection("exec_checkpoints").countDocuments({ executionId })).toBeGreaterThan(0);
  } finally { await f.close(); }
},60000);

it("accepts reviewed consent through the existing authenticated task API",async () => {
  const f = await setup();
  try {
    const host = await openDurableIam(f.config,{ organisationId: f.t.organisationId,origin: "https://iam.example.test",
      clock: f.deps.clock,execution: f.deps });
    try {
      const taskPath = "/api/v1/workspaces/"+f.t.workspaceId+"/tasks/"+f.taskId;
      const path = taskPath+"/background-consent";
      const read = () => host.app.inject({ method: "GET",url: taskPath,headers: f.headers });
      const lifecycle = (action: "pause" | "resume",expectedRevision: number) => host.app.inject({ method: "POST",
        url: taskPath+"/lifecycle",headers: f.headers,payload: { action,expectedRevision,generation: 1,expectedVersionId: f.command.expectedVersionId } });
      expect((await host.app.inject({ method: "POST",url: path+"/review",payload: f.command })).statusCode).toBe(401);
      const review = await host.app.inject({ method: "POST",url: path+"/review",headers: f.headers,payload: f.command });
      expect(review.statusCode).toBe(200);
      const reviewed = apiContract.reviewTaskBackground.responses[200].parse(review.json()).data;
      expect(reviewed.configuration.instructions).toBe("Inspect checkout duration");
      const requested = { ...f.command,reviewedDigest: reviewed.reviewedDigest,confirmed: true };
      expect((await host.app.inject({ method: "POST",url: path,headers: { ...f.headers,origin: "https://untrusted.example.test" },
        payload: requested })).statusCode).toBe(403);
      const confirmed = await host.app.inject({ method: "POST",url: path,headers: f.headers,payload: requested });
      expect(confirmed.statusCode).toBe(200);
      expect(apiContract.confirmTaskBackground.responses[200].parse(confirmed.json()).data.principalId).toMatch(/^task-principal-/u);
      expect((await read()).json()).toMatchObject({ data: { status: "active",background: { status: "active" } } });
      expect((await lifecycle("pause",2)).statusCode).toBe(200);
      expect((await read()).json()).toMatchObject({ data: { status: "paused",actions: expect.arrayContaining(["resume","cancel"]) } });
      expect((await lifecycle("resume",3)).statusCode).toBe(200);
      const manual = () => host.app.inject({ method: "POST",url: taskPath+"/run-now",headers: f.headers,
        payload: { operationId: "manual-test-id",generation: 1,expectedRevision: 4,expectedVersionId: f.command.expectedVersionId } });
      const accepted = await manual();
      expect(accepted.statusCode).toBe(202);
      expect((await manual()).json()).toEqual(accepted.json());
      const runs = await host.app.inject({ method: "GET",url: taskPath+"/runs",headers: f.headers });
      expect(runs.json()).toMatchObject({ data: [{ id: accepted.json().data.runId,source: "manual",status: "queued" }] });
      const revoke = await host.app.inject({ method: "POST",url: path+"/revoke",headers: f.headers,
        payload: { expectedRevision: 5,expectedVersionId: f.command.expectedVersionId,generation: 1 } });
      expect(revoke.statusCode).toBe(200);
      expect((await f.read())?.task?.backgroundConsent?.revokedAt).toBe(timestamp);
    } finally { await host.close(); }
  } finally { await f.close(); }
},60000);

it("binds signed webhook deliveries to consent and suppresses replays",async () => {
  const f = await setup({ kind: "webhook" });
  try {
    const keys = generateKeyPairSync("ed25519"), publicKey = keys.publicKey.export({ format: "jwk" }).x!;
    await f.grant(publicKey);
    const row = (await f.read())!, endpointId = taskWebhookEndpoint(row,row.task!.backgroundConsent!);
    const address = { organisationId: f.t.organisationId,workspaceId: f.t.workspaceId,triggerId: f.t.triggerId,endpointId };
    const body = JSON.stringify({ eventId: "external-id",issuedAt: timestamp });
    const signature = sign(null,taskWebhookSigningData(endpointId,body),keys.privateKey).toString("base64url");
    await expect(f.admission.webhook(address,signature,body+" ")).rejects.toMatchObject({ code: "not_found" });
    await expect(f.admission.webhook({ ...address,endpointId: "1".repeat(64) },signature,body)).rejects.toMatchObject({ code: "not_found" });
    await expect(f.admission.webhook(address,signature," ".repeat(1025))).rejects.toMatchObject({ code: "not_found" });
    const admitted = await f.admission.webhook(address,signature,body);
    expect(admitted.status).toBe("admitted");
    expect(await f.admission.webhook(address,signature,body)).toMatchObject({ ...admitted,status: "duplicate" });
    expect(await f.db.collection("exec_records").countDocuments()).toBe(1);
    const host = await openDurableIam(f.config,{ organisationId: address.organisationId,origin: "https://iam.example.test",
      clock: f.deps.clock,execution: f.deps });
    const url = "/api/v1/background/workspaces/"+address.workspaceId+"/triggers/"+address.triggerId+"/endpoints/"+endpointId+"/events";
    const headers = { "content-type": "application/json","x-agentcontext-signature": signature };
    try {
      const response = await host.app.inject({ method: "POST",url,headers,payload: body });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ data: { ...admitted,status: "duplicate" } });
      expect((await host.app.inject({ method: "POST",url,headers,payload: body+" " })).statusCode).toBe(404);
      expect((await host.app.inject({ method: "POST",url,headers,payload: " ".repeat(1025) })).statusCode).toBe(413);
      const denied = await f.db.collection("audit_events").findOne({ action: "task:webhook-deny" });
      expect(denied).toMatchObject({ actorId: null,resourceId: f.taskId,metadata: { reasonCode: "WEBHOOK_REJECTED" } });
      expect(JSON.stringify(denied)).not.toContain(signature);
    } finally { await host.close(); }
    f.advance(301_000);
    await expect(f.admission.webhook(address,signature,body)).rejects.toMatchObject({ code: "not_found" });
    await f.runtime.transaction("test-revoke",tx => revokeTaskBackground(tx,f.actor,f.taskId,{ generation: 1,
      expectedVersionId: f.command.expectedVersionId, expectedRevision: 3 },f.deps));
    const next = JSON.stringify({ eventId: "fresh",issuedAt: f.deps.clock.now().toISOString() });
    await expect(f.admission.webhook(address,sign(null,taskWebhookSigningData(endpointId,next),keys.privateKey).toString("base64url"),next))
      .rejects.toMatchObject({ code: "not_found" });
    expect(await f.db.collection("exec_outbox").countDocuments()).toBe(1);
  } finally { await f.close(); }
},60000);
