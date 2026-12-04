import { expect,it } from "vitest";
import { MongoInfrastructure,IamState,IamPlatform } from "@agentcontext/adapters-mongodb";
import { ToolPermissionPolicyDto } from "@agentcontext/contracts";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { verifyPopulatedCredentialUpgrade } from "../../../packages/adapters-mongodb/test/credential-upgrade-check";
import { verifyPopulatedQueueUpgrade } from "../../../packages/adapters-mongodb/test/queue-upgrade-check";
import { executionAuthority } from "../src/durable-execution";
import { latch } from "./iam-fixture";
import { decision,pass,record,recovery,suspended,terminal } from "./suspension-fixture";

it.each(["denial","expiry","deadline","policy","authority","004 upgrade"])("settles %s from durable suspension alone",async scenario => suspended(async s => {
  const before = (await record(s))!,scope = { executionId: s.id };
  const checkpoint = await s.f.db.collection("exec_checkpoints").find(scope).toArray();
  const approval = (await s.f.db.collection("exec_approvals").findOne(scope))!.value;
  const expiry = Date.parse(approval.expiresAt);
  expect(expiry).toBeLessThan(before.deadlineMs);
  let code = "APPROVAL_DENIED";
  if (scenario === "004 upgrade") {
    // Remove only the unpublished schedule from this real, checkpointed execution.
    await s.f.db.collection("exec_records").updateOne(scope,{ $unset: { recovery: "" } });
    await verifyPopulatedQueueUpgrade(s.f.runtime,["iam_sessions","exec_records","exec_approvals","exec_models","exec_invocations","exec_checkpoints"]);
  }
  expect(await pass(s)).toContain("suspension_waiting-human");
  expect((await record(s))!.recovery.dueMs).toBeLessThanOrEqual(expiry);
  if (scenario === "denial" || scenario === "004 upgrade") await decision(s,"denied");
  if (scenario === "expiry") { s.setTime(expiry); code = "APPROVAL_EXPIRED"; }
  if (scenario === "deadline") { await decision(s,"approved"); s.setTime(before.deadlineMs); code = "EXECUTION_TIMEOUT"; }
  if (scenario === "policy") {
    const doc = await s.f.db.collection("exec_policy_current").findOne({});
    const original = ToolPermissionPolicyDto.parse(doc!.value),actor = s.review.store.actor;
    const policy = { ...original,revision: 2,updatedBy: actor.principalId,name: "Updated approval policy" };
    expect(await s.review.policies.commit(s.id,policy,1,1,{ id: "change-policy",organisationId: actor.organisationId,workspaceId: actor.workspaceId,
      actorId: actor.principalId,requestId: "review",resourceType: "tool-policy",resourceId: policy.id,action: "tool-policy:update",
      outcome: "success",timestamp: original.updatedAt,metadata: {} })).toBe(true);
    code = "APPROVAL_INVALIDATED"; s.setTime((await record(s))!.recovery.dueMs);
  }
  if (scenario === "authority") {
    const actor = s.host.store.actor;
    await s.f.runtime.transaction("revoke-suspended-session",async tx => {
      const state = new IamState(tx,actor.organisationId);
      const result = await new IamPlatform(state).addGrant({ id: "revoke-execution",workspaceId: actor.workspaceId,subjectId: actor.principalId,
        subjectType: "user",resourceType: "agent",resourceId: before.value.agentProfileId,actions: ["agent:execute"],effect: "deny",
        expiresAt: null,createdAt: before.value.createdAt,createdBy: actor.principalId },{ id: "deny-audit",organisationId: actor.organisationId,
        workspaceId: actor.workspaceId,actorId: actor.principalId,requestId: "review",resourceId: "revoke-execution",resourceType: "resource-grant",
        action: "resource-grant:add",outcome: "success",timestamp: before.value.createdAt,metadata: {} },await state.revision());
      expect(result).toBe("created");
    });
    expect(await s.f.db.collection("iam_grants").countDocuments({ id: "revoke-execution" })).toBe(1);
    expect(await s.f.db.collection("exec_outbox").countDocuments(scope)).toBe(1);
    expect((await record(s))!.recovery.dueMs).toBeGreaterThan(0);
    await verifyPopulatedCredentialUpgrade(s.f.runtime);
    code = "AUTHORIZATION_REVOKED"; s.setTime((await record(s))!.recovery.dueMs);
  }
  expect(await pass(s)).toContain("suspension_terminal");
  expect(await pass(s)).toEqual([]);
  expect((await record(s))!.deadlineMs).toBe(before.deadlineMs);
  expect(await s.f.db.collection("exec_checkpoints").find(scope).toArray()).toEqual(checkpoint);
  expect(await s.f.db.collection("exec_outbox").countDocuments(scope)).toBe(scenario === "004 upgrade" ? 0 : 1);
  if (scenario === "deadline") expect(await s.host.store.resume(s.id,4)).toMatchObject({ status: "invalid_transition" });
  await terminal(s,code);
}),45000);

