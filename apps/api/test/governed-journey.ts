import { governedExecutionConformance } from "../src/governed-execution-conformance-fixture";
import type { TraceEventDto } from "@agentcontext/contracts";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { ExecutionLeaseDto } from "@agentcontext/contracts/execution";
import { JiraTaskResultDto } from "@agentcontext/contracts/jira-write";
import { IamPlatform,IamState,MongoExecutionOutbox } from "@agentcontext/adapters-mongodb";
import { jiraCreate } from "@agentcontext/domain";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { verifyPopulatedQueueUpgrade } from "../../../packages/adapters-mongodb/test/queue-upgrade-check";
import { fixture as gatewayFixture,owner,workspace } from "../src/graph-test-fixture";
import { openDurableExecution } from "../src/durable-execution";
import { openDurableIam } from "../src/durable-iam";
import { firstOwner } from "../src/iam-operator";
import { CryptoSessionTokenProvider,ScryptPasswordHasher } from "../src/security";
import { createOpenAIGateway, modelId } from "@agentcontext/adapters-openai";
import { modelFixtureSchemas } from "@agentcontext/demo-runtime/model-gateway";
import { credentials,email,login,password } from "./iam-conformance";

import type { SqsExecutionQueue } from "@agentcontext/adapters-sqs";
import { consumeOne,publishOne,reconcileSuspensions,ServiceSettings,type WorkerDependencies } from "../src/queue-services";

