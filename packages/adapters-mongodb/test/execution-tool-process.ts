import { randomUUID } from "node:crypto";
import { ApprovalConsumptionCommittedError, type WriteOperationBinding } from "@agentcontext/domain";
import { MongoExecutionApprovals, PersistenceError, MongoExecutionTools, MongoExecutionStore, MongoInfrastructure, currentExecutionPolicy } from "../src";
import { decode } from "../src/schema";
import { actor, clock, tenant, timestamp } from "./fixtures";
import { testSettings } from "./database";

const [database, executionId, approvalId, boundary] = process.argv.slice(2);
if (!database || !executionId || !approvalId || !["before-issue","after-issue"].includes(boundary ?? "")) {
  throw new Error("Invalid tool worker fixture");
}
const runtime = await MongoInfrastructure.open(testSettings(database));
try {
  const store = new MongoExecutionStore(runtime, actor, 1, {
    async check(tx, who) {
      if (who.principalId !== actor.principalId || !await tx.collection("workspace_modes").updateAndRead(
        { ...tenant, status: "active" }, { $inc: { fence: 1 } })) throw new Error("Fixture authority unavailable");
      return { role: "owner", revision: 1, validUntil: clock.now().getTime() + 60_000 };
    }
  }, clock, { next: prefix => prefix + "-" + randomUUID() });
  const resumed = await store.resume(executionId,3);
  if (resumed.status !== "updated") throw new Error("Failed to resume approved execution");
  const acquired = await store.acquireLease(executionId,"worker-b",100);
  if (acquired.status !== "acquired") throw new Error("Failed to claim execution");
  const fence = acquired.lease;
  if ((await store.transition(fence,resumed.execution.revision,"running",null)).status !== "updated") throw new Error("Failed to start worker");

  const row = decode("exec_approvals",await runtime.db.collection("exec_approvals").findOne(
    { ...tenant,executionId,simulationGeneration: 1,"value.id": approvalId }));
  const binding = row.value.binding;
  if (row.value.status !== "approved" || binding.preview.operation !== "jira-create-issue@1" || !binding.resource || !binding.connectorId) {
    throw new Error("Approved Jira proposal required");
  }
  const context = { ...binding, resource: binding.resource, role: "owner" as const, attemptId: null };
  const ledger = new MongoExecutionTools(store,fence,async unit => {
    const policy = await currentExecutionPolicy(unit.tx,context,unit.now);
    if (policy.effect !== "approval-required") throw new Error("Fixture write policy unavailable");
    return { approvalRequired: true,validUntil: unit.now + 1000 };
  });
  const attempt = await ledger.claim(binding.invocationId,1);
  if (attempt.status !== "admitted") throw new Error("Attempt unavailable");
  const { receipt, idempotencyKey } = attempt;
  const approvals = new MongoExecutionApprovals(store,async unit => {
    const policy = await currentExecutionPolicy(unit.tx,context,unit.now);
    if (policy.effect !== "approval-required") throw new Error("Fixture approval policy unavailable");
    return { binding, epoch: policy.epoch, minimumRole: "owner", actorRole: "owner", expiresAt: unit.now + 1000, validUntil: unit.now + 1000 };
  });
  if (boundary === "before-issue") {
    await runtime.db.command({collMod: "audit_events",validator: {action: { $ne: "approval:consumed" }}});
    try {
      let failed = false;
      try { await approvals.consume(fence,approvalId,receipt); } catch (error) { failed = error instanceof PersistenceError && error.code === "invalid_record"; }
      if (!failed || await runtime.db.collection("exec_approvals").countDocuments({"value.status": "consumed"})) throw Error("Consumption was not rolled back");
    } finally { await runtime.db.command({collMod: "audit_events",validator: {}}); }
  }
  let witnesses = 0;
  let acknowledgedAsCommitted = false;
  try {
    await approvals.consume(fence,approvalId,receipt,() => { witnesses++; throw new Error("Lost witness acknowledgement"); });
  } catch (err) {
    if (!(err instanceof ApprovalConsumptionCommittedError)) throw err;
    acknowledgedAsCommitted = true;
  }
  const history = await approvals.consume(fence,approvalId,receipt,() => { witnesses++; });
  if (!acknowledgedAsCommitted || history.kind !== "historical" || witnesses !== 1) throw new Error("Consumption witness repeated");
  if (boundary === "after-issue") {
    const args = { ...binding.preview.parameters };
    const submitted = structuredClone(receipt), submittedArgs = structuredClone(args);
    const issuing = ledger.markIssue(submitted,idempotencyKey,submittedArgs);
    Object.assign(submitted,{ attemptId: "unused" });
    Object.assign(submittedArgs,{ summary: "unused" });
    if (!await issuing) throw new Error("Missing issue grant");
    const operation: WriteOperationBinding = { provider: "synthetic-jira", ...tenant, generation: 1, executionId,
      connectorId: binding.connectorId, projectId: binding.resource.id, invocationId: binding.invocationId,
      operationKey: idempotencyKey, argumentHash: binding.argumentHash, tool: binding.tool, approvalId, attemptId: receipt.attemptId };
    await runtime.db.collection("fixture_tool_effects").insertOne({ binding: operation, issue: { provider: "synthetic-jira",
      projectId: binding.resource.id,projectKey: "CHECKOUT", issueType: "Task",issueId: "synthetic-jira-issue-1",issueKey: "CHECKOUT-1",createdAt: timestamp } });
    if (await ledger.markIssue(receipt,idempotencyKey,args)) throw new Error("Duplicate issue grant");
    await runtime.db.command({collMod: "exec_events",validator: { "value.type": { $ne: "tool-succeeded" }}});
    try {
      let failed = false;
      try {
        await ledger.publish(receipt,{effect: "completed",resultRef: "tool:"+receipt.attemptId,externalRef:"synthetic-jira-issue-1"},
          {tool: binding.tool,connectorId: binding.connectorId,resource: binding.resource,argumentHash: binding.argumentHash,
            approvalId,attemptId: receipt.attemptId,value: { observed: true }});
      } catch (error) { failed = error instanceof PersistenceError && error.code === "invalid_record"; }
      if (!failed || await runtime.db.collection("exec_evidence").countDocuments({}) ||
          await runtime.db.collection("exec_attempts").countDocuments({ outcome: { $ne: null } })) throw Error("Tool settlement was not rolled back");
    } finally { await runtime.db.command({collMod: "exec_events",validator: {}}); }
    const observed = { effect: "completed",externalRef: "synthetic-jira-issue-1" } as const;
    if (await ledger.retainLateEvidence(receipt,{ effect: "unknown",code: "unobserved" }) !== "retained" ||
        await ledger.retainLateEvidence(receipt,observed) !== "retained" ||
        await ledger.retainLateEvidence(receipt,observed) !== "unchanged" ||
        await ledger.retainLateEvidence(receipt,{ effect: "not-executed",code: "not-dispatched" }) !== "conflict") {
      throw Error("Historical evidence refinement or replay failed");
    }
  }
  process.send?.({ boundary, fence, receipt, witnesses });
  await new Promise<never>(() => {});
} finally { await runtime.close(); }