it.each(["resumed","cancelled","terminal before resume","terminal before cancellation","two reconcilers"])("fences the losing operation when %s wins",async scenario => suspended(async s => {
  const other = await MongoInfrastructure.open(testSettings(s.f.database));
  const claimed = latch(),release = latch();
  try {
    await decision(s,scenario === "resumed" || scenario === "terminal before resume" ? "approved" : "denied");
    if (scenario === "terminal before resume") s.setTime((await record(s))!.deadlineMs);
    const first = pass(s,{ runtime: other,barrier: async point => {
      if (point === "after-suspension-claim") { claimed.release(); await release.wait; }
    } });
    try {
      await Promise.race([claimed.wait,first.then(() => { throw Error("Expected claimed suspension"); })]);
      if (scenario === "resumed") expect(await s.host.store.resume(s.id,3)).toMatchObject({ status: "updated" });
      else if (scenario === "cancelled") expect(await s.host.store.requestCancellation(s.id,3)).toMatchObject({ status: "updated" });
      else if (scenario === "two reconcilers") expect(await pass(s)).toEqual([]);
    } finally { release.release(); }
    const outcomes = await first;
    if (scenario === "resumed" || scenario === "cancelled") {
      expect(outcomes).toContain("suspension_obsolete");
      expect((await record(s))!.value.status).toBe(scenario === "resumed" ? "queued" : "cancelled");
      expect(await s.f.db.collection("exec_outbox").countDocuments({ executionId: s.id,kind: "resume",revision: 4 })).toBe(Number(scenario === "resumed"));
      expect(await s.f.db.collection("audit_events").countDocuments({ resourceId: s.id,action: "execution:cancel" })).toBe(Number(scenario === "cancelled"));
      expect(await s.f.db.collection("audit_events").countDocuments({ resourceId: s.id,action: "execution:recover" })).toBe(0);
    } else {
      expect(outcomes).toContain("suspension_terminal");
      if (scenario === "terminal before cancellation") expect(await s.host.store.requestCancellation(s.id,3)).toMatchObject({ status: "stale" });
      if (scenario === "terminal before resume") expect(await s.host.store.resume(s.id,3)).toMatchObject({ status: "stale" });
      await terminal(s,scenario === "terminal before resume" ? "EXECUTION_TIMEOUT" : "APPROVAL_DENIED");
    }
    expect(s.entries()).toBe(1); expect(s.issues()).toBe(0);
  } finally { release.release(); await other.close(); }
}),45000);

it("keeps the original wait when a worker has a different connector installation",async () => suspended(async s => {
  const wrong = { ...s.services.execution,jira: { ...s.services.execution.jira!,connectorId: "unrelated-installation" } };
  await decision(s,"denied");
  expect(await pass(s,{ execution: wrong })).toContain("unavailable");
  const waiting = (await record(s))!;
  expect(waiting.value.status).toBe("waiting-human");
  s.setTime(waiting.recovery.dueMs);
  expect(await pass(s)).toContain("suspension_terminal");
  await terminal(s,"APPROVAL_DENIED");
}),45000);

it("detaches the claim before waiting and bounds inspection of a valid pending approval",async () => suspended(async s => {
  const waiting = (await record(s))!;
  const foreign = await s.host.admit({ agentProfileId: waiting.value.agentProfileId,idempotencyKey: "different-target",
    jiraTask: { question: "Create a follow-up task for the checkout investigation." } });
  const foreignScope = { executionId: foreign.id },foreignBefore = await s.f.db.collection("exec_records").findOne(foreignScope);
  const original = await recovery(s).claim(30000);
  expect(original).toBeTruthy();
  const mutable = { ...original! },now = s.services.execution.clock.now().getTime();
  const timing = { intervalMs: 200,retryMs: 100,maxBackoffMs: 2000,pages: 1 };
  const result = recovery(s).reconcile(mutable,timing,executionAuthority(s.services.execution));
  Object.assign(mutable,{ executionId: foreign.id,simulationGeneration: 17,revision: 99,principalId: "other",sessionId: "other",claimId: "other" });
  timing.intervalMs = 1000;
  expect(await result).toBe("waiting-human");
  expect(await s.f.db.collection("exec_records").findOne(foreignScope)).toEqual(foreignBefore);
  expect((await record(s))!.recovery).toMatchObject({ attempts: 1,lastMs: now,dueMs: now+200,claimId: null });
  for (let n = 0;n < 3;n++) {
    expect(await pass(s)).toEqual([]);
    s.setTime((await record(s))!.recovery.dueMs);
    expect(await pass(s)).toContain("suspension_waiting-human");
  }
  expect((await record(s))!.value).toMatchObject({ status: "waiting-human",revision: 3 });
  expect(await s.f.db.collection("exec_outbox").countDocuments({ executionId: s.id })).toBe(1);
  expect(s.entries()).toBe(1); expect(s.issues()).toBe(0);
}),45000);