type GovernedHost = Awaited<ReturnType<typeof openDurableExecution>>;
export type SuspendedFixture = {
  f: Awaited<ReturnType<typeof testDatabase>>; host: GovernedHost; review: GovernedHost; services: WorkerDependencies;
  id: string; approvalId: string; suspendAnother(key: string): Promise<string>; setTime(ms: number): void; entries(): number; issues(): number;
};
export async function governedJourney(scenario: string,queue?: SqsExecutionQueue,inspect?: (s: SuspendedFixture) => Promise<void>) {
  let now = Date.parse(timestamp);
  const clock = { now: () => new Date(now) };
  const f = await testDatabase();
  let issued!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { issued = resolve; }), acknowledged = new Promise<void>(resolve => { release = resolve; });
  const holdEffect = scenario === "logout-after-issue" || scenario === "cancel-after-issue" || scenario === "unknown-tool";
  const demo = await gatewayFixture({ jira: true,approvals: true,...(holdEffect && {
    jiraFaults: { afterMutation: async effect => { issued(); await acknowledged; if (scenario === "unknown-tool") throw Error("Lost external acknowledgement"); return effect; },lookupUnavailable: () => scenario === "unknown-tool" } }) });
  const organisationId = owner.organisationId,workspaceId = workspace;
  const ids = { next: (p: string) => p+"-"+randomUUID() };
  const config = testSettings(f.database), catalog = demo.state.compositionRepository;
  const e = demo.record, snapshot = e.compositionSnapshot, connectorId = snapshot.tools[0]!.connectorId!;
  const projectId = "project-checkout", provider = demo.state.jira!;
  const modelConfiguration = { ...snapshot.modelConfiguration,modelId,providerId: "openai",providerConfigurationVersion: 1,maxOutputTokens: 128 };
  const ceilings = { ...e.effectiveLimits,...(inspect && { maxDurationMs: 120000 }),maxTotalTokens: 600000,maxCostUsdMicros: 1000000 };
  const iam = await (async () => {
    try {
    await firstOwner(f.runtime,organisationId,email,"Operator",password,clock,{ next: p => p === "user" ? owner.principalId : ids.next(p) },new ScryptPasswordHasher());
      return await openDurableIam(config,{ organisationId,clock,origin: "https://iam.example.test",
    ids: { next: prefix => prefix === "workspace" ? workspaceId : prefix === "user" ? "user-maya" : ids.next(prefix) } });
    } catch (error) { await f.close(); throw error; }
  })();
  try {
    const primary = await login(iam.app);
    const ws = await demo.state.identity.workspaces.findById(workspaceId);
    const membership = await demo.state.identity.memberships.findByWorkspaceAndUser(workspaceId,owner.principalId);
    if (!ws || !membership) throw Error("Missing controlled workspace fixture");
    await f.runtime.transaction("install-jira-workspace",async tx => {
      const s = new IamState(tx,organisationId);
      const result = await new IamPlatform(s).createWorkspace(ws,membership,[{ id: "workspace-fixture",organisationId,workspaceId,
        actorId: owner.principalId,requestId: "install-workspace",resourceType: "workspace",resourceId: workspaceId,
        action: "workspace:create",outcome: "success",timestamp,metadata: {} }],await s.revision());
      expect(result).toBe("created");
    });
    const added = await iam.app.inject({method:"POST",url:"/api/v1/workspaces/"+workspaceId+"/members",headers:primary,payload:{email:"review@example.test",role:"owner"}});
    const member = apiContract.addMember.responses[201].parse(added.json()).data;
    const temporary = await login(iam.app,member.user.email,member.temporaryPassword);
    const rotate = await iam.app.inject({method:"POST",url:apiContract.changePassword.path,headers:temporary,
      payload:{currentPassword:member.temporaryPassword,newPassword:"Controlled-reviewer-password"}});
    const reviewer = credentials(rotate);
    async function attribution(cookie: string) {
      const secretHash = await new CryptoSessionTokenProvider().hash(cookie.slice(cookie.indexOf("=")+1));
      const row = await f.db.collection("iam_sessions").findOne({organisationId,secretHash});
      if (!row) throw Error("Missing controlled session");
      return { organisationId,workspaceId,principalId: String(row.userId),sessionId: String(row.id) };
    }
    const scope = { organisationId,workspaceId,schemaVersion: 1 }, actor = await attribution(primary.cookie), reviewerActor = await attribution(reviewer.cookie);
    const profile = await catalog.findProfile(workspaceId,e.agentProfileId), version = await catalog.findProfileVersion(e.agentProfileId,snapshot.agentProfileVersionId);
    await f.runtime.transaction("install-controlled-jira",async tx => {
      const s = new IamState(tx,organisationId);
      await tx.collection("workspace_modes").updateOne({ organisationId,workspaceId },{ $set: { generation: e.simulationGeneration } });
      await s.insert("profile_bindings",{ ...scope,id: e.agentProfileId,revision: 1,value: profile });
      await s.insert("profile_versions",{ ...scope,value: { ...version,modelConfiguration,executionLimits: ceilings,policyReferences: [] } });
      await s.insert("exec_definitions",{ ...scope,kind: "archetype",value: await catalog.findArchetype(snapshot.archetype) });
      for (const skill of snapshot.skills) await s.insert("exec_definitions",{ ...scope,kind: "skill",value: await catalog.findSkill(skill) });
      await s.insert("exec_definitions",{ ...scope,kind: "tool",value: await catalog.findTool(jiraCreate.tool) });
      await s.insert("connector_activations",{ ...scope,id: connectorId,revision: 1,mode: "managed",originId: "synthetic-installation",status: "active",
        resources: [{ member: { connectorId,provider: "jira",kind: "project",providerResourceId: projectId,region: null },capabilities: [jiraCreate.capability] }] });
      await s.insert("connector_shares",{ ...scope,id: "synthetic-share",revision: 1,connectorId,status: "active" });
      const value = { id: "controlled-jira-policy",organisationId,workspaceId,name: "Review before issue",revision: 1,status: "active",expiresAt: null,
        subject: { kind: "members" },tool: { kind: "exact",...jiraCreate.tool },scope: { kind: "jira-project",projectKey: "CHECKOUT",connectorId,capability: jiraCreate.capability },
        ...(inspect && { approval: { minimumRole: "owner",lifetimeMs: 90000 } }),
        agentProfileId: e.agentProfileId,effect: "approval-required",createdAt: timestamp,updatedAt: timestamp,createdBy: actor.principalId,updatedBy: actor.principalId };
      await s.insert("exec_policy_current",{ ...scope,epoch: 1,value });
      await s.insert("exec_policies",{ ...scope,epoch: 1,value });
    });
    let requests = 0;
    const model = createOpenAIGateway({ clock,tools: catalog,schemas: modelFixtureSchemas,scheduler: { schedule: () => () => {} },
      credential: () => "controlled-fixture",fetch: async (_url,init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe(modelId);
        requests++;
        const continued = body.input.some((item: { type?: string }) => item.type === "function_call_output");
        if (continued) expect(body.input).toContainEqual(expect.objectContaining({ type: "function_call_output",call_id: "call_followup" }));
        const output = !continued ? [{ type: "function_call",name: body.tools[0].name,call_id: "call_followup",
          arguments: JSON.stringify({ projectKey: "CHECKOUT",summary: "Investigate checkout latency",description: "Review the synthetic checkout investigation." }) }] :
          [{ type: "message",role: "assistant",status: "completed",content: [{ type: "output_text",text: '{"complete":true}' }] }];
        return Response.json({ object: "response",model: modelId,status: "completed",output,usage: { input_tokens: 40,output_tokens: 8,total_tokens: 48,
          input_tokens_details: { cached_tokens: 0 } } });
      } });
    const deps = { clock,ids,ceilings,providerId: "openai",modelId,model,modelCallCeiling: { maxTotalTokens: 300000,maxCostUsdMicros: 100000 },
      jira: { connectorId,projectKey: "CHECKOUT",provider,gateway: demo.tools } };
    const host = await openDurableExecution(f.runtime,actor,e.simulationGeneration,deps);
    const input = { agentProfileId: e.agentProfileId,idempotencyKey: "follow-up",jiraTask: { question: "Create a follow-up task for the checkout investigation." } };
    const admission = queue && await openDurableIam(config,{ organisationId,clock,origin: "https://iam.example.test",execution: deps });
    let admitted;
    try {
      if (admission) {
        const response = await admission.app.inject({ method: "POST",url: apiContract.startAgentRun.path.replace(":id",workspaceId),
          headers: primary,payload: input });
        expect(response.statusCode).toBe(202);
        admitted = await host.store.findById(apiContract.startAgentRun.responses[202].parse(response.json()).data.id);
      } else admitted = await host.admit(input);
    } finally { await admission?.close(); }
    const id = admitted.id;
    const services = queue && { queue,config: ServiceSettings.parse({}),identity: "queue-jira",runtime: f.runtime,execution: deps,
      outbox: new MongoExecutionOutbox(f.runtime,clock),random: () => 0.5,event: () => {} };
    async function segment(target: typeof host,workerId: string) {
      if (!services) return target.run(id,workerId,1000,new AbortController().signal);
      expect(await publishOne(services)).toBe(true);
      const results: string[] = [];
      const dispositions: string[] = [];
      await consumeOne({ ...services,event: (name,fields) => { dispositions.push(name); if (name === "worker_outcome" && fields?.classification) results.push(fields.classification); } },
        new AbortController().signal);
      expect(dispositions).toContain("acknowledged");
      expect(results).toEqual(["updated"]);
      return { status: results[0],execution: await target.store.findById(id) };
    }
    expect(await host.store.content(admitted.id,"input")).toEqual(input.jiraTask);
    if (services && scenario === "registration-rollback") {
      await f.db.command({ collMod: "exec_records",validator: { recovery: { $exists: false } } });
      expect(await publishOne(services)).toBe(true);
      const dispositions: string[] = [];
      await consumeOne({ ...services,event(name) { dispositions.push(name); } },new AbortController().signal);
      expect(dispositions).toContain("worker_failure");
      expect(dispositions).not.toContain("acknowledged");
      expect(await f.db.collection("exec_records").findOne({ executionId: id })).toMatchObject({ value: { status: "running",revision: 2 } });
      expect(await f.db.collection("exec_records").countDocuments({ recovery: { $exists: true } })).toBe(0);
      expect(await f.db.collection("exec_events").countDocuments({ executionId: id,"value.type": "waiting-human" })).toBe(0);
      await expect.poll(async () => !!await services.queue.poll(),{ timeout: 6500 }).toBe(true);
      expect(provider.createdIssues()).toHaveLength(0);
      return;
    }
    const waiting = await segment(host,"first");
    const activities = async () => ({
      events: (await host.store.observe(admitted.id,0)).page?.events.map(event => event.type),
      calls: (await f.db.collection("exec_model_results").find({executionId: admitted.id}).toArray())
        .map(call => ({ kind: call.value.outcome.kind,code: call.value.outcome.code }))
    });
    expect(waiting,JSON.stringify([(await host.store.findById(admitted.id)).terminalOutcome,await activities()])).toMatchObject({ status: "updated",execution: { status: "waiting-human" } });
    expect(provider.counters.entries).toBe(0);
    const approval = await f.db.collection("exec_approvals").findOne({ executionId: admitted.id });
    expect(approval?.value.status).toBe("pending");
    expect(requests).toBe(1);
    if (services && inspect) {
      const review = await openDurableExecution(f.runtime,reviewerActor,e.simulationGeneration,deps);
      await inspect({ f,host,review,services,id,approvalId: String(approval!.value.id),setTime(ms) { now = ms; },
        async suspendAnother(key) {
          const other = await host.admit({ ...input,idempotencyKey: key });
          expect(await publishOne(services)).toBe(true);
          await consumeOne(services,new AbortController().signal);
          expect(await host.store.findById(other.id)).toMatchObject({ status: "waiting-human",revision: 3 });
          return other.id;
        },entries: () => requests,issues: () => provider.createdIssues().length });
      return;
    }
    if (services && scenario === "denied") {
      const review = await openDurableExecution(f.runtime,reviewerActor,e.simulationGeneration,deps);
      await review.resolve(id,String(approval!.value.id),{ expectedRevision: 1,decision: "denied",reason: "insufficient-evidence" });
      expect(await f.db.collection("exec_checkpoints").countDocuments({ executionId: id })).toBeGreaterThan(0);
      expect(await f.db.collection("exec_approvals").findOne({ executionId: id })).toMatchObject({ value: { status: "denied" } });
      expect(await publishOne(services)).toBe(false);
      expect(await consumeOne(services,new AbortController().signal)).toBe(false);
      expect(await host.store.findById(id)).toMatchObject({ status: "waiting-human",revision: 3 });
      expect(await f.db.collection("exec_attempts").countDocuments({ executionId: id })).toBe(0);
      await reconcileSuspensions(services,new AbortController().signal);
      expect(await host.store.findById(id)).toMatchObject({ status: "failed",revision: 4,terminalOutcome: { code: "APPROVAL_DENIED" } });
      expect(provider.createdIssues()).toHaveLength(0);
      return;
    }
    if (services && scenario === "cancel-suspended") {
      expect(await host.store.requestCancellation(id,3)).toMatchObject({ status: "updated",execution: { status: "cancelled" } });
      const initial = await f.db.collection("exec_outbox").findOne({ executionId: id });
      await services.queue.publish({ executionId: id,simulationGeneration: e.simulationGeneration },initial!.logicalId);
      await consumeOne(services,new AbortController().signal);
      expect(await host.store.requestCancellation(id,4)).toMatchObject({ status: "unchanged",execution: { status: "cancelled" } });
      expect(await f.db.collection("exec_outbox").countDocuments({ executionId: id })).toBe(1);
      expect(await f.db.collection("exec_attempts").countDocuments({ executionId: id })).toBe(0);
      expect(provider.counters.entries).toBe(0);
      return;
    }
    if (scenario === "revoke-and-restore") {
      const grant = { id: "withdraw-suspended-write",workspaceId,subjectId: actor.principalId,subjectType: "user" as const,
        resourceType: "agent" as const,resourceId: e.agentProfileId,actions: ["agent:execute" as const],effect: "deny" as const,
        createdBy: actor.principalId,createdAt: timestamp,expiresAt: null };
      for (const install of [true,false]) await f.runtime.transaction("change-suspended-authority",async tx => {
        const state = new IamState(tx,organisationId),platform = new IamPlatform(state),revision = await state.revision();
        const event = { organisationId,workspaceId,id: install ? "revoked" : "restored",actorId: actor.principalId,requestId: "suspension",
          resourceType: "resource-grant" as const,resourceId: grant.id,timestamp,action: install ? "resource-grant:add" : "resource-grant:remove",
          outcome: "success" as const,metadata: {} };
        if (install) expect(await platform.addGrant(grant,event,revision)).toBe("created");
        else expect(await platform.removeGrant(workspaceId,grant.id,event,revision)).toBe("updated");
      });
      const restored = await openDurableExecution(f.runtime,actor,e.simulationGeneration,deps);
      if (services) await reconcileSuspensions(services,new AbortController().signal);
      else expect(await restored.store.recoverEligibility(admitted.id)).toBe("terminal");
      expect((await restored.store.findById(admitted.id)).terminalOutcome).toMatchObject({ code: "AUTHORIZATION_REVOKED" });
      expect(await f.db.collection("exec_attempts").countDocuments({ executionId: admitted.id })).toBe(0);
      expect(provider.createdIssues()).toHaveLength(0);
      return;
    }
    const reloaded = await openDurableExecution(f.runtime,reviewerActor,e.simulationGeneration,deps);
    const listed = await reloaded.listApprovals(admitted.id);
    expect(listed.items.map(a => a.id)).toEqual([approval!.value.id]);
    await reloaded.resolve(admitted.id,String(approval!.value.id),{ expectedRevision: 1,decision: "approved",reason: "reviewed" });
    const worker = await openDurableExecution(f.runtime,actor,e.simulationGeneration,deps);
    if (services) {
      const outbox = f.db.collection("exec_outbox");
      await outbox.createIndex({ executionId: 1 },{ name: "fixture_reject_resume",unique: true });
      await expect(worker.store.resume(id,3)).rejects.toThrow();
      expect(await worker.store.findById(id)).toMatchObject({ status: "waiting-human",revision: 3 });
      expect(await outbox.countDocuments({ executionId: id })).toBe(1);
      await outbox.dropIndex("fixture_reject_resume");
    }
    expect((await worker.store.resume(admitted.id,3)).status).toBe("updated");
    if (services) {
      const intents = await f.db.collection("exec_outbox").find({ executionId: id }).sort({ revision: 1 }).toArray();
      expect(intents.map(i => [i.kind,i.status])).toEqual([["admission","published"],["resume","pending"]]);
      await services.queue.publish({ executionId: id,simulationGeneration: e.simulationGeneration },intents[0]!.logicalId);
      await consumeOne(services,new AbortController().signal);
      expect((await worker.store.findById(id)).status).toBe("queued");
      expect(provider.counters.entries).toBe(0);
      if (scenario === "waiting-tool") {
        await publishOne(services);
        const claim = await worker.store.acquireLease(id,"tool-waiter",1000);
        if (claim.status !== "acquired") throw Error("Expected tool worker lease");
        const started = await worker.store.transition(claim.lease,4,"running",null);
        if (started.status !== "updated") throw Error("Expected resumed run");
        const suspended = await worker.store.transition(claim.lease,started.execution.revision,"waiting-tool",null);
        if (suspended.status !== "updated") throw Error("Expected tool suspension");
        const outcomes: string[] = [];
        await consumeOne({ ...services,event(name,fields) { outcomes.push(fields?.classification ?? name); } },new AbortController().signal);
        expect(outcomes).toEqual(expect.arrayContaining(["waiting-tool","acknowledged"]));
        expect(await worker.store.resume(id,suspended.execution.revision)).toMatchObject({ status: "invocation_unresolved" });
        const invocation = await f.db.collection("exec_invocations").findOne({ executionId: id });
        await reconcileSuspensions(services,new AbortController().signal);
        expect(await worker.store.findById(id)).toMatchObject({ status: "waiting-tool" });
        now = (await f.db.collection("exec_records").findOne({ executionId: id }))!.deadlineMs;
        await reconcileSuspensions(services,new AbortController().signal);
        expect(await worker.store.findById(id)).toMatchObject({ status: "failed",terminalOutcome: { code: "EXECUTION_TIMEOUT" } });
        expect(await f.db.collection("exec_invocations").findOne({ executionId: id })).toEqual(invocation);
        expect(await f.db.collection("exec_invocations").countDocuments({ executionId: id })).toBe(1);
        expect(await f.db.collection("exec_attempts").countDocuments({ executionId: id })).toBe(0);
        expect(await f.db.collection("exec_outbox").countDocuments({ executionId: id })).toBe(2);
        expect(provider.counters.entries).toBe(0);
        return;
      }
    }
    if (services && scenario === "unknown-tool") {
      expect(await publishOne(services)).toBe(true);
      const signal = new AbortController().signal,scope = { executionId: id };
      const processing = consumeOne(services,signal);
      try {
        await Promise.race([entered,processing.then(() => { throw Error("Provider issue missing"); })]);
        const running = (await f.db.collection("exec_records").findOne(scope))!;
        expect((await worker.store.transition(ExecutionLeaseDto.parse(running.lease),running.value.revision,"waiting-tool",null)).status).toBe("updated");
        expect((await f.db.collection("exec_attempts").findOne(scope))!.issuedAt).not.toBeNull();
      } finally { release(); await processing; }
      const dispositions: string[] = [];
      await expect.poll(async () => {
        await consumeOne({ ...services,event(name) { dispositions.push(name); } },signal);
        return dispositions.includes("acknowledged");
      },{ timeout: 6500 }).toBe(true);
      await reconcileSuspensions(services,signal);
      const suspended = (await f.db.collection("exec_records").findOne(scope))!;
      expect(suspended.value.status).toBe("waiting-tool");
      const original = (await f.db.collection("exec_attempts").findOne(scope))!;
      const consumed = (await f.db.collection("exec_approvals").findOne(scope))!;
      expect(consumed.value.status).toBe("consumed");
      now = suspended.deadlineMs;
      await reconcileSuspensions(services,signal);
      expect(await worker.store.findById(id)).toMatchObject({ status: "failed",terminalOutcome: { code: "EXECUTION_TIMEOUT" } });
      expect(await f.db.collection("exec_invocations").findOne(scope)).toMatchObject({ value: { status: "outcome-unknown" } });
      expect(await f.db.collection("exec_attempts").findOne(scope)).toMatchObject({ issueDigest: original.issueDigest,issueBinding: original.issueBinding,
        issuedAt: original.issuedAt,outcome: { effect: "unknown" } });
      expect(await f.db.collection("exec_approvals").findOne(scope)).toEqual(consumed);
      expect(await f.db.collection("exec_attempts").countDocuments(scope)).toBe(1);
      expect(requests).toBe(1); expect(provider.counters.entries).toBe(1); expect(provider.createdIssues()).toHaveLength(1);
      return;
    }
    if (services && scenario === "cancel-after-issue") {
      let ownershipEnded!: () => void;
      const lost = new Promise<void>(resolve => { ownershipEnded = resolve; });
      const service = { ...services,config: ServiceSettings.parse({ leaseMs: 1000,renewMs: 200 }),
        event(name: string) { if (name === "lease_lost") ownershipEnded(); } };
      expect(await publishOne(service)).toBe(true);
      const active = consumeOne(service,new AbortController().signal);
      try {
        await Promise.race([entered,active.then(() => { throw Error("Worker exited before synthetic issue"); })]);
        const running = await worker.store.findById(id);
        expect(await worker.store.requestCancellation(id,running.revision)).toMatchObject({ status: "updated" });
        await lost;
      } finally { release(); await active; }
      const resume = await f.db.collection("exec_outbox").findOne({ executionId: id,kind: "resume" });
      await services.queue.publish({ executionId: id,simulationGeneration: e.simulationGeneration },resume!.logicalId);
      await consumeOne(services,new AbortController().signal);
      expect(await worker.store.findById(id)).toMatchObject({ status: "cancelled",workerAttempts: 2 });
      expect(await f.db.collection("exec_attempts").countDocuments({ executionId: id })).toBe(1);
      expect(await f.db.collection("exec_approvals").countDocuments({ executionId: id })).toBe(1);
      expect(await worker.store.content(id,"result")).toBeNull();
      expect(requests).toBe(1);
      expect(provider.counters.entries).toBe(1);
      expect(provider.createdIssues()).toHaveLength(1);
      return;
    }
    const finishing = segment(worker,"second");
    if (scenario === "logout-after-issue") {
      await Promise.race([entered,finishing.then(() => { throw Error("Worker ended before issue"); })]);
      const scope = { executionId: admitted.id };
      const checkpoints = await f.db.collection("exec_checkpoints").countDocuments(scope);
      try {
        const logout = await iam.app.inject({ method: "POST",url: apiContract.logout.path,headers: primary,payload: {} });
        expect(logout.statusCode).toBe(204);
      } finally { release(); }
      await expect(finishing).rejects.toMatchObject({code: "not_found"});
      const attempt = await f.db.collection("exec_attempts").findOne(scope);
      expect(attempt?.late).toEqual({ effect: "completed",externalRef: provider.createdIssues()[0]!.effect.issue.issueId });
      expect(await f.db.collection("exec_attempts").countDocuments(scope)).toBe(1);
      expect(await f.db.collection("exec_invocations").countDocuments(scope)).toBe(1);
      expect(await f.db.collection("exec_evidence").countDocuments(scope)).toBe(0);
      expect(await f.db.collection("exec_checkpoints").countDocuments(scope)).toBe(checkpoints);
      expect(provider.createdIssues()).toHaveLength(1);
      await expect(worker.store.content(admitted.id,"result")).rejects.toMatchObject({code: "not_found"});
      return;
    }
    const finished = await finishing;
    expect(finished,JSON.stringify([(await worker.store.findById(admitted.id)).terminalOutcome,await activities()])).toMatchObject({ status: "updated",execution: { status: "succeeded" } });
    if (services) {
      const latest = await f.db.collection("exec_outbox").findOne({ executionId: id,kind: "resume" });
      expect(await worker.store.reconcileDelivery(id,latest!.epoch,"terminal-redrive")).toBe("terminal");
      await services.queue.publish({ executionId: id,simulationGeneration: e.simulationGeneration },latest!.logicalId);
      await consumeOne(services,new AbortController().signal);
    }
    const result = JiraTaskResultDto.parse(await worker.store.content(admitted.id,"result"));
    expect(result.issue.projectId).toBe(projectId);
    expect(requests).toBe(2);
    expect((await worker.store.findById(admitted.id)).budget.tokens).toMatchObject({ reserved: 0,consumed: 96 });
    expect(provider.counters.entries).toBe(1);
    expect(provider.createdIssues()).toHaveLength(1);
    const events: ReturnType<typeof TraceEventDto.parse>[] = [];
    for (;;) {
      const page = await worker.store.traces(admitted.id,events.at(-1)?.sequence ?? 0);
      events.push(...page.events);
      if (!page.more) break;
    }
    await governedExecutionConformance({ executionId: admitted.id,approvalId: String(approval!.value.id),
      invocationId: String(approval!.value.binding.invocationId),events,effect: provider.createdIssues()[0]!.effect.issue,
      readResult: () => worker.store.content(admitted.id,"result") });
    for (const name of ["exec_invocations","exec_attempts","exec_approvals","exec_evidence"]) {
      expect(await f.db.collection(name).countDocuments({ executionId: admitted.id }),name).toBe(1);
    }
    for (const foreign of [reviewerActor,{ ...actor,workspaceId: "foreign-workspace" },{ ...actor,sessionId: "absent-session" }]) {
      const restricted = await openDurableExecution(f.runtime,foreign,e.simulationGeneration,deps);
      await expect(restricted.store.content(admitted.id,"result")).rejects.toMatchObject({ code: "not_found" });
      await expect(restricted.store.traces(admitted.id,0)).rejects.toMatchObject({ code: "not_found" });
    }
    const pin = await host.admit({ ...input,idempotencyKey: "revision-probe" });
    await f.db.collection("connector_shares").updateOne({ organisationId,workspaceId,connectorId },{ $inc: { revision: 1 } });
    expect(await worker.store.recoverEligibility(pin.id)).toBe("unproven");
    expect((await worker.store.findById(pin.id)).status).toBe("queued");
    await f.runtime.transaction("withdraw-synthetic-share",async tx => {
      await tx.collection("connector_shares").updateOne({ organisationId,workspaceId,connectorId },{ $set: { status: "revoked" },$inc: { revision: 1 } });
    });
    await expect(worker.store.content(admitted.id,"result")).rejects.toMatchObject({ code: "not_found" });
    if (services) await verifyPopulatedQueueUpgrade(f.runtime,["iam_sessions","iam_accounts","audit_events","exec_records","exec_events",
      "exec_starts","exec_checkpoints","exec_models","exec_model_results","exec_invocations","exec_attempts","exec_approvals","exec_evidence"]);
  } finally { await iam.close(); await f.close(); }
}
