import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import { currentExecutionPolicy,MongoExecutionPolicies,MongoExecutionApprovals,MongoExecutionStore,MongoExecutionTools,MongoGraphState } from "@agentcontext/adapters-mongodb";
import { secretAdministration,secretInspection,secretResolution,secretRetirement } from "@agentcontext/adapters-secrets-manager";
import { ActionBoundary } from "@agentcontext/credential-management";
import { canonicalJson,defaultConnectorRestrictions,jiraCreate,sha256,type ToolPermissionPolicy,type ApprovalBinding } from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { aws,clock as epoch,openFixture,target,value } from "./fixture";

const deadlines = ["lease","elapsed","policy","authority","history","approval","credential","session","delegation","owner-lifetime"] as const;
const cases = deadlines.flatMap(constraint => [-1,0,1].map(offset => ({ constraint,offset })));
it.each(cases)("durable $constraint issue at expiry offset $offset",async ({ constraint,offset }) => {
  const now = epoch.now().getTime(), earliest = now+100;
  let time = now;
  const clock = { now: () => new Date(time) };
  const f = await openFixture(clock),{ actor: manager,service } = f;
  const personal = constraint === "delegation" || constraint === "owner-lifetime";
  const actor = constraint === "delegation" ? f.second : manager;
  const approvalCase = constraint === "approval";
  const binding = personal ? { ...f.binding,workspaceId: manager.workspaceId,ownerId: manager.principalId,authentication: "github-fine-grained-token" as const } : approvalCase ? { ...f.binding,provider: "jira" as const,authentication: "atlassian-integration" as const } : f.binding;
  const capability = approvalCase ? jiraCreate.capability : "read";
  const selectedTarget = { ...target,capability } as const;
  if (personal) {
    await f.db.collection("workspace_modes").updateOne({ workspaceId: manager.workspaceId },{ $set: { mode: "independent" } });
    await f.db.collection("connector_activations").updateOne({ id: binding.connectorId },{ $set: { mode: "independent" } });
    if (constraint === "owner-lifetime") await f.db.collection("iam_organisations").updateOne({ id: manager.organisationId },{
      $set: { "connectorPolicy.restrictions": { ...defaultConnectorRestrictions,maxPersonalLifetimeMs: 100 } } });
  }
  if (approvalCase) await f.db.collection("connector_activations").updateOne({ id: binding.connectorId },{
    $set: { "resources.0.member.provider": "jira","resources.0.member.kind": "project","resources.0.capabilities": [capability] } });
  if (constraint === "session") await f.db.collection("iam_sessions").updateOne({ id: actor.sessionId },{ $set: { expiresAt: new Date(earliest).toISOString() } });
  const writer = secretAdministration(aws),reader = secretResolution(aws),inspector = secretInspection(aws),cleanup = secretRetirement(aws);
  try {
    const synthetic = value().privateKey;
    const canary = personal ? { authentication: "github-fine-grained-token",token: synthetic } : approvalCase ? { authentication: "atlassian-integration",apiToken: synthetic } : { authentication: "github-installation",privateKey: synthetic };
    await service.submit(manager,binding,{ operationId: "store",connectorId: binding.connectorId,expectedRevision: 0,expiresAt: constraint === "credential" ? earliest : null },canary,writer,inspector);
    await service.verify(manager,binding,"store",reader,{ verify: async challenge => ({ challenge,scope: personal ? "workspace" : "installation",targets: [selectedTarget] }) });
    await service.activate(manager,binding,"store");
    if (constraint === "delegation") await service.delegate(manager,binding,{ expectedRevision: 2,expectedCredentialVersion: 1,principalId: actor.principalId,
      authorisation: { kind: "delegation",purposes: ["interactive"] },expiresAt: earliest,target: selectedTarget });
    const timestamp = clock.now().toISOString();
    const base = executionFixture(), tool = approvalCase ? jiraCreate.tool : { id: "synthetic-read",version: 1 };
    const args = { projectKey: "SAMPLE",summary: "Synthetic",description: "Synthetic fixture" };
    const tenant = { organisationId: actor.organisationId,workspaceId: actor.workspaceId };
    const connectorId = binding.connectorId, resource = { id: target.providerResourceId };
    const snapshot = { ...base.compositionSnapshot,...tenant,tools: [{ tool,connectorId }],
      connectorBindings: [{ connectorId,mode: personal ? "independent" as const : "managed" as const,resourceIds: [resource.id],requiredCapabilities: [capability] }] };
    const execution = { ...base,...tenant,principalId: actor.principalId,compositionSnapshot: snapshot };
    const authorityUntil = (operation: string) => constraint === "authority" && operation === "tool" || constraint === "history" && operation === "admit" ? earliest : now+60000;
    const executionAuthority = { check: async (_tx: unknown,_who: unknown,_record: unknown,op: string) => ({
      role: "owner" as const,revision: 1,validUntil: authorityUntil(op) }) };
    const ids = { next: () => randomUUID() };
    const store = new MongoExecutionStore(f.runtime,actor,1,executionAuthority,clock,ids);
    await f.db.collection("exec_definitions").insertOne({ ...tenant,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: actor.principalId,
      createdAt: timestamp,name: "Synthetic read",description: "",status: "active",inputSchema: jiraCreate.inputSchema,
      outputSchema: jiraCreate.outputSchema,capabilities: [approvalCase ? "external-write" : "external-read"],sideEffect: approvalCase ? jiraCreate.effect : "read-only",timeoutMs: 1000,maxAttempts: 1 } });
    expect(await store.create(execution,"synthetic-start",{ question: "Read the selected repository" })).toBe("created");
    const lease = await store.acquireLease(execution.id,"worker",constraint === "lease" ? 100 : 30000);
    if (lease.status !== "acquired") throw Error("Missing lease");
    await store.transition(lease.lease,1,"running",null);
    const graph = snapshot.graph, call = { id: "proposal",modelCallId: "turn-1",tool,arguments: args };
    const graphStore = new MongoGraphState(store,lease.lease);
    await graphStore.persistCheckpoint({ id: "parent",parentId: null,namespace: "",graph,formatVersion: 1,pendingWrites: [],
      state: { format: 1,checkpoint: { v: 4,id: "parent",ts: timestamp,channel_versions: {},versions_seen: {},channel_values: {
        data: { format: 1,graph: { ...graph },executionId: execution.id,steps: 2,turn: 1,messages: [],outcome: { kind: "tool-calls",calls: [call] },edge: null,finished: false }
      } },metadata: { source: "loop",step: 2,parents: {} },newVersions: {} } });
    let approvalRequired = false;

    const occurrence = { namespace: "",nodeId: "tools",occurrence: "turn-1",ordinal: 0 };
    const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1",tenant.organisationId,tenant.workspaceId,execution.id,1,
      graph.id,graph.version,"","tools","turn-1",0]));
    const argumentsHash = await sha256(canonicalJson(args));
    const policy: ToolPermissionPolicy = { ...tenant,id: "policy",name: "Synthetic policy",revision: 1,subject: { kind: "members" },
      tool: { kind: "exact",...tool },agentProfileId: execution.agentProfileId,scope: { kind: "any" },effect: approvalCase ? "approval-required" : "allow",
      status: "active",expiresAt: constraint === "policy" ? new Date(earliest).toISOString() : null,
      createdBy: actor.principalId,updatedBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp };
    expect(await new MongoExecutionPolicies(store).commit(execution.id,policy,0,0,{ ...tenant,id: "create-policy",requestId: "create",
      actorId: actor.principalId,resourceType: "tool-policy",resourceId: policy.id,action: "tool-policy:create",outcome: "success",timestamp,metadata: {} })).toBe(true);
    const context = { ...tenant,generation: 1,principalId: actor.principalId,role: "owner" as const,executionId: execution.id,agentProfileId: execution.agentProfileId,
      profileVersionId: snapshot.agentProfileVersionId,graph,invocationId,attemptId: null,argumentHash: argumentsHash,tool,connectorId,capability,resource };
    const gateway = new MongoExecutionTools(store,lease.lease,async u => {
      const decision = await currentExecutionPolicy(u.tx,context,u.now);
      if (decision.effect === "deny") throw Error("Denied");
      return { validUntil: decision.validUntil ?? now+60000,approvalRequired: approvalRequired || decision.effect === "approval-required" };
    });
    await gateway.ensureIntent({ tool,connectorId,resource,invocationId,idempotencyKey: await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash),
      argumentsHash,occurrence,effect: approvalCase ? jiraCreate.effect : "read-only",argumentHashAlgorithm: "sha256-json-v1",checkpointId: "parent",maxAttempts: 1 });
    const approvedBinding: ApprovalBinding = { ...tenant,generation: 1,principalId: actor.principalId,executionId: execution.id,
      agentProfileId: execution.agentProfileId,profileVersionId: snapshot.agentProfileVersionId,graph,invocationId,tool,connectorId,resource,
      capability,knowledgeScopes: [],citation: null,obligations: [{ id: policy.id,version: 1 }],argumentHash: argumentsHash,hashAlgorithm: "sha256-json-v1",
      preview: { operation: "jira-create-issue@1",parameters: args,issueType: "Task",provider: "synthetic-jira" } };
    const approvals = (s: MongoExecutionStore) => new MongoExecutionApprovals(s,async () => ({ binding: approvedBinding,
      epoch: 1,minimumRole: "owner",actorRole: "owner",expiresAt: earliest,validUntil: now+60000 }));
    const approval = approvalCase ? await approvals(store).request(lease.lease,approvedBinding) : null;
    if (approval) await approvals(new MongoExecutionStore(f.runtime,f.second,1,executionAuthority,clock,ids)).resolve(execution.id,approval.id,
      { expectedRevision: 1,decision: "approved",reason: "reviewed" });
    const claimed = await gateway.claim(invocationId,1);
    if (claimed.status !== "admitted") throw Error("Missing attempt");
    if (approval) await approvals(store).consume(lease.lease,approval.id,claimed.receipt);
    const identity = { ...actor,receipt: claimed.receipt,credentialRevision: 1 };
    let dispatches = 0;
    const provider = { async dispatch(_identity: unknown,material: unknown) {
      expect(JSON.stringify(material) === JSON.stringify(canary)).toBe(true);
      dispatches++;
    } };
    const authority = gateway.credentialAction(service,tool,capability,args);
    const changing = new ActionBoundary(authority,{ async readExact(...params) {
      const material = await reader.readExact(...params); approvalRequired = true; return material;
    } },provider,clock);
    if (!approvalCase) await expect(changing.execute(identity)).rejects.toThrow(); expect(dispatches).toBe(0);
    approvalRequired = false;
    const action = new ActionBoundary({ async current(identity,phase) {
      const decision = await authority.current(identity,phase);
      if (phase === "issue") {
        const expected = constraint === "elapsed" ? now+base.effectiveLimits.maxDurationMs : earliest;
        console.log("Durable issue bounds", { returned: decision?.validUntil,expected,
          issued: await f.db.collection("exec_attempts").countDocuments({ issuedAt: { $ne: null } }),dispatches });
        expect(decision?.validUntil).toBe(expected);
        time = expected+offset;
      }
      return decision;
    } },reader,provider,clock);
    await expect(action.execute({ ...identity,receipt: { ...claimed.receipt,fence: { ...claimed.receipt.fence,fencingToken: 44 } } })).rejects.toThrow();
    if (offset < 0) await action.execute(identity);
    else await expect(action.execute(identity)).rejects.toThrow("access-denied");
    // Restore the pre-expiry clock only to test the independent durable single-issue fence.
    time = now;
    await expect(action.execute(identity)).rejects.toThrow();
    expect(dispatches).toBe(offset < 0 ? 1 : 0);
    expect(await f.db.collection("exec_evidence").countDocuments()).toBe(0);
    expect(await f.db.collection("exec_approvals").countDocuments({ "value.status": "consumed" })).toBe(approvalCase ? 1 : 0);
    expect(await f.db.collection("exec_invocations").countDocuments({ credentialPin: { $type: "string" } })).toBe(1);
    expect(await f.db.collection("exec_attempts").countDocuments({ issuedAt: { $ne: null } })).toBe(1);
    expect(await f.db.collection("exec_records").findOne({ executionId: execution.id })).toMatchObject({ deadlineMs: now+base.effectiveLimits.maxDurationMs });
    expect(await f.db.collection("exec_attempts").findOne({ "value.attemptId": claimed.receipt.attemptId })).toMatchObject({ issuedAt: timestamp,outcome: null });
    for (const table of ["exec_records","exec_checkpoints","exec_invocations","exec_attempts","exec_traces","exec_content","exec_outbox","audit_events"]) {
      const rows = await f.db.collection(table).find({}).toArray();
      expect(rows.length,table).toBeGreaterThan(0);
      expect(JSON.stringify(rows).includes(synthetic),table).toBe(false);
    }
    await service.revoke(manager,binding,1,"cleanup"); await service.cleanup(manager,binding,2,cleanup);
  } finally { writer.close(); reader.close(); inspector.close(); cleanup.close(); await f.close(); }
},30000);
