import type { Clock, IdGenerator } from "@agentcontext/ports";
import { ExecutionRecordDto } from "@agentcontext/contracts/execution";
import { claimExecutionRecord, executionBudgetSnapshot, executionReplayLimit, isSuccessfulExecutionAdvance,
  LegalExecutionTransitions, maxExecutionLeaseMs, nextFencingToken, transitionExecutionRecord,
  type ExecutionFence, type ExecutionRecord, type ExecutionTerminalOutcome } from "@agentcontext/domain/execution";
import type { ExecutionMutationResult } from "@agentcontext/ports/execution";
import type { ModelJson, WorkspaceRole } from "@agentcontext/domain";
import type { ApprovalSuspension } from "@agentcontext/domain";
import { NativeApprovalInterruptDto } from "@agentcontext/contracts";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { canonicalJson, sha256 } from "@agentcontext/domain";
import type { MongoInfrastructure } from "./connection";
import { fail, PersistenceError } from "./errors";
import { scanExecutionHistory, verifiedThrough } from "./execution-history";
import { closeRunningAttempts } from "./execution-tools";
import { actorOf, appendAudit } from "./records";
import { decode, fingerprint, id, parse, type Attribution } from "./schema";
import type { TransactionContext } from "./transaction";

import { executionScope,next,unit,type ExecutionRow,type ExecutionUnit } from "./execution-unit";
export type ExecutionOperation = "admit" | "observe" | "cancel" | "work" | "tool" | "review" | "policy";
export interface ExecutionAuthority {
  /** Resolve current persisted dependencies and contend on their fences in the supplied transaction. */
  check(tx: TransactionContext, actor: Attribution, record: ExecutionRecord, operation: ExecutionOperation):
    Promise<{ revision: number; validUntil: number; role: WorkspaceRole | null }>;
}
export function owns(row: ExecutionRow, fence: ExecutionFence, now: number) {
  const lease = row.lease;
  return lease !== null && row.executionId === fence.executionId && row.simulationGeneration === fence.simulationGeneration &&
    lease.leaseId === fence.leaseId && lease.workerId === fence.workerId && lease.fencingToken === fence.fencingToken && Date.parse(lease.expiresAt) > now;
}
type Work<T> = (u: ExecutionUnit) => Promise<T>;
export class MongoExecutionStore {
  readonly actor: Attribution;
  constructor(readonly runtime: MongoInfrastructure, actor: Attribution, readonly generation: number,
    readonly authority: ExecutionAuthority, readonly clock: Clock, readonly ids: IdGenerator) {
    this.actor = Object.freeze(actorOf(actor));
    if (!Number.isSafeInteger(generation) || generation < 1) fail("invalid_input");
  }
  private tenant() {
    const { organisationId,workspaceId } = this.actor;
    return { organisationId,workspaceId,simulationGeneration: this.generation };
  }
  private async authorized(tx: TransactionContext, row: ExecutionRow, purpose: ExecutionOperation) {
    if (row.principalId !== this.actor.principalId && purpose !== "review" ||
        (purpose === "work" || purpose === "tool") && row.sessionId !== this.actor.sessionId) fail("not_found");
    return this.authority.check(tx,this.actor,row.value,purpose);
  }
  private async row(tx: TransactionContext, executionId: string) {
    const found = await tx.collection("exec_records").findOne({ ...this.tenant(),executionId: parse(id,executionId) });
    if (!found) fail("not_found");
    return decode("exec_records",found);
  }
  async withExecution<T>(executionId: string, purpose: ExecutionOperation, body: Work<T>, fence?: ExecutionFence) {
    return this.runtime.transaction("execution-"+purpose,async tx => {
      const row = await this.row(tx,executionId);
      const proof = await this.authorized(tx,row,purpose);
      const now = this.clock.now().getTime();
      if (now >= proof.validUntil) fail("not_found");
      if ((purpose === "work" || purpose === "tool") && !await verifiedThrough(tx,row,proof.revision,now)) fail("conflict");
      const filter = { ...this.tenant(), executionId, epoch: row.epoch, eventHead: row.eventHead, traceHead: row.traceHead,
        "value.revision": row.value.revision };
      const originalLease = row.lease, deadline = row.deadlineMs;
      if (fence && (!owns(row,fence,now) || !row.claimed || row.value.status !== "running" || row.value.cancellationRequestedAt ||
          deadline === null || now >= deadline)) fail("conflict");
      const before = fingerprint(row);
      const result = await body(unit(tx,row,now));
      if (before !== fingerprint(row)) {
        const replaced = await tx.collection("exec_records").replaceOne(filter,decode("exec_records",row));
        if (replaced.matchedCount !== 1) fail("conflict");
      }
      const end = this.clock.now().getTime();
      if (end < now || end >= proof.validUntil) fail("not_found");
      if (fence && (end >= Date.parse(originalLease!.expiresAt) || end >= deadline!)) fail("conflict");
      return result;
    });
  }
  private async previous(tx: TransactionContext, key: string, input: ModelJson | undefined) {
    const found = await tx.collection("exec_starts").findOne({ ...this.tenant(),principalId: this.actor.principalId,key: parse(id,key) });
    if (!found) return null;
    const receipt = decode("exec_starts",found), row = await this.row(tx,receipt.executionId);
    const proof = await this.authorized(tx,row,"observe");
    if (this.clock.now().getTime() >= proof.validUntil) fail("not_found");
    return receipt.fingerprint === fingerprint([input !== undefined,input ?? null]) ? { existing: row.value } : "input_conflict" as const;
  }
  findStart(key: string, input?: ModelJson) {
    const detached = structuredClone(input);
    return this.runtime.transaction("execution-find-start",tx => this.previous(tx,key,detached));
  }
  async create(proposed: ExecutionRecord, key?: string, protectedInput?: ModelJson) {
    const value = parse(ExecutionRecordDto,proposed), scope = executionScope(value), { principalId, sessionId } = this.actor;
    const input = protectedInput === undefined ? undefined : decode("exec_content",{ ...scope,schemaVersion: 1,kind: "input",epoch: 0,value: structuredClone(protectedInput) });
    if (value.organisationId !== this.actor.organisationId || value.workspaceId !== this.actor.workspaceId || value.principalId !== principalId ||
        value.simulationGeneration !== this.generation || value.revision !== 1 || value.status !== "queued" || value.cancellationRequestedAt ||
        value.startedAt || value.trigger || fingerprint(value.budget) !== fingerprint(executionBudgetSnapshot(value.effectiveLimits,[],0))) fail("invalid_input");
    return this.runtime.transaction("execution-admit",async tx => {
      // The IAM/workspace fences serialize admission, including an absent admission receipt.
      const proof = await this.authority.check(tx,this.actor,value,"admit");
      if (key !== undefined) {
        const existing = await this.previous(tx,key,input?.value);
        if (existing) return existing;
      }
      if (await tx.collection("exec_records").findOne({ executionId: value.id })) return "duplicate" as const;
      const row: ExecutionRow = { ...scope,principalId,sessionId,schemaVersion: 1,value,eventHead: 0,traceHead: 0,epoch: 0,lease: null,claimed: false,
        deadlineMs: null,firstClaimMs: null,authorityRevision: proof.revision,authorityUntil: proof.validUntil,authorityRole: proof.role,
        logicalTools: 0,attempts: 0,retries: 0,modelCalls: 0,hasInput: input !== undefined,suspension: null,plannedResumes: 0 };
      const u = unit(tx,row,this.clock.now().getTime());
      await u.activity("queued");
      await u.trace({ kind: "execution",state: "queued",revision: 1,workerAttempt: 0 });
      await tx.collection("exec_records").insertOne(decode("exec_records",row));
      if (input) await tx.collection("exec_content").insertOne(input);
      if (key !== undefined) await tx.collection("exec_starts").insertOne(decode("exec_starts",{ ...scope,schemaVersion: 1,principalId,key,
        fingerprint: fingerprint([input !== undefined,input?.value ?? null]) }));
      await appendAudit(tx,{ id: "execution-admit-"+fingerprint(scope),organisationId: value.organisationId,workspaceId: value.workspaceId,
        actorId: principalId,requestId: value.correlationId,timestamp: value.createdAt,resourceId: value.id,resourceType: "execution",
        action: "execution:start",outcome: "success",metadata: { correlationId: value.correlationId,executionStatus: "queued" } });
      if (this.clock.now().getTime() >= proof.validUntil) fail("not_found");
      return "created" as const;
    });
  }
  findById(executionId: string) { return this.withExecution(executionId,"observe",async u => u.row.value); }
  listByWorkspace(after: string | null = null) {
    return this.runtime.transaction("execution-list",async tx => {
      const docs = await tx.collection("exec_records").page({ ...this.tenant(),principalId: this.actor.principalId,
        ...(after !== null && { executionId: { $gt: parse(id,after) } }) },{ executionId: 1 },33);
      const items = [], expiry = [];
      for (const doc of docs.slice(0,32)) {
        const row = decode("exec_records",doc);
        const proof = await this.authorized(tx,row,"observe");
        items.push(row.value); expiry.push(proof.validUntil);
      }
      if (this.clock.now().getTime() >= Math.min(...expiry)) fail("not_found");
      return { items,next: docs.length > 32 ? items.at(-1)!.id : null };
    });
  }
  traces(executionId: string,after: number) {
    if (!Number.isSafeInteger(after) || after < 0) fail("invalid_input");
    return this.withExecution(executionId,"observe",async u => {
      const head = u.row.traceHead;
      const events = (await u.tx.collection("exec_traces").page({ ...u.scope,"value.sequence": { $gt: after } },{ "value.sequence": 1 },32))
        .map(d => decode("exec_traces",d).value);
      if (after > head || events.length !== Math.min(32,head-after) || events.some((e,i) => e.sequence !== after+i+1)) fail("invalid_record");
      return { events,floor: 0,head,more: after+events.length < head };
    });
  }
  advanceHistory(executionId: string, limit = 32) {
    return this.withExecution(executionId,"observe",u => scanExecutionHistory(u.tx,u.row,limit));
  }
  /** Internal worker recovery. The outcome contains no historical protected data. */
  recoverEligibility(executionId: string) {
    return this.runtime.transaction("execution-recovery",async tx => {
      const row = await this.row(tx,executionId), e = row.value, now = this.clock.now().getTime();
      if (row.principalId !== this.actor.principalId || row.sessionId !== this.actor.sessionId) fail("not_found");
      if (e.completedAt) return "terminal" as const;
      if (row.lease && Date.parse(row.lease.expiresAt) > now) return "busy" as const;
      let revoked = false;
      try { const proof = await this.authorized(tx,row,"work"); revoked = now >= proof.validUntil; }
      catch (error) { if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error; revoked = true; }
      const expired = row.deadlineMs !== null && now >= row.deadlineMs;
      if (!revoked && !expired && !e.cancellationRequestedAt) {
        const progress = await scanExecutionHistory(tx,row);
        if (progress.outcome !== "interrupted") return progress.outcome;
        revoked = true;
      }
      const u = unit(tx,row,now), ts = new Date(now).toISOString();
      const failure = revoked ? "AUTHORIZATION_REVOKED" : "EXECUTION_TIMEOUT";
      row.value = parse(ExecutionRecordDto,e.cancellationRequestedAt ? transitionExecutionRecord(e,"cancelled",ts,{ status: "cancelled" }) :
        transitionExecutionRecord(e,"failed",ts,{ status: "failed",code: failure,message: revoked ? "Execution authority was lost." : "Execution deadline elapsed." }));
      await closeRunningAttempts(u);
      row.lease = null; row.claimed = false; row.suspension = null;
      await u.activity(row.value.status);
      await u.trace({ kind: "execution",state: row.value.status,revision: row.value.revision,workerAttempt: e.workerAttempts });
      if (!(await tx.collection("exec_records").replaceOne({ ...u.scope,epoch: row.epoch,"value.revision": e.revision },decode("exec_records",row))).modifiedCount) fail("conflict");
      return "terminal" as const;
    });
  }
  observe(executionId: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) fail("invalid_input");
    return this.withExecution(executionId,"observe",async ({ tx,row,scope }) => {
      const events = after > row.eventHead ? [] : (await tx.collection("exec_events").page({ ...scope,"value.sequence": { $gt: after } },
        { "value.sequence": 1 },executionReplayLimit)).map(doc => decode("exec_events",doc).value);
      const available = after <= row.eventHead && events.length === Math.min(executionReplayLimit,row.eventHead-after) &&
        events.every((event,i) => event.sequence === after+i+1);
      return { record: row.value,page: available ? { events,reset: false,floor: 0,more: after+events.length < row.eventHead } : null };
    });
  }
  content(executionId: string, kind: "input" | "result") {
    return this.withExecution(executionId,"observe",async ({ row,tx,scope }) => {
      if (kind === "result" && row.value.status !== "succeeded") return null;
      const doc = await tx.collection("exec_content").findOne({ ...scope,kind,epoch: kind === "input" ? 0 : row.epoch });
      return doc ? decode("exec_content",doc).value : null;
    });
  }
  stageResult(fence: ExecutionFence, value: ModelJson) {
    const detached = structuredClone(value);
    return this.withExecution(fence.executionId,"work",async u => {
      const filter = { ...u.scope,kind: "result",epoch: fence.fencingToken };
      const row = decode("exec_content",{ ...filter,schemaVersion: 1,value: detached });
      const prior = await u.tx.collection("exec_content").findOne(filter);
      if (prior) {
        if (fingerprint(decode("exec_content",prior)) !== fingerprint(row)) fail("conflict");
        return;
      }
      await u.tx.collection("exec_content").insertOne(row);
      await u.trace({ kind: "result",stage: "staged",fence: fence.fencingToken });
    },fence);
  }
  acquireLease(executionId: string, workerId: string, durationMs: number) {
    const leaseId = this.ids.next("execution-lease");
    return this.withExecution(executionId,"work",async ({ row,now,trace }) => {
      if (!validDuration(durationMs) || !["queued","running"].includes(row.value.status) || row.value.cancellationRequestedAt ||
          row.deadlineMs !== null && now >= row.deadlineMs) return { status: "unavailable" } as const;
      if (row.lease && now < Date.parse(row.lease.expiresAt)) return { status: "busy" } as const;
      const epoch = nextFencingToken(row.epoch);
      if (epoch === null) return { status: "fence_exhausted" } as const;
      const ts = new Date(now).toISOString();
      const lease = { workerId,leaseId,fencingToken: epoch,executionId,simulationGeneration: this.generation,acquiredAt: ts,renewedAt: ts,
        expiresAt: new Date(Math.min(now+durationMs,row.deadlineMs ?? Infinity)).toISOString() };
      row.lease = lease;
      row.epoch = epoch;
      row.claimed = false;
      await trace({ kind: "lease",state: "acquired",workerId,leaseId,fence: epoch });
      return { status: "acquired",lease } as const;
    });
  }
  renewLease(fence: ExecutionFence, durationMs: number) {
    return this.withExecution(fence.executionId,"work",async ({ row,now }) => {
      if (!validDuration(durationMs) || !owns(row,fence,now) || !row.claimed || row.value.cancellationRequestedAt ||
          row.deadlineMs === null || now >= row.deadlineMs) return null;
      const fenceExpiry = row.lease!.expiresAt;
      row.lease = { ...row.lease!,renewedAt: new Date(now).toISOString(),expiresAt: new Date(Math.min(now+durationMs,row.deadlineMs)).toISOString() };
      if (this.clock.now().getTime() >= Math.min(Date.parse(fenceExpiry),row.deadlineMs)) fail("conflict");
      return row.lease;
    });
  }
  releaseLease(fence: ExecutionFence) {
    return this.withExecution(fence.executionId,"work",async ({ row,now,trace }) => {
      if (!owns(row,fence,now)) return false;
      row.claimed = false;
      row.lease = null;
      await trace({ kind: "lease",state: "released",workerId: fence.workerId,leaseId: fence.leaseId,fence: row.epoch });
      return true;
    });
  }
  transition(fence: ExecutionFence, expectedRevision: number, status: ExecutionRecord["status"], outcome: ExecutionTerminalOutcome | null,
    suspension?: ApprovalSuspension): Promise<ExecutionMutationResult> {
    return this.withExecution(fence.executionId,"work",async u => {
      const { row,now } = u, current = row.value;
      if (!owns(row,fence,now)) return { status: "stale_lease" };
      const expires = Date.parse(row.lease!.expiresAt);
      if (current.revision !== expectedRevision) return { status: "stale" };
      if (nextFencingToken(current.revision) === null) return { status: "revision_exhausted" };
      if (current.cancellationRequestedAt && status !== "cancelled") return { status: "cancellation_pending",execution: current };
      const claim = status === "running" && !row.claimed && ["queued","running"].includes(current.status);
      if (!claim && !row.claimed) return { status: "stale_lease" };
      if ((status === "running" || isSuccessfulExecutionAdvance(status)) && row.deadlineMs !== null && row.deadlineMs <= now) return { status: "deadline_elapsed" };
      if (!claim && !(LegalExecutionTransitions[current.status] as readonly string[]).includes(status)) return { status: "invalid_transition" };
      if (status === "waiting-human" && (!suspension || !await suspendedApproval(u,suspension))) return { status: "invalid_transition" };
      if (status === "succeeded" && row.hasInput && !await u.tx.collection("exec_content").findOne({ ...u.scope,kind: "result",epoch: row.epoch })) return { status: "result_unavailable" };
      if (status === "succeeded" && await u.tx.collection("exec_invocations").findOne({ ...u.scope,"value.status": { $in: ["pending","running","outcome-unknown"] } })) return { status: "invocation_unresolved" };
      const ts = new Date(now).toISOString();
      row.value = parse(ExecutionRecordDto,claim ? claimExecutionRecord(current,ts) : transitionExecutionRecord(current,status,ts,outcome));
      if (status === "failed" || status === "cancelled") await closeRunningAttempts(u);
      if (claim) {
        row.claimed = true;
        row.firstClaimMs ??= now;
        row.deadlineMs ??= now + current.effectiveLimits.maxDurationMs;
        row.lease!.expiresAt = new Date(Math.min(expires,row.deadlineMs)).toISOString();
      } else { row.claimed = false; row.lease = null; row.suspension = status === "waiting-human" ? structuredClone(suspension!) : null; }
      const state = claim && row.value.workerAttempts > 1 ? "recovered" : status;
      await u.activity(state);
      await u.trace({ kind: "execution",state,workerAttempt: row.value.workerAttempts,revision: row.value.revision,fence: row.epoch });
      if (this.clock.now().getTime() >= expires || (claim || isSuccessfulExecutionAdvance(status)) && this.clock.now().getTime() >= row.deadlineMs!) fail("conflict");
      return { status: "updated",execution: row.value };
    });
  }
  requestCancellation(executionId: string, expectedRevision: number): Promise<ExecutionMutationResult> {
    return this.withExecution(executionId,"cancel",async u => {
      const { row,now } = u, current = row.value;
      if (current.revision !== expectedRevision) return { status: "stale" };
      if (current.cancellationRequestedAt || current.completedAt) return { status: "unchanged",execution: current };
      if (!nextFencingToken(current.revision)) return { status: "revision_exhausted" };
      const ts = new Date(now).toISOString();
      const pending = current.status === "running" && row.lease && now < Date.parse(row.lease.expiresAt);
      row.value = parse(ExecutionRecordDto,pending ? { ...current,revision: next(current.revision),cancellationRequestedAt: ts,updatedAt: ts } :
        transitionExecutionRecord(current,"cancelled",ts,{ status: "cancelled" }));
      if (!pending) { await closeRunningAttempts(u); row.lease = null; row.claimed = false; row.suspension = null; }
      await u.activity(pending ? "cancellation-requested" : "cancelled");
      await appendAudit(u.tx,{ id: "execution-cancel-"+fingerprint(u.scope),organisationId: row.organisationId,workspaceId: row.workspaceId,
        actorId: this.actor.principalId,requestId: current.correlationId,timestamp: ts,resourceId: executionId,resourceType: "execution",action: "execution:cancel",
        outcome: "success",metadata: { correlationId: current.correlationId,executionStatus: row.value.status } });
      return { status: "updated",execution: row.value };
    });
  }
  resume(executionId: string, expectedRevision: number): Promise<ExecutionMutationResult> {
    return this.withExecution(executionId,"work",async u => {
      const r = u.row, e = r.value;
      if (e.revision !== expectedRevision) return { status: "stale" };
      if (!["waiting-human","waiting-tool"].includes(e.status) || r.lease || e.cancellationRequestedAt) return { status: "invalid_transition" };
      if (r.deadlineMs === null || r.deadlineMs <= u.now) return { status: "deadline_elapsed" };
      if (e.status === "waiting-human") {
        const approval = r.suspension && await suspendedApproval(u,r.suspension);
        if (!approval || approval.status !== "approved" || Date.parse(approval.expiresAt) <= u.now) return { status: "invalid_transition" };
      }
      r.value = parse(ExecutionRecordDto,transitionExecutionRecord(e,"queued",new Date(u.now).toISOString()));
      r.plannedResumes = next(r.plannedResumes);
      await u.activity("resume-queued");
      return { status: "updated",execution: r.value };
    });
  }
}
function validDuration(ms: number) { return Number.isSafeInteger(ms) && ms > 0 && ms <= maxExecutionLeaseMs; }

async function suspendedApproval(u: ExecutionUnit, ref: ApprovalSuspension) {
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
