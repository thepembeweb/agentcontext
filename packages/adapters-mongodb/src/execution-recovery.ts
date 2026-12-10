import { NativeApprovalInterruptDto } from "@agentcontext/contracts";
import { ExecutionRecordDto } from "@agentcontext/contracts/execution";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { canonicalJson, effectiveApprovalStatus, sha256, type ApprovalSuspension } from "@agentcontext/domain";
import { transitionExecutionRecord } from "@agentcontext/domain/execution";
import { fail, PersistenceError } from "./errors";
import { scanExecutionHistory } from "./execution-history";
import type { ExecutionAuthority } from "./execution-store";
import { closeRunningAttempts } from "./execution-tools";
import { executionScope, policyEpoch, unit, type ExecutionRow, type ExecutionUnit } from "./execution-unit";
import { appendAudit } from "./records";
import { decode, fingerprint, parse, type Attribution } from "./schema";
import type { TransactionContext } from "./transaction";

// Delivery recovery and scheduled lifecycle inspection share the same authority and terminal writes.
export async function recoverExecution(tx: TransactionContext,row: ExecutionRow,now: number,authority: ExecutionAuthority,actor: Attribution) {
  const e = row.value;
  if (row.principalId !== actor.principalId || row.sessionId !== actor.sessionId) fail("not_found");
  if (row.foreground) return "ineligible" as const;
  if (e.completedAt) return "terminal" as const;
  if (row.lease && Date.parse(row.lease.expiresAt) > now) return "busy" as const;
  let pinChanged = false;
  let currentRevision = 0;
  let revoked: boolean;
  let rejected: "APPROVAL_DENIED" | "APPROVAL_EXPIRED" | "APPROVAL_INVALIDATED" | undefined;
  try {
    // Current authority may still hold after a connector revision changes. Continuity then needs independent evidence.
    const proof = await authority.check(tx,actor,row.value,"work");
    currentRevision = proof.revision;
    revoked = now >= proof.validUntil;
    pinChanged = (proof.dependencyPin ?? null) !== (row.dependencyPin ?? null);
  }
  catch (error) { if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error; revoked = true; }
  const expired = row.deadlineMs !== null && now >= row.deadlineMs;
  if (!revoked && !expired && !e.cancellationRequestedAt) {
    const progress = await scanExecutionHistory(tx,row);
    if (progress.outcome === "complete") {
      if (progress.watermark < currentRevision) return "pending" as const;
      if (pinChanged || now >= row.authorityUntil) return "unproven" as const;
      if (e.status !== "waiting-human") return e.status === "waiting-tool" ? "waiting-tool" as const : "complete" as const;
      const approval = row.suspension && await suspendedApproval(unit(tx,row,now),row.suspension);
      if (!approval) return "unproven" as const;
      const status = effectiveApprovalStatus(approval,now,await policyEpoch(tx,executionScope(e)));
      if (status === "pending" || status === "approved") return "waiting-human" as const;
      rejected = status === "denied" ? "APPROVAL_DENIED" : status === "expired" ? "APPROVAL_EXPIRED" : "APPROVAL_INVALIDATED";
    } else {
      if (progress.outcome !== "interrupted") return progress.outcome;
      revoked = true;
    }
  }
  const u = unit(tx,row,now), ts = new Date(now).toISOString();
  const failure = rejected ?? (revoked ? "AUTHORIZATION_REVOKED" : "EXECUTION_TIMEOUT");
  row.value = parse(ExecutionRecordDto,e.cancellationRequestedAt ? transitionExecutionRecord(e,"cancelled",ts,{ status: "cancelled" }) :
    transitionExecutionRecord(e,"failed",ts,{ status: "failed",code: failure,message: rejected ? "The approval no longer permits this operation." : revoked ? "Execution authority was lost." : "Execution deadline elapsed." }));
  await closeRunningAttempts(u);
  await appendAudit(tx,{ id: "execution-recovery-"+fingerprint([u.scope,e.revision]),organisationId: row.organisationId,workspaceId: row.workspaceId,
    actorId: row.principalId,requestId: e.correlationId,timestamp: ts,resourceType: "execution",resourceId: row.executionId,action: "execution:recover",
    outcome: "success",metadata: { correlationId: e.correlationId,executionStatus: row.value.status } });
  row.lease = null; row.claimed = false; row.suspension = null; delete row.recovery;
  await u.activity(row.value.status);
  await u.trace({ kind: "execution",state: row.value.status,revision: row.value.revision,workerAttempt: e.workerAttempts });
  if (!(await tx.collection("exec_records").replaceOne({ ...u.scope,epoch: row.epoch,"value.revision": e.revision },decode("exec_records",row))).modifiedCount) fail("conflict");
  return "terminal" as const;
}

export async function suspendedApproval(u: ExecutionUnit, ref: ApprovalSuspension) {
  const [head] = await u.tx.collection("exec_checkpoints").page({ ...u.scope,"value.namespace": "" },{ "value.sequence": -1 },1);
  if (!head) return null;
  const cp = decode("exec_checkpoints",head).value;
  if (cp.id !== ref.checkpointId) return null;
  const writes = await u.tx.collection("exec_pending").page({ ...u.scope,checkpointId: cp.id,"write.channel": "__interrupt__" },{ "write.index": 1 },2);
  const native = writes.length === 1 && NativeApprovalInterruptDto.safeParse(decode("exec_pending",writes[0]).write.value);
  if (!native || !native.success || fingerprint(native.data.value) !== fingerprint(ref)) return null;
  const approval = await u.tx.collection("exec_approvals").findOne({ ...u.scope,"value.id": ref.approvalId,"value.binding.invocationId": ref.invocationId });
  const invocation = await u.tx.collection("exec_invocations").findOne({ ...u.scope,"value.invocationId": ref.invocationId,"value.checkpointId": cp.id });
  if (!invocation || !approval) return null;
  const r = decode("exec_invocations",invocation).value, envelope = parse(NativeGraphEnvelopeDto,cp.state);
  const state = parse(RuntimeGraphStateDto,envelope.checkpoint.channel_values.data);
  const call = state.outcome?.kind === "tool-calls" && state.outcome.calls[r.occurrence.ordinal];
  return call && state.executionId === u.row.executionId && r.occurrence.occurrence === "turn-"+state.turn &&
    fingerprint(call.tool) === fingerprint(r.tool) && await sha256(canonicalJson(call.arguments)) === r.argumentsHash ?
    decode("exec_approvals",approval).value : null;
}
