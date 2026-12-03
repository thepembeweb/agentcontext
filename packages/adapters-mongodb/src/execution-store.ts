import type { Clock, IdGenerator } from "@agentcontext/ports";
import { ExecutionRecordDto, ExecutionTerminalOutcomeDto } from "@agentcontext/contracts/execution";
import { claimExecutionRecord, executionBudgetSnapshot, executionReplayLimit, traceLimits, isSuccessfulExecutionAdvance,
  LegalExecutionTransitions, maxExecutionLeaseMs, nextFencingToken, transitionExecutionRecord,
  type ExecutionFence, type ExecutionRecord, type ExecutionTerminalOutcome } from "@agentcontext/domain/execution";
import type { ExecutionMutationResult } from "@agentcontext/ports/execution";
import type { ModelJson, WorkspaceRole } from "@agentcontext/domain";
import type { ApprovalSuspension } from "@agentcontext/domain";
import { NativeApprovalInterruptDto, ApprovalSuspensionDto } from "@agentcontext/contracts";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { canonicalJson, effectiveApprovalStatus, sha256 } from "@agentcontext/domain";
import type { MongoInfrastructure } from "./connection";
import { fail, PersistenceError } from "./errors";
import { scanExecutionHistory, verifiedThrough } from "./execution-history";
import { insertIntent, currentIntent } from "./outbox";
import { closeRunningAttempts, invocation } from "./execution-tools";
import { actorOf, appendAudit } from "./records";
import { decode, fingerprint, id, parse, type Attribution } from "./schema";
import type { TransactionContext } from "./transaction";

