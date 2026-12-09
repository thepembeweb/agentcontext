import { ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import { ApprovalBindingDto, ResolveApprovalDto } from "@agentcontext/contracts";
import { ApprovalConsumptionCommittedError, effectiveApprovalStatus, evaluateToolPolicies, maxWorkspaceApprovals,
  maxWorkspaceToolPolicies, independentJiraTaskCreation, WorkspaceRoles, type ApprovalBinding, type AuditEvent, type HumanApproval,
  type RetiredToolPolicy, type ToolPermissionPolicy, type ToolPolicyContext, type WorkspaceRole } from "@agentcontext/domain";
import { sameToolAttemptReceipt, type ExecutionFence, type ToolAttemptReceipt } from "@agentcontext/domain/execution";
import type { TransactionContext } from "./transaction";
import { invocation } from "./execution-tools";
import { appendAudit, tenantOf } from "./records";
import { decode, fingerprint, parse } from "./schema";
import { fail } from "./errors";
import type { MongoExecutionStore } from "./execution-store";
import { captureFence,next,policyEpoch,type ExecutionUnit } from "./execution-unit";

export async function currentExecutionPolicy(tx: TransactionContext,input: ToolPolicyContext,now: number,protectedIndependentJira = false) {
  const context = structuredClone(input), scope = tenantOf(context);
  const current = (await tx.collection("exec_policy_current").page(scope,{ "value.id": 1 },maxWorkspaceToolPolicies+1))
    .map(row => decode("exec_policy_current",row).value);
  if (current.length > maxWorkspaceToolPolicies) fail("invalid_record");
  return evaluateToolPolicies(context,current,await policyEpoch(tx,scope),now,protectedIndependentJira);
}
export class MongoExecutionPolicies {
  constructor(private readonly store: MongoExecutionStore) {}
  commit(executionId: string, proposed: ToolPermissionPolicy | RetiredToolPolicy, expectedEpoch: number, expectedRevision: number, audit: AuditEvent) {
    const policy = structuredClone(proposed), event = structuredClone(audit);
    return this.store.withExecution(executionId,"policy",async u => {
      const tenant = tenantOf(u.scope), filter = { ...tenant,"value.id": policy.id };
      const epoch = await policyEpoch(u.tx,tenant);
      const previous = await u.tx.collection("exec_policy_current").findOne(filter);
      const prior = previous ? decode("exec_policy_current",previous).value : null;
      if (expectedEpoch !== epoch || expectedRevision !== (prior?.revision ?? 0) || policy.revision !== next(expectedRevision) ||
          policy.organisationId !== tenant.organisationId || policy.workspaceId !== tenant.workspaceId || event.actorId !== this.store.actor.principalId ||
          event.organisationId !== tenant.organisationId || event.workspaceId !== tenant.workspaceId || event.resourceId !== policy.id || event.outcome !== "success") return false;
      const affectsIndependentJira = (candidate: ToolPermissionPolicy | null) => candidate?.tool.id === independentJiraTaskCreation.tool.id &&
        (candidate.tool.kind === "family" || candidate.tool.version === independentJiraTaskCreation.tool.version);
      if (affectsIndependentJira(prior) || (policy.status !== "retired" && affectsIndependentJira(policy))) {
        // Protected eligibility writes this same workspace fence while checking the applicable policy epoch.
        const fence = await u.tx.collection("workspace_modes").updateOne({
          ...tenant, status: "active", fence: { $lt: Number.MAX_SAFE_INTEGER }
        }, { $inc: { fence: 1 } });
        if (!fence.modifiedCount) fail("not_found");
      }
      const version = { ...tenant,schemaVersion: 1,epoch: next(epoch) };
      if (policy.status === "retired") {
        if (!prior || event.action !== "tool-policy:retire") return false;
        await u.tx.collection("exec_policy_current").deleteOne({ ...filter,"value.revision": expectedRevision });
        await u.tx.collection("exec_policies").insertOne(decode("exec_policies",{ ...version,value: { id: policy.id,status: policy.status,revision: policy.revision } }));
      } else {
        const action = !prior ? "create" : prior.status === policy.status ? "update" : policy.status === "disabled" ? "disable" : "enable";
        if (policy.updatedBy !== this.store.actor.principalId || event.action !== "tool-policy:"+action ||
            (prior ? prior.createdAt !== policy.createdAt || prior.createdBy !== policy.createdBy : policy.createdBy !== this.store.actor.principalId)) return false;
        const row = decode("exec_policy_current",{ ...version,value: policy });
        if (prior) {
          if (!(await u.tx.collection("exec_policy_current").replaceOne({ ...filter,"value.revision": expectedRevision },row)).matchedCount) return false;
        } else {
          if (await u.tx.collection("exec_policies").findOne(filter) || await u.tx.collection("exec_policy_current").count(tenant,maxWorkspaceToolPolicies) >= maxWorkspaceToolPolicies) return false;
          await u.tx.collection("exec_policy_current").insertOne(row);
        }
        await u.tx.collection("exec_policies").insertOne(decode("exec_policies",row));
      }
      await appendAudit(u.tx,event);
      return true;
    });
  }
}

type Rule = { binding: ApprovalBinding; epoch: number; minimumRole: WorkspaceRole; expiresAt: number;
  validUntil: number; actorRole: WorkspaceRole };
/** The policy owner resolves the current, complete proposal and its reviewer dependencies in the transaction. */
type Assessment = (u: ExecutionUnit,binding: ApprovalBinding,stage: "request" | "review" | "consume") => Promise<Rule>;
export class MongoExecutionApprovals {
  constructor(private readonly store: MongoExecutionStore,private readonly assess: Assessment) {}
  private async write(u: ExecutionUnit,row: HumanApproval,priorRevision: number) {
    const value = decode("exec_approvals",{ ...u.scope,schemaVersion: 1,value: row });
    if (priorRevision === 0) await u.tx.collection("exec_approvals").insertOne(value);
    else if (!(await u.tx.collection("exec_approvals").replaceOne({ ...u.scope,"value.id": row.id,"value.revision": priorRevision },value)).matchedCount) fail("conflict");
    const at = new Date(u.now).toISOString(), auditId = "approval-"+fingerprint([u.scope,row.id,row.revision]);
    await appendAudit(u.tx,{ ...tenantOf(u.scope),id: auditId,actorId: this.store.actor.principalId,requestId: u.row.value.correlationId,
      action: "approval:"+row.status,resourceId: row.id,resourceType: "approval",outcome: "success",timestamp: at,metadata: {} });
    const activity = { pending: "approval-requested",approved: "approval-approved",denied: "approval-denied",consumed: "approval-consumed",
      invalidated: "approval-invalidated",expired: "approval-expired" } as const;
    await u.activity(activity[row.status]);
    await u.trace({ kind: "approval",approvalId: row.id,invocationId: row.binding.invocationId,attemptId: row.consumption?.receipt.attemptId ?? null,auditId,
      revision: row.revision,status: row.status,requestedAt: row.createdAt,expiresAt: row.expiresAt,resolvedAt: row.resolution?.at ?? null,
      consumedAt: row.consumption?.at ?? null,reason: row.resolution?.reason ?? null });
    return value.value;
  }
  private async subject(u: ExecutionUnit,b: ApprovalBinding) {
    const r = await invocation(u,b.invocationId), e = u.row.value;
    if (!r || b.principalId !== e.principalId || b.agentProfileId !== e.agentProfileId || b.profileVersionId !== e.compositionSnapshot.agentProfileVersionId ||
        fingerprint(b.graph) !== fingerprint(e.compositionSnapshot.graph) || fingerprint(r.tool) !== fingerprint(b.tool) ||
        r.connectorId !== b.connectorId || fingerprint(r.resource ?? null) !== fingerprint(b.resource) || r.argumentsHash !== b.argumentHash ||
        r.argumentHashAlgorithm !== b.hashAlgorithm || e.cancellationRequestedAt || e.completedAt || u.row.deadlineMs === null || u.now >= u.row.deadlineMs) fail("conflict");
    return r;
  }
  list(executionId: string,after = "") {
    return this.store.withExecution(executionId,"review",async u => {
      const rows = await u.tx.collection("exec_approvals").page({ ...u.scope,"value.id": { $gt: after } },{ "value.id": 1 },33);
      const items = [];
      let validUntil = Infinity;
      for (const doc of rows.slice(0,32)) {
        const approval = decode("exec_approvals",doc).value;
        const rule = await this.assess(u,approval.binding,"review");
        if (this.store.actor.principalId === approval.binding.principalId || WorkspaceRoles.indexOf(rule.actorRole) > WorkspaceRoles.indexOf(rule.minimumRole) ||
            fingerprint(rule.binding) !== fingerprint(approval.binding)) fail("not_found");
        validUntil = Math.min(validUntil,rule.validUntil);
        items.push({ ...approval,status: effectiveApprovalStatus(approval,u.now,rule.epoch) });
      }
      if (this.store.clock.now().getTime() >= validUntil) fail("not_found");
      return { items,next: rows.length > 32 ? items.at(-1)!.id : null };
    });
  }
  lookup(fence: ExecutionFence,invocationId: string) {
    fence = captureFence(fence);
    return this.store.withExecution(fence.executionId,"tool",async u => {
      const raw = await u.tx.collection("exec_approvals").findOne({ ...u.scope,"value.binding.invocationId": invocationId });
      if (!raw) return null;
      const approval = decode("exec_approvals",raw).value;
      const rule = await this.assess(u,approval.binding,"consume");
      if (fingerprint(rule.binding) !== fingerprint(approval.binding) || this.store.clock.now().getTime() >= rule.validUntil) fail("not_found");
      return { ...approval,status: effectiveApprovalStatus(approval,u.now,rule.epoch) };
    },fence);
  }
  request(fence: ExecutionFence,proposed: ApprovalBinding) {
    fence = captureFence(fence);
    const binding = parse(ApprovalBindingDto,structuredClone(proposed)), id = this.store.ids.next("approval");
    return this.store.withExecution(fence.executionId,"tool",async u => {
      const r = await this.subject(u,binding);
      if (r.status !== "pending") fail("conflict");
      const rule = await this.assess(u,binding,"request");
      if (fingerprint(rule.binding) !== fingerprint(binding)) fail("conflict");
      const found = await u.tx.collection("exec_approvals").findOne({ ...u.scope,"value.binding.invocationId": r.invocationId });
      if (found) {
        const prior = decode("exec_approvals",found).value;
        if (fingerprint(prior.binding) !== fingerprint(binding) || prior.epoch !== rule.epoch) fail("conflict");
        return prior;
      }
      if (await u.tx.collection("exec_approvals").count({ ...tenantOf(u.scope),simulationGeneration: u.scope.simulationGeneration },maxWorkspaceApprovals) >= maxWorkspaceApprovals) fail("conflict");
      const approved = await this.write(u,{ id,binding,epoch: rule.epoch,minimumRole: rule.minimumRole,status: "pending",revision: 1,
        createdAt: new Date(u.now).toISOString(),expiresAt: new Date(Math.min(rule.expiresAt,u.row.deadlineMs!)).toISOString(),resolution: null,consumption: null },0);
      if (this.store.clock.now().getTime() >= rule.validUntil) fail("not_found");
      return approved;
    },fence);
  }
  private async load(u: ExecutionUnit,id: string) {
    const raw = await u.tx.collection("exec_approvals").findOne({ ...u.scope,"value.id": id });
    return raw ? decode("exec_approvals",raw).value : fail("not_found");
  }
  resolve(executionId: string,id: string,command: unknown) {
    const resolution = parse(ResolveApprovalDto,command);
    return this.store.withExecution(executionId,"review",async u => {
      const row = await this.load(u,id);
      await this.subject(u,row.binding);
      const rule = await this.assess(u,row.binding,"review"), principal = this.store.actor.principalId;
      if (principal === row.binding.principalId || WorkspaceRoles.indexOf(rule.actorRole) > WorkspaceRoles.indexOf(row.minimumRole) ||
          fingerprint(rule.binding) !== fingerprint(row.binding)) fail("not_found");
      if (row.status !== "pending" || resolution.expectedRevision !== row.revision) fail("conflict");
      const status = effectiveApprovalStatus(row,u.now,rule.epoch);
      const value = await this.write(u,{ ...row,revision: next(row.revision),status: status === "pending" ? resolution.decision : status,
        resolution: status === "pending" ? { ...resolution,actorId: principal,at: new Date(u.now).toISOString() } : null },row.revision);
      if (value.status !== "approved" && u.row.suspension?.approvalId === id && u.row.recovery && !u.row.recovery.claimId) u.row.recovery.dueMs = Math.min(u.row.recovery.dueMs,u.now);
      if (this.store.clock.now().getTime() >= rule.validUntil || this.store.clock.now().getTime() >= u.row.deadlineMs!) fail("not_found");
      return value;
    });
  }
  async consume(fence: ExecutionFence,id: string,input: ToolAttemptReceipt,witness?: () => undefined) {
    fence = captureFence(fence);
    const receipt = parse(ToolAttemptReceiptDto,input);
    const accepted = await this.store.withExecution(fence.executionId,"tool",async u => {
      const row = await this.load(u,id);
      const r = await this.subject(u,row.binding), rule = await this.assess(u,row.binding,"consume");
      if (fingerprint(rule.binding) !== fingerprint(row.binding)) fail("conflict");
      if (row.consumption) {
        if (!sameToolAttemptReceipt(row.consumption.receipt,receipt)) fail("conflict");
        return { row,historical: true };
      }
      const last = r.attempts.at(-1);
      if (!last || r.status !== "running" || !sameToolAttemptReceipt(last,receipt) || receipt.fence.fencingToken !== fence.fencingToken ||
          effectiveApprovalStatus(row,u.now,rule.epoch) !== "approved") fail("conflict");
      const value = await this.write(u,{ ...row,revision: next(row.revision),status: "consumed",consumption: { receipt,at: new Date(u.now).toISOString() } },row.revision);
      if (this.store.clock.now().getTime() >= Math.min(rule.validUntil,Date.parse(row.expiresAt))) fail("not_found");
      return { row: value,historical: false };
    },fence);
    const consumption = accepted.row.consumption!;
    if (accepted.historical) return { kind: "historical",consumption,witness: "not-repeated" } as const;
    try { witness?.(); }
    catch (cause) { throw new ApprovalConsumptionCommittedError(id,accepted.row.revision,consumption,"entered",cause); }
    return { kind: "recorded",consumption,witness: witness ? "completed" : "not-requested" } as const;
  }
}
