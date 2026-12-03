import { governedExecutionConformance } from "../src/governed-execution-conformance-fixture";
import type { TraceEventDto } from "@agentcontext/contracts";
import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import { JiraTaskResultDto } from "@agentcontext/contracts/jira-write";
import { IamPlatform,IamState } from "@agentcontext/adapters-mongodb";
import { jiraCreate } from "@agentcontext/domain";
import { testDatabase,testSettings } from "../../../packages/adapters-mongodb/test/database";
import { clock,timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { fixture as gatewayFixture,owner,workspace } from "../src/graph-test-fixture";
import { openDurableExecution } from "../src/durable-execution";
import { openDurableIam } from "../src/durable-iam";
import { firstOwner } from "../src/iam-operator";
import { CryptoSessionTokenProvider,ScryptPasswordHasher } from "../src/security";
import { simulatedGraphModel } from "../src/simulated-graph";
import { credentials,email,login,password } from "./iam-conformance";

it("runs the protected Jira gateway across durable human suspension and checks current disclosure",async () => {
  const f = await testDatabase();
  const demo = await gatewayFixture({ jira: true,approvals: true });
  const organisationId = owner.organisationId,workspaceId = workspace;
  const ids = { next: (p: string) => p+"-"+randomUUID() };
  const config = testSettings(f.database), catalog = demo.state.compositionRepository;
  const e = demo.record, snapshot = e.compositionSnapshot, connectorId = snapshot.tools[0]!.connectorId!;
  const projectId = "project-checkout", provider = demo.state.jira!;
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
      await s.insert("profile_versions",{ ...scope,value: { ...version,policyReferences: [] } });
      await s.insert("exec_definitions",{ ...scope,kind: "archetype",value: await catalog.findArchetype(snapshot.archetype) });
      for (const skill of snapshot.skills) await s.insert("exec_definitions",{ ...scope,kind: "skill",value: await catalog.findSkill(skill) });
      await s.insert("exec_definitions",{ ...scope,kind: "tool",value: await catalog.findTool(jiraCreate.tool) });
      await s.insert("connector_activations",{ ...scope,id: connectorId,revision: 1,mode: "managed",originId: "synthetic-installation",status: "active",
        resources: [{ member: { connectorId,provider: "jira",kind: "project",providerResourceId: projectId,region: null },capabilities: [jiraCreate.capability] }] });
      await s.insert("connector_shares",{ ...scope,id: "synthetic-share",revision: 1,connectorId,status: "active" });
      const value = { id: "controlled-jira-policy",organisationId,workspaceId,name: "Review before issue",revision: 1,status: "active",expiresAt: null,
        subject: { kind: "members" },tool: { kind: "exact",...jiraCreate.tool },scope: { kind: "jira-project",projectKey: "CHECKOUT",connectorId,capability: jiraCreate.capability },
        agentProfileId: e.agentProfileId,effect: "approval-required",createdAt: timestamp,updatedAt: timestamp,createdBy: actor.principalId,updatedBy: actor.principalId };
      await s.insert("exec_policy_current",{ ...scope,epoch: 1,value });
      await s.insert("exec_policies",{ ...scope,epoch: 1,value });
    });
    const deps = { clock,ids,ceilings: e.effectiveLimits,providerId: snapshot.modelConfiguration.providerId,modelId: snapshot.modelConfiguration.modelId,
      model: simulatedGraphModel(clock,catalog,{ schedule: () => () => {} }),jira: { connectorId,projectKey: "CHECKOUT",provider,gateway: demo.tools } };
    const host = await openDurableExecution(f.runtime,actor,e.simulationGeneration,deps);
    const input = { agentProfileId: e.agentProfileId,idempotencyKey: "follow-up",jiraTask: { question: "Create a follow-up task for the checkout investigation." } };
    const admitted = await host.admit(input);
    expect(await host.store.content(admitted.id,"input")).toEqual(input.jiraTask);
    const waiting = await host.run(admitted.id,"first",1000,new AbortController().signal);
    const activities = async () => ({
      events: (await host.store.observe(admitted.id,0)).page?.events.map(event => event.type),
      calls: (await f.db.collection("exec_model_results").find({executionId: admitted.id}).toArray())
        .map(call => ({ kind: call.value.outcome.kind,code: call.value.outcome.code }))
    });
    expect(waiting,JSON.stringify([(await host.store.findById(admitted.id)).terminalOutcome,await activities()])).toMatchObject({ status: "updated",execution: { status: "waiting-human" } });
    expect(provider.counters.entries).toBe(0);
    const approval = await f.db.collection("exec_approvals").findOne({ executionId: admitted.id });
    expect(approval?.value.status).toBe("pending");
    const reloaded = await openDurableExecution(f.runtime,reviewerActor,e.simulationGeneration,deps);
    const listed = await reloaded.listApprovals(admitted.id);
    expect(listed.items.map(a => a.id)).toEqual([approval!.value.id]);
    await reloaded.resolve(admitted.id,String(approval!.value.id),{ expectedRevision: 1,decision: "approved",reason: "reviewed" });
    const worker = await openDurableExecution(f.runtime,actor,e.simulationGeneration,deps);
    expect((await worker.store.resume(admitted.id,3)).status).toBe("updated");
    const finished = await worker.run(admitted.id,"second",1000,new AbortController().signal);
    expect(finished,JSON.stringify([(await worker.store.findById(admitted.id)).terminalOutcome,await activities()])).toMatchObject({ status: "updated",execution: { status: "succeeded" } });
    const result = JiraTaskResultDto.parse(await worker.store.content(admitted.id,"result"));
    expect(result.issue.projectId).toBe(projectId);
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
    await f.runtime.transaction("withdraw-synthetic-share",async tx => {
      await tx.collection("connector_shares").updateOne({ organisationId,workspaceId,connectorId },{ $set: { status: "revoked" },$inc: { revision: 1 } });
    });
    await expect(worker.store.content(admitted.id,"result")).rejects.toMatchObject({ code: "not_found" });
  } finally { await iam.close(); await f.close(); }
},30000);