import { captureFence,executionScope,next,unit,policyEpoch,type ExecutionRow,type ExecutionUnit } from "./execution-unit";
export type ExecutionOperation = "admit" | "observe" | "result" | "trace" | "cancel" | "work" | "tool" | "review" | "policy";
export interface ExecutionAuthority {
  /** Resolve current persisted dependencies and contend on their fences in the supplied transaction. */
  check(tx: TransactionContext, actor: Attribution, record: ExecutionRecord, operation: ExecutionOperation):
    Promise<{ revision: number; validUntil: number; role: WorkspaceRole | null; dependencyPin?: string }>;
}
export function owns(row: ExecutionRow, fence: ExecutionFence, now: number) {
  const lease = row.lease;
  return lease !== null && row.executionId === fence.executionId && row.simulationGeneration === fence.simulationGeneration &&
    lease.leaseId === fence.leaseId && lease.workerId === fence.workerId && lease.fencingToken === fence.fencingToken && Date.parse(lease.expiresAt) > now;
}
type Work<T> = (u: ExecutionUnit) => Promise<T>;
async function sequenced<T>(lane: Map<string,Promise<void>>,key: string,work: () => Promise<T>) {
  const result = (lane.get(key) ?? Promise.resolve()).then(work);
  const settled = result.then(() => {},() => {});
  lane.set(key,settled);
  try { return await result; }
  finally { if (lane.get(key) === settled) lane.delete(key); }
}
export class MongoExecutionStore {
  readonly #actor: Attribution;
  get actor() { return this.#actor; }
  // Native graph callbacks can overlap on one host. Sequence this host's transactions for the same
  // execution to avoid self-contention. Independent hosts still compete on the database fences.
  private readonly pending = new Map<string,Promise<void>>();
  private readonly transactions = new Map<string,Promise<void>>();
  constructor(readonly runtime: MongoInfrastructure, actor: Attribution, readonly generation: number,
    readonly authority: ExecutionAuthority, readonly clock: Clock, readonly ids: IdGenerator, private readonly workSignal?: AbortSignal) {
    this.#actor = Object.freeze(actorOf(actor));
    if (!Number.isSafeInteger(generation) || generation < 1) fail("invalid_input");
  }
  private tenant() {
    const { organisationId,workspaceId } = this.actor;
    return { organisationId,workspaceId,simulationGeneration: this.generation };
  }
  private async authorized(tx: TransactionContext, row: ExecutionRow, purpose: ExecutionOperation) {
    if (row.principalId !== this.actor.principalId && purpose !== "review" && purpose !== "policy" ||
        (purpose === "work" || purpose === "tool") && row.sessionId !== this.actor.sessionId) fail("not_found");
    let requesterUntil = Infinity;
    if (purpose === "review") {
      const original = { ...this.actor,principalId: row.principalId,sessionId: row.sessionId };
      const requester = await this.authority.check(tx,original,row.value,"tool");
      requesterUntil = requester.validUntil;
      const now = this.clock.now().getTime();
      if (requester.validUntil <= now || (requester.dependencyPin ?? null) !== (row.dependencyPin ?? null) ||
          !await verifiedThrough(tx,row,requester.revision,now)) fail("not_found");
    }
    const proof = await this.authority.check(tx,this.actor,row.value,purpose);
    if ((purpose === "work" || purpose === "tool" || purpose === "review") && (proof.dependencyPin ?? null) !== (row.dependencyPin ?? null)) fail("not_found");
    return { ...proof,validUntil: Math.min(proof.validUntil,requesterUntil) };
  }
  private async row(tx: TransactionContext, executionId: string) {
    const found = await tx.collection("exec_records").findOne({ ...this.tenant(),executionId: parse(id,executionId) });
    if (!found) fail("not_found");
    return decode("exec_records",found);
  }
  withExecution<T>(executionId: string, purpose: ExecutionOperation, body: Work<T>, fence?: ExecutionFence, afterCommit?: (result: T) => Promise<void>) {
    return this.executeUnit(executionId,purpose,body,fence,afterCommit);
  }
  private executeUnit<T>(executionId: string, purpose: ExecutionOperation, body: Work<T>, fence?: ExecutionFence,
    afterCommit?: (result: T) => Promise<void>,leaseOperation?: "renew"|"release") {
    fence = fence && captureFence(fence);
    // Heartbeats share the next database turn without waiting on a committed checkpoint callback.
    const transaction = () => sequenced(this.transactions,executionId,() => this.runtime.transaction("execution-"+purpose,async tx => {
      const workerMutation = leaseOperation !== "release" && (purpose === "work" || purpose === "tool");
      if (workerMutation && this.workSignal?.aborted) fail("conflict");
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
      if (workerMutation && this.workSignal?.aborted) fail("conflict");
      if (end < now || end >= proof.validUntil) fail("not_found");
      const requiresOriginalLease = fence !== undefined || (leaseOperation === "renew" && result !== null);
      if (requiresOriginalLease && (end >= Date.parse(originalLease!.expiresAt) || end >= deadline!)) fail("conflict");
      return result;
    }));
    if (leaseOperation) return transaction();
    return sequenced(this.pending,executionId,async () => {
      const result = await transaction();
      await afterCommit?.(result);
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
        deadlineMs: null,firstClaimMs: null,authorityRevision: proof.revision,authorityUntil: proof.validUntil,dependencyPin: proof.dependencyPin ?? null,authorityRole: proof.role,
        logicalTools: 0,attempts: 0,retries: 0,modelCalls: 0,hasInput: input !== undefined,suspension: null,plannedResumes: 0 };
      const u = unit(tx,row,this.clock.now().getTime());
      await insertIntent(u,"admission");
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
  /** Session-scoped discovery for a controlled worker. Reading a hint never claims a lease. */
  async recoveryPage(after: string | null = null) {
    const page = await this.listByWorkspace(after);
    const items = [];
    for (const e of page.items) {
      const item = await this.withExecution(e.id,"observe",async u => {
        const { row,now,tx,scope } = u;
        if (row.sessionId !== this.actor.sessionId) return null;
        const status = row.value.status;
        const state = row.value.completedAt ? "terminal" : row.value.cancellationRequestedAt ? "cancellation-pending" :
          row.deadlineMs !== null && now >= row.deadlineMs ? "deadline-elapsed" : status === "waiting-human" || status === "waiting-tool" ? status :
          row.lease && now < Date.parse(row.lease.expiresAt) ? "owned" : row.epoch ? "recoverable" : "admitted";
        const unresolvedModel = !!await tx.collection("exec_models").findOne({ ...scope,settlement: null });
        const unresolvedTool = !!await tx.collection("exec_invocations").findOne({ ...scope,"value.status": { $in: ["running","outcome-unknown"] } });
        const checkpointed = !!await tx.collection("exec_checkpoints").findOne(scope);
        return { executionId: e.id,revision: row.value.revision,state,checkpointed,unresolvedModel,unresolvedTool };
      });
      if (item) items.push(item);
    }
    return { items,next: page.next };
  }
  traces(executionId: string,after: number) {
    if (!Number.isSafeInteger(after) || after < 0) fail("invalid_input");
    return this.withExecution(executionId,"trace",async u => {
      const head = u.row.traceHead, floor = Math.max(0,head-traceLimits.events);
      const reset = after < floor || after > head, start = reset ? floor : after;
      const events = (await u.tx.collection("exec_traces").page({ ...u.scope,"value.sequence": { $gt: start } },{ "value.sequence": 1 },traceLimits.page))
        .map(d => decode("exec_traces",d).value);
      if (events.length !== Math.min(traceLimits.page,head-start) || events.some((e,i) => e.sequence !== start+i+1)) fail("invalid_record");
      return { events,floor,head,reset,more: start+events.length < head };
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
      let pinChanged = false;
      let revoked: boolean;
      let rejected: "APPROVAL_DENIED" | "APPROVAL_EXPIRED" | "APPROVAL_INVALIDATED" | undefined;
      try {
        // Current authority may still hold after a connector revision changes. Continuity then needs independent evidence.
        const proof = await this.authority.check(tx,this.actor,row.value,"work");
        revoked = now >= proof.validUntil;
        pinChanged = (proof.dependencyPin ?? null) !== (row.dependencyPin ?? null);
      }
      catch (error) { if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error; revoked = true; }
      const expired = row.deadlineMs !== null && now >= row.deadlineMs;
      if (!revoked && !expired && !e.cancellationRequestedAt) {
        const progress = await scanExecutionHistory(tx,row);
        if (progress.outcome === "complete") {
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
  workerView(fence: ExecutionFence) {
    fence = captureFence(fence);
    return this.withExecution(fence.executionId,"work",async u => {
      const { row,tx,scope } = u;
      const base = { deadlineMs: row.deadlineMs!,expiresAt: Date.parse(row.lease!.expiresAt),authorityUntil: row.authorityUntil,
        budget: row.value.budget,plannedResumes: row.plannedResumes };
      const input = row.hasInput && await tx.collection("exec_content").findOne({ ...scope,kind: "input",epoch: 0 });
      if (row.hasInput && !input) fail("invalid_record");
      let suspension: ApprovalSuspension | null = null;
      let attempt: Awaited<ReturnType<typeof invocation>> = null;
      if (row.value.compositionSnapshot.tools.length) {
        const [checkpoint] = await tx.collection("exec_checkpoints").page({ ...scope,"value.namespace": "" },{ "value.sequence": -1 },1);
        if (checkpoint) {
          const id = decode("exec_checkpoints",checkpoint).value.id;
          const pending = await tx.collection("exec_pending").findOne({ ...scope,checkpointId: id,"write.channel": "__interrupt__" });
          if (pending) {
            const native = parse(NativeApprovalInterruptDto,decode("exec_pending",pending).write.value);
            if (!await suspendedApproval(u,native.value)) fail("invalid_record");
            suspension = native.value;
          }
        }
        const claimed = await tx.collection("exec_invocations").findOne({ ...scope,"value.status": "running" });
        if (claimed) attempt = await invocation(u,decode("exec_invocations",claimed).value.invocationId);
      }
      return { ...base,input: input ? decode("exec_content",input).value : null,suspension,attempt };
    },fence);
  }
  content(executionId: string, kind: "input" | "result") {
    return this.withExecution(executionId,kind === "result" ? "result" : "observe",async ({ row,tx,scope }) => {
      if (kind === "result" && row.value.status !== "succeeded") return null;
      const doc = await tx.collection("exec_content").findOne({ ...scope,kind,epoch: kind === "input" ? 0 : row.epoch });
      return doc ? decode("exec_content",doc).value : null;
    });
  }
  stageResult(fence: ExecutionFence, value: ModelJson) {
    fence = captureFence(fence);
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
  acquireLease(executionId: string, workerId: string, durationMs: number, logicalId?: string, recoveryBudget?: number) {
    if (recoveryBudget !== undefined && (!Number.isSafeInteger(recoveryBudget) || recoveryBudget < 1 || recoveryBudget > 256)) fail("invalid_input");
    const leaseId = this.ids.next("execution-lease");
    return this.withExecution(executionId,"work",async ({ tx,scope,row,now,trace }) => {
      if (logicalId !== undefined && (await currentIntent(tx,scope))?.logicalId !== logicalId) return { status: "obsolete" } as const;
      if (!validDuration(durationMs) || !["queued","running"].includes(row.value.status) || row.value.cancellationRequestedAt ||
          row.deadlineMs !== null && now >= row.deadlineMs) return { status: "unavailable" } as const;
      if (row.lease && now < Date.parse(row.lease.expiresAt)) return { status: "busy" } as const;
      if (recoveryBudget !== undefined && row.value.workerAttempts-row.plannedResumes >= recoveryBudget) return { status: "recovery_exhausted" } as const;
      const epoch = nextFencingToken(row.epoch);
      if (epoch === null) return { status: "fence_exhausted" } as const;
      const ts = new Date(now).toISOString();
      const lease = { workerId,leaseId,fencingToken: epoch,executionId,simulationGeneration: this.generation,acquiredAt: ts,renewedAt: ts,
        expiresAt: new Date(Math.min(now+durationMs,row.deadlineMs ?? Infinity)).toISOString() };
      row.lease = lease;
      row.epoch = epoch;
      row.claimed = false;
      await trace({ kind: "lease",state: "acquired",workerId,leaseId,fence: epoch });
      if (this.clock.now().getTime() >= Date.parse(lease.expiresAt)) fail("conflict");
      return { status: "acquired",lease } as const;
    });
  }
  renewLease(fence: ExecutionFence, durationMs: number) {
    fence = captureFence(fence);
    return this.executeUnit(fence.executionId,"work",async ({ row,now }) => {
      if (!validDuration(durationMs) || !owns(row,fence,now) || !row.claimed || row.value.cancellationRequestedAt ||
          row.deadlineMs === null || now >= row.deadlineMs) return null;
      const fenceExpiry = row.lease!.expiresAt;
      row.lease = { ...row.lease!,renewedAt: new Date(now).toISOString(),expiresAt: new Date(Math.min(now+durationMs,row.deadlineMs)).toISOString() };
      if (this.clock.now().getTime() >= Math.min(Date.parse(fenceExpiry),row.deadlineMs)) fail("conflict");
      return row.lease;
    },undefined,undefined,"renew");
  }
  releaseLease(fence: ExecutionFence) {
    fence = captureFence(fence);
    return this.executeUnit(fence.executionId,"work",async ({ row,now,trace }) => {
      if (!owns(row,fence,now)) return false;
      row.claimed = false;
      row.lease = null;
      await trace({ kind: "lease",state: "released",workerId: fence.workerId,leaseId: fence.leaseId,fence: row.epoch });
      return true;
    },undefined,undefined,"release");
  }
  transition(fence: ExecutionFence, expectedRevision: number, status: ExecutionRecord["status"], outcome: ExecutionTerminalOutcome | null,
    suspension?: ApprovalSuspension): Promise<ExecutionMutationResult> {
    fence = captureFence(fence);
    outcome = outcome && parse(ExecutionTerminalOutcomeDto,outcome);
    suspension = suspension && parse(ApprovalSuspensionDto,suspension);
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
  /** Operator CAS. Repeating an operation can never reopen a later publication epoch. */
  async reconcileDelivery(executionId: string, expectedEpoch: number, operationId: string) {
    parse(id,operationId);
    if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) fail("invalid_input");
    const eligibility = await this.recoverEligibility(executionId);
    if (eligibility !== "complete") return eligibility;
    return this.withExecution(executionId,"work",async u => {
      const { row,scope,tx,now } = u;
      if (row.value.completedAt || row.value.cancellationRequestedAt || !["queued","running"].includes(row.value.status) ||
          row.lease && Date.parse(row.lease.expiresAt) > now || row.deadlineMs !== null && row.deadlineMs <= now) return "ineligible";
      if (await tx.collection("exec_models").findOne({ ...scope,settlement: null }) ||
          await tx.collection("exec_invocations").findOne({ ...scope,"value.status": { $in: ["running","outcome-unknown"] } })) return "unresolved";
      const intent = await currentIntent(tx,scope);
      if (!intent) {
        if (expectedEpoch !== 0) return "stale";
        await insertIntent(u,"recovery");
        return "pending";
      }
      if (intent.repairOperation === operationId || intent.status === "pending") return intent.status;
      if (intent.epoch !== expectedEpoch || intent.status === "claimed" && intent.dueMs > now) return "stale";
      const repair = decode("exec_outbox",{ ...intent,status: "pending",owner: null,epoch: intent.epoch+1,dueMs: now,
        budgetStart: intent.attempts,error: null,repairOperation: operationId });
      if (!(await tx.collection("exec_outbox").replaceOne({ logicalId: intent.logicalId,epoch: expectedEpoch },repair)).matchedCount) fail("conflict");
      return "pending";
    });
  }
  resume(executionId: string, expectedRevision: number): Promise<ExecutionMutationResult> {
    return this.withExecution(executionId,"work",async u => {
      const r = u.row, e = r.value;
      if (e.revision !== expectedRevision) return { status: "stale" };
      if (!["waiting-human","waiting-tool"].includes(e.status) || r.lease || e.cancellationRequestedAt) return { status: "invalid_transition" };
      if (r.deadlineMs === null || r.deadlineMs <= u.now) return { status: "deadline_elapsed" };
      if (e.status === "waiting-tool" && await u.tx.collection("exec_invocations").findOne({ ...u.scope,
        "value.status": { $in: ["pending","running","outcome-unknown"] } })) return { status: "invocation_unresolved" };
      if (e.status === "waiting-human") {
        const approval = r.suspension && await suspendedApproval(u,r.suspension);
        if (!approval || approval.status !== "approved" || approval.epoch !== await policyEpoch(u.tx,u.scope) ||
            Date.parse(approval.expiresAt) <= this.clock.now().getTime()) return { status: "invalid_transition" };
      }
      r.value = parse(ExecutionRecordDto,transitionExecutionRecord(e,"queued",new Date(u.now).toISOString()));
      r.plannedResumes = next(r.plannedResumes);
      await insertIntent(u,"resume");
      await u.activity("resume-queued");
      await u.trace({ kind: "execution",state: "queued",revision: r.value.revision,workerAttempt: e.workerAttempts });
      if (this.clock.now().getTime() >= r.deadlineMs) fail("conflict");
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
