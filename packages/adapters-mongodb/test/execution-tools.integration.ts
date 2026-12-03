import { fork } from "node:child_process";
import { once } from "node:events";
import { expect,it } from "vitest";
import { ExecutionCheckpointInputDto, ExecutionLeaseDto, ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import { canonicalJson, jiraCreate, sha256, type ApprovalBinding, type ToolPermissionPolicy } from "@agentcontext/domain";
import { toolOperationKey, type ExecutionFence } from "@agentcontext/domain/execution";
import { MongoExecutionTools, MongoExecutionApprovals, MongoExecutionPolicies, MongoExecutionStore, MongoGraphState, MongoInfrastructure,
  currentExecutionPolicy, type ExecutionAuthority } from "../src";
import { decode } from "../src/schema";
import { actor,tenant,timestamp,workspace } from "./fixtures";
import { testDatabase,testSettings } from "./database";
import { executionFixture } from "./execution-conformance";

it.each(["before-issue","after-issue","review-denied"])("recovers the exact consumed write after interruption %s",async boundary => {
  const f = await testDatabase();
  const other = await MongoInfrastructure.open(testSettings(f.database));
  try {
    let ms = Date.parse(timestamp), ordinal = 0;
    const clock = { now: () => new Date(ms) }, ids = { next: (p: string) => p+"-"+ ++ordinal };
    let entered!: () => void,release!: () => void;
    const resolving = new Promise<void>(resolve => { entered = resolve; });
    const unlocked = new Promise<void>(resolve => { release = resolve; });
    const authority: ExecutionAuthority = { async check(tx,who,_e,operation) {
      const reviewer = who.principalId === "reviewer" || who.principalId === "other-reviewer";
      if (reviewer !== (operation === "review") || !await tx.collection("workspace_modes").updateAndRead({ ...tenant,status: "active" },{ $inc: { fence: 1 } })) throw Error("Denied");
      if (who.principalId === "reviewer" && operation === "review") { entered(); await unlocked; }
      return { role: "owner",revision: 1,validUntil: ms+60000 };
    } };
    await f.db.collection("workspace_modes").insertOne(workspace);
    await f.db.collection("iam_organisations").insertOne(decode("iam_organisations",{ id: actor.organisationId,name: "Fixture",slug: "fixture",
      status: "active",connectorPolicy: { allowIndependentConnectors: true },publicationPolicy: { requireIndependentReview: false },
      createdAt: timestamp,updatedAt: timestamp,schemaVersion: 1,revision: 1,fence: 1,singleton: "organisation" }));
    const a = new MongoExecutionStore(f.runtime,actor,1,authority,clock,ids), b = new MongoExecutionStore(other,actor,1,authority,clock,ids);
    const reviewer = new MongoExecutionStore(other,{ ...actor,principalId: "reviewer",sessionId: "reviewer-session" },1,authority,clock,ids);
    const base = executionFixture(), tool = jiraCreate.tool, connectorId = "jira-fixture",resource = { id: "project-checkout" };
    const snapshot = { ...base.compositionSnapshot,tools: [{ tool,connectorId }],connectorBindings: [{ connectorId,mode: "managed" as const,resourceIds: [resource.id],
      requiredCapabilities: [jiraCreate.capability] }] };
    const e = { ...base,compositionSnapshot: snapshot },graph = snapshot.graph;
    await f.db.collection("exec_definitions").insertOne(decode("exec_definitions",{ ...tenant,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: actor.principalId,
      createdAt: timestamp,name: "Jira",description: "",status: "active",inputSchema: jiraCreate.inputSchema,outputSchema: jiraCreate.outputSchema,capabilities: ["external-write"],
      sideEffect: jiraCreate.effect,timeoutMs: 1000,maxAttempts: 1 } }));
    expect(await a.create(e)).toBe("created");
    const claim = async (store: MongoExecutionStore,worker: string,revision: number) => {
      const claim = await store.acquireLease(e.id,worker,100);
      if (claim.status !== "acquired") throw Error("Expected lease");
      expect((await store.transition(claim.lease,revision,"running",null)).status).toBe("updated");
      return claim.lease;
    };
    const first = await claim(a,"worker-a",1);
    const args = { projectKey: "CHECKOUT",summary: "Review checkout",description: "Inspect a synthetic checkout." };
    const occurrence = { namespace: "",nodeId: "tools",occurrence: "turn-1",ordinal: 0 };
    const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1",e.organisationId,e.workspaceId,e.id,1,graph.id,graph.version,"","tools","turn-1",0]));
    const argumentsHash = await sha256(canonicalJson(args)), idempotencyKey = await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash);
    const intent = { tool,connectorId,resource,invocationId,idempotencyKey,argumentsHash,occurrence,effect: jiraCreate.effect,
      argumentHashAlgorithm: "sha256-json-v1" as const,checkpointId: "parent",maxAttempts: 1 };
    const call = { id: "proposal",modelCallId: "turn-1",tool,arguments: args };
    const cp = { id: "parent",parentId: null,namespace: "",graph,formatVersion: 1 as const,pendingWrites: [],
      state: { format: 1,checkpoint: { v: 4,id: "parent",ts: timestamp,channel_versions: {},versions_seen: {},channel_values: {
        data: { format: 1,graph,executionId: e.id,steps: 2,turn: 1,messages: [],outcome: { kind: "tool-calls",calls: [call] },edge: null,finished: false }
      } },metadata: { source: "loop",step: 2,parents: {} },newVersions: {} } };
    const graphStore = new MongoGraphState(a,first);
    if (boundary === "before-issue") {
      await f.db.command({ collMod: "exec_traces",validator: { "value.detail.kind": { $ne: "checkpoint" } } });
      try { await expect(graphStore.persistCheckpoint(ExecutionCheckpointInputDto.parse(cp))).rejects.toMatchObject({ code: "invalid_record" }); }
      finally { await f.db.command({ collMod: "exec_traces",validator: {} }); }
      expect(await f.db.collection("exec_checkpoints").countDocuments({})).toBe(0);
      expect(await f.db.collection("exec_events").countDocuments({ "value.type": "checkpoint" })).toBe(0);
    }
    expect(await graphStore.persistCheckpoint(ExecutionCheckpointInputDto.parse(cp))).toBe("persisted");
    const policy: ToolPermissionPolicy = { id: "policy",...tenant,name: "Independent review",revision: 1,subject: { kind: "members" },tool: { kind: "exact",...tool },
      agentProfileId: e.agentProfileId,scope: { kind: "any" },effect: "approval-required",status: "active",expiresAt: null,createdBy: actor.principalId,
      updatedBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp };
    expect(await new MongoExecutionPolicies(a).commit(e.id,policy,0,0,{ ...tenant,id: "policy-create",requestId: "create",actorId: actor.principalId,
      resourceType: "tool-policy",resourceId: policy.id,action: "tool-policy:create",outcome: "success",timestamp,metadata: {} })).toBe(true);
    const context = { ...tenant,generation: 1,principalId: actor.principalId,role: "owner" as const,executionId: e.id,agentProfileId: e.agentProfileId,
      profileVersionId: snapshot.agentProfileVersionId,graph,invocationId,attemptId: null,argumentHash: argumentsHash,tool,connectorId,capability: jiraCreate.capability,resource };
    const ledger = (store: MongoExecutionStore,fence: ExecutionFence) => new MongoExecutionTools(store,fence,async u => {
      const decision = await currentExecutionPolicy(u.tx,context,u.now);
      if (decision.effect !== "approval-required") throw Error("Missing scoped write policy");
      return { approvalRequired: true,validUntil: ms+60000 };
    });
    const mutableFence = { ...first }, original = ledger(a,mutableFence);
    mutableFence.workerId = "unused";
    const submittedIntent = structuredClone(intent), creating = original.ensureIntent(submittedIntent);
    submittedIntent.checkpointId = "unused";
    expect((await creating).status).toBe("created");
    expect((await original.find(invocationId))?.checkpointId).toBe(intent.checkpointId);
    const binding: ApprovalBinding = { ...tenant,generation: 1,principalId: actor.principalId,executionId: e.id,agentProfileId: e.agentProfileId,
      profileVersionId: snapshot.agentProfileVersionId,graph,invocationId,tool,argumentHash: argumentsHash,hashAlgorithm: "sha256-json-v1",connectorId,
      capability: jiraCreate.capability,resource,knowledgeScopes: [],citation: null,obligations: [{ id: policy.id,version: 1 }],
      preview: { operation: "jira-create-issue@1",parameters: args,issueType: "Task",provider: "synthetic-jira" } };
    const approvals = (store: MongoExecutionStore) => new MongoExecutionApprovals(store,async u => {
      const decision = await currentExecutionPolicy(u.tx,context,u.now);
      if (decision.effect !== "approval-required") throw Error("Missing policy");
      return { binding,epoch: decision.epoch,minimumRole: "owner",actorRole: "owner",expiresAt: ms+1000,validUntil: ms+1000 };
    });
    const approval = await approvals(a).request(first,binding);
    const ref = { approvalId: approval.id,invocationId,checkpointId: "parent" };
    await graphStore.putPending("parent",[{ taskId: "task",taskPath: "",channel: "__interrupt__",index: -3,value: { id: "pause",value: ref } }]);
    const suspending = a.transition(first,2,"waiting-human",null,ref);
    ref.checkpointId = "unused";
    expect((await suspending).status).toBe("updated");
    expect((await f.db.collection("exec_records").findOne({ executionId: e.id }))?.suspension.checkpointId).toBe("parent");
    const contender = new MongoExecutionStore(f.runtime,{ ...actor,principalId: "other-reviewer",sessionId: "reviewer-2" },1,authority,clock,ids);
    const denied = boundary === "review-denied";
    const firstDecision = approvals(reviewer).resolve(e.id,approval.id,{ expectedRevision: 1,decision: denied ? "denied" : "approved",reason: "reviewed" });
    await Promise.race([resolving,firstDecision]);
    const otherDecision = approvals(contender).resolve(e.id,approval.id,{ expectedRevision: 1,decision: denied ? "approved" : "denied",reason: "reviewed" });
    release();
    const decisions = await Promise.allSettled([firstDecision,otherDecision]);
    expect(decisions.map(d => d.status)).toEqual(["fulfilled","rejected"]);
    expect(await f.db.collection("audit_events").countDocuments({ action: { $in: ["approval:approved","approval:denied"] } })).toBe(1);
    if (denied) {
      expect(await a.recoverEligibility(e.id)).toBe("terminal");
      expect((await a.findById(e.id)).terminalOutcome).toMatchObject({ code: "APPROVAL_DENIED" });
      expect(await f.db.collection("exec_attempts").countDocuments({})).toBe(0);
      expect(await f.db.collection("fixture_tool_effects").countDocuments({})).toBe(0);
      return;
    }
    const worker = fork(new URL("./execution-tool-process.ts",import.meta.url),[f.database,e.id,approval.id,boundary],{
      execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"]
    });
    const exited = once(worker,"exit");
    const message = await (async () => {
      try {
        return await Promise.race([once(worker,"message").then(([m]) => m),exited.then(([code]) => {
          throw Error("Tool worker exited before reaching barrier: "+String(code));
        })]);
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
        await exited;
      }
    })();
    expect(message).toMatchObject({ boundary,witnesses: 1 });
    const second = ExecutionLeaseDto.parse(message.fence), receipt = ToolAttemptReceiptDto.parse(message.receipt);
    const controlled = ledger(b,second);
    expect(await approvals(b).consume(second,approval.id,receipt,() => { throw Error("Historical witness repeated"); })).toMatchObject({ kind: "historical" });
    ms += 101;
    expect(await a.reconcileDelivery(e.id,0,"redrive-unresolved-tool")).toBe("unresolved");
    const third = await claim(a,"worker-c",5), recovery = ledger(a,third);
    await expect(controlled.markIssue(receipt,idempotencyKey,args)).rejects.toMatchObject({ code: "conflict" });
    const decision = await recovery.recover(invocationId);
    expect(decision).toMatchObject({ status: "decision",decision: boundary === "after-issue" ? "provider_guarantee_required" : "known_failure" });
    if (boundary === "after-issue") {
      expect((await f.db.collection("exec_attempts").findOne({ executionId: e.id }))?.late).toEqual({ effect: "completed",externalRef: "synthetic-jira-issue-1" });
      const effect = await f.db.collection("fixture_tool_effects").findOne({ "binding.operationKey": idempotencyKey },{ projection: { _id: 0 } });
      const { JiraEffectDto } = await import("@agentcontext/contracts/jira-write");
      const known = JiraEffectDto.parse(effect);
      expect(await recovery.reconcile(invocationId,3,{ reconcile: () => ({ status: "confirmed",effect: known }),
        confirms: (_b,e): e is typeof known => JiraEffectDto.safeParse(e).success,confirmsAbsence: () => false })).toBe(true);
      expect(await recovery.recover(invocationId)).toMatchObject({ status: "replay",value: { issue: known.issue,reconciled: true } });
    }
    for (const [name,count] of Object.entries({ exec_invocations: 1,exec_attempts: 1,exec_approvals: 1,exec_policy_current: 1,exec_policies: 1,
      exec_evidence: boundary === "after-issue" ? 1 : 0,fixture_tool_effects: boundary === "after-issue" ? 1 : 0 })) {
      expect(await f.db.collection(name).countDocuments({}),name).toBe(count);
    }
    expect(await f.db.collection("audit_events").countDocuments({ action: "approval:consumed" })).toBe(1);
  } finally { await other.close(); await f.close(); }
},30000);
