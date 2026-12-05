import { CheckpointJsonDto, ExecutionCheckpointInputDto, ModelCallAllowanceDto } from "@agentcontext/contracts/execution";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { ModelCallIdDto, ModelResultDto, ModelAttemptMetadataDto } from "@agentcontext/contracts/model-gateway";
import { canReserveModelCall, executionBudgetSnapshot, GraphExecutionError, type ExecutionCheckpointInput, type ExecutionFence, type ModelCallAllowance,
  type ModelCallSettlement } from "@agentcontext/domain/execution";
import type { ModelResult } from "@agentcontext/domain";
import type { CheckpointMutation, ExecutionBudgetMutation, GraphPendingWrite } from "@agentcontext/ports/execution";
import { fail, PersistenceError } from "./errors";
import { pendingWrite } from "./execution-schema";
import type { MongoExecutionStore } from "./execution-store";
import { captureFence,issueSecret,originalExecution,next,type ExecutionUnit } from "./execution-unit";
import { decode, fingerprint, parse } from "./schema";

function checkedCheckpoint(doc: unknown) {
  const { value,contentHash } = decode("exec_checkpoints",doc);
  const { id,parentId,namespace,formatVersion,graph,state,pendingWrites,invocationResults } = value;
  if (fingerprint({ id,parentId,namespace,formatVersion,graph,state,pendingWrites,...(invocationResults && { invocationResults }) }) !== contentHash) fail("invalid_record");
  return value;
}
async function head(u: ExecutionUnit, namespace: string) {
  const [doc] = await u.tx.collection("exec_checkpoints").page({ ...u.scope,"value.namespace": namespace },{ "value.sequence": -1 },1);
  return doc ? checkedCheckpoint(doc) : null;
}
async function validateLinks(u: ExecutionUnit, checkpoint: ExecutionCheckpointInput): Promise<CheckpointMutation | null> {
  const scopes = { ...u.scope,"value.occurrence.namespace": checkpoint.namespace };
  if (await u.tx.collection("exec_invocations").findOne({ ...scopes,"value.status": { $in: ["pending","running","outcome-unknown"] } })) return "invocation_unresolved";
  const links = checkpoint.invocationResults ?? [];
  const successes = await u.tx.collection("exec_invocations").count({ ...scopes,"value.checkpointId": checkpoint.parentId,"value.status": "succeeded" },257);
  for (const { invocationId,attemptId } of links) {
    const record = await u.tx.collection("exec_invocations").findOne({ ...scopes,"value.checkpointId": checkpoint.parentId,
      "value.invocationId": invocationId,"value.status": "succeeded" });
    const result = await u.tx.collection("exec_evidence").findOne({ ...u.scope,invocationId,attemptId });
    if (!record || !result) return "invalid";
    const evidence = decode("exec_evidence",result);
    const last = (await u.tx.collection("exec_attempts").page({ ...u.scope,"value.invocationId": invocationId },{ "value.ordinal": -1 },1))[0];
    if (!last || evidence.ref !== "tool:"+attemptId || evidence.argumentHash !== decode("exec_invocations",record).value.argumentsHash) return "invalid";
    const attempt = decode("exec_attempts",last);
    if (attempt.value.attemptId !== attemptId || attempt.value.evidence?.effect !== "completed") return "invalid";
  }
  return successes === links.length ? null : "invocation_links_required";
}
export class MongoGraphState {
  readonly #fence: ExecutionFence;
  get fence() { return this.#fence; }
  constructor(readonly store: MongoExecutionStore, fence: ExecutionFence, private readonly checkpointCommitted?: () => Promise<void>) {
    this.#fence = captureFence(fence);
  }
  private work<T>(body: (u: ExecutionUnit) => Promise<T>, afterCommit?: (result: T) => Promise<void>) {
    return this.store.withExecution(this.fence.executionId,"work",body,this.fence,afterCommit);
  }
  checkpoint(id?: string) {
    return this.store.withDisclosure(this.fence.executionId,"work","checkpoint",id ?? null,async u => {
      if (id === undefined) return head(u,"");
      const doc = await u.tx.collection("exec_checkpoints").findOne({ ...u.scope,"value.namespace": "","value.id": id });
      return doc ? checkedCheckpoint(doc) : null;
    },this.fence);
  }
  async checkpoints() {
    const records = [];
    const highest = (await this.checkpoint())?.sequence ?? 0;
    for (let after = 0; after < highest;) {
      const page = await this.store.withDisclosure(this.fence.executionId,"work","checkpoint",[after,highest],async u =>
        (await u.tx.collection("exec_checkpoints").page({ ...u.scope,"value.namespace": "",
          "value.sequence": { $gt: after,$lte: highest } },{ "value.sequence": 1 },32)).map(checkedCheckpoint),this.fence);
      if (!page.length || page.some((r,i) => r.sequence !== after+i+1)) fail("invalid_record");
      records.push(...page);
      after = page.at(-1)!.sequence;
    }
    return records;
  }
  persistCheckpoint(input: ExecutionCheckpointInput): Promise<CheckpointMutation> {
    const parsed = ExecutionCheckpointInputDto.safeParse(structuredClone(input));
    if (!parsed.success) return Promise.resolve("invalid");
    const data = parsed.data;
    return this.work<CheckpointMutation>(async u => {
      if (data.namespace !== "" || fingerprint(data.graph) !== fingerprint(u.row.value.compositionSnapshot.graph)) return "incompatible";
      const native = NativeGraphEnvelopeDto.safeParse(data.state);
      if (!native.success || native.data.checkpoint.id !== data.id) return "incompatible";
      const channels = native.data.checkpoint.channel_values, start = channels.__start__;
      const state = RuntimeGraphStateDto.safeParse(channels.data ?? (start && typeof start === "object" && "data" in start ? start.data : undefined));
      if (!state.success || state.data.executionId !== u.scope.executionId || fingerprint(state.data.graph) !== fingerprint(data.graph)) return "incompatible";
      const links = state.data.edge?.parentId === data.parentId ? state.data.edge.links : [];
      if (fingerprint(links) !== fingerprint(data.invocationResults ?? [])) return "invalid";
      const identity = { ...u.scope,"value.namespace": data.namespace,"value.id": data.id };
      const existing = await u.tx.collection("exec_checkpoints").findOne(identity);
      const contentHash = fingerprint(data);
      if (existing) {
        checkedCheckpoint(existing);
        return decode("exec_checkpoints",existing).contentHash === contentHash ? "unchanged" : "conflict";
      }
      const latest = await head(u,data.namespace);
      if ((latest?.id ?? null) !== data.parentId) return "conflict";
      const rejected = await validateLinks(u,data);
      if (rejected) return rejected;
      if (latest?.sequence === Number.MAX_SAFE_INTEGER) return "sequence_exhausted";
      const sequence = next(latest?.sequence ?? 0);
      const { leaseId,workerId,fencingToken } = this.fence;
      const value = { ...data,...u.scope,threadId: u.scope.executionId,leaseId,workerId,fencingToken,sequence,createdAt: new Date(u.now).toISOString() };
      await u.tx.collection("exec_checkpoints").insertOne(decode("exec_checkpoints",{ ...u.scope,schemaVersion: 1,contentHash,value }));
      await u.activity("checkpoint",sequence);
      await u.trace({ kind: "checkpoint",checkpointId: data.id,parentId: data.parentId,namespace: data.namespace,ordinal: sequence,format: 1,fence: fencingToken });
      return "persisted";
    },async status => { if (status === "persisted") await this.checkpointCommitted?.(); });
  }
  pending(checkpointId: string) {
    return this.store.withDisclosure(this.fence.executionId,"work","pending",checkpointId,async u =>
      (await u.tx.collection("exec_pending").page({ ...u.scope,namespace: "",checkpointId },
        { "write.taskId": 1,"write.index": 1 },257)).map(row => decode("exec_pending",row).write),this.fence);
  }
  putPending(checkpointId: string, input: readonly GraphPendingWrite[]) {
    const writes = parse(pendingWrite.array().max(256),structuredClone(input));
    parse(CheckpointJsonDto,writes);
    return this.work(async u => {
      const filter = { ...u.scope,namespace: "",checkpointId };
      if (!await u.tx.collection("exec_checkpoints").findOne({ ...u.scope,"value.namespace": "","value.id": checkpointId })) fail("not_found");
      const prior = (await u.tx.collection("exec_pending").page(filter,{ "write.taskId": 1,"write.index": 1 },257)).map(r => decode("exec_pending",r).write);
      const latest = await head(u,"");
      for (const write of writes) {
        const index = prior.findIndex(p => p.taskId === write.taskId && p.index === write.index);
        if (index >= 0 && fingerprint(prior[index]) === fingerprint(write)) continue;
        if (latest?.id !== checkpointId || index >= 0 && write.index >= 0) fail("conflict");
        const row = decode("exec_pending",{ ...filter,schemaVersion: 1,write });
        if (index >= 0) {
          prior[index] = write;
          await u.tx.collection("exec_pending").replaceOne({ ...filter,"write.taskId": write.taskId,"write.index": write.index },row);
        } else {
          prior.push(write);
          await u.tx.collection("exec_pending").insertOne(row);
        }
      }
      if (prior.length > 256) fail("invalid_input");
      parse(CheckpointJsonDto,prior);
    });
  }
  reserve(callId: string, amount: ModelCallAllowance): Promise<ExecutionBudgetMutation> {
    parse(ModelCallIdDto,callId);
    const allowance = parse(ModelCallAllowanceDto,amount);
    return this.work(async u => {
      const existing = await u.tx.collection("exec_models").findOne({ ...u.scope,callId });
      if (existing) return fingerprint(decode("exec_models",existing).allowance) === fingerprint(allowance) ? "unchanged" : "conflict";
      if (u.row.value.budget.revision === Number.MAX_SAFE_INTEGER) return "revision_exhausted";
      if (u.row.modelCalls >= Math.min(256,u.row.value.effectiveLimits.maxSteps) || !canReserveModelCall(u.row.value.budget,allowance)) return "insufficient";
      const ordinal = ++u.row.modelCalls;
      await u.tx.collection("exec_models").insertOne(decode("exec_models",{ ...u.scope,schemaVersion: 1,callId,epoch: this.fence.fencingToken,originalFence: this.fence,ordinal,
        allowance,issuedAt: null,requestHash: null,settlement: null }));
      await updateBudget(u);
      await u.activity("model-reserved",ordinal);
      await u.trace({ kind: "model-reservation",modelCallId: callId,revision: u.row.value.budget.revision,
        tokens: allowance.maxTotalTokens ?? null,costUsdMicros: allowance.maxCostUsdMicros ?? null });
      return "reserved";
    });
  }
  markModelIssue(callId: string, requestHash: string) {
    const proof = issueSecret();
    return this.work(async u => {
      const filter = { ...u.scope,callId,epoch: this.fence.fencingToken,"originalFence.leaseId": this.fence.leaseId,"originalFence.workerId": this.fence.workerId,issuedAt: null,settlement: null };
      const doc = await u.tx.collection("exec_models").updateAndRead(filter,{ $set: { issuedAt: new Date(u.now).toISOString(),requestHash,issueDigest: fingerprint(proof) } });
      if (!doc) fail("conflict");
      decode("exec_models",doc);
      return proof;
    });
  }
  modelOutcome(callId: string, requestHash: string) {
    return this.store.withDisclosure(this.fence.executionId,"work","model",[callId,requestHash],async u => {
      const filter = { ...u.scope,callId };
      const doc = await u.tx.collection("exec_model_results").findOne(filter);
      if (!doc) {
        if (await u.tx.collection("exec_models").findOne(filter)) fail("unknown_outcome");
        return null;
      }
      const result = decode("exec_model_results",doc);
      if (result.requestHash !== requestHash) fail("conflict");
      return result.value;
    },this.fence).catch((error: unknown) => {
      if (error instanceof PersistenceError && error.code === "unknown_outcome") throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
      throw error;
    });
  }
  completeModel(callId: string, requestHash: string, result: ModelResult) {
    const value = parse(ModelResultDto,parse(CheckpointJsonDto,structuredClone(result)));
    return this.work(async u => {
      const filter = { ...u.scope,callId };
      const doc = await u.tx.collection("exec_models").findOne(filter);
      if (!doc) fail("not_found");
      const call = decode("exec_models",doc);
      if (!matchesModel(u,callId,value) || call.requestHash !== requestHash || !call.issuedAt || call.epoch !== this.fence.fencingToken) fail("conflict");
      const stored = decode("exec_model_results",{ ...filter,schemaVersion: 1,requestHash,value });
      const existing = await u.tx.collection("exec_model_results").findOne(filter);
      if (existing) {
        if (fingerprint(decode("exec_model_results",existing)) !== fingerprint(stored)) fail("conflict");
        return;
      }
      if (call.settlement || await settle(u,callId,value) !== "reconciled") fail("conflict");
      await u.tx.collection("exec_model_results").insertOne(stored);
      for (const attempt of value.attempts) await u.trace({ kind: "model-attempt",modelCallId: callId,result: attempt });
      if (value.outcome.kind === "failure" && (value.outcome.code === "output_withheld" || value.outcome.code === "tool_payload_blocked")) {
        await u.trace({ kind: "guardrail",modelCallId: callId,ruleVersion: 1,reason: value.outcome.code,replay: false });
      }
    });
  }
  reconcile(callId: string, result: ModelResult, requestHash?: string, issueProof?: string) {
    const value = parse(ModelResultDto,structuredClone(result));
    if (!issueProof || !requestHash || !value.attempts.length) return Promise.resolve("unavailable" as const);
    return this.store.runtime.transaction("execution-historical-accounting",async tx => {
      const u = await originalExecution(tx,this.store,this.fence);
      const doc = await tx.collection("exec_models").findOne({ ...u.scope,callId,epoch: this.fence.fencingToken });
      if (!doc || !matchesModel(u,callId,value)) return "unavailable" as const;
      const call = decode("exec_models",doc);
      if (!call.issuedAt || call.requestHash !== requestHash || call.issueDigest !== fingerprint(issueProof) ||
          fingerprint(call.originalFence) !== fingerprint(this.fence)) return "conflict" as const;
      const { eventHead,traceHead } = u.row,revision = u.row.value.budget.revision;
      const status = await settle(u,callId,value);
      if (status === "reconciled") {
        const update = await tx.collection("exec_records").updateOne({ ...u.scope,eventHead,traceHead,"value.budget.revision": revision },
          { $set: { "value.budget": u.row.value.budget,eventHead: u.row.eventHead,traceHead: u.row.traceHead } });
        if (update.matchedCount !== 1) fail("conflict");
      }
      return status;
    });
  }
}
function matchesModel(u: ExecutionUnit,callId: string,result: ModelResult) {
  const m = result.metadata, e = u.row.value, snapshot = e.compositionSnapshot;
  return m?.modelCallId === callId && m.executionId === e.id && m.organisationId === e.organisationId && m.workspaceId === e.workspaceId &&
    m.agentProfileId === e.agentProfileId && m.agentProfileVersionId === snapshot.agentProfileVersionId && m.agentProfileVersion === snapshot.agentProfileVersion &&
    m.providerId === snapshot.modelConfiguration.providerId && m.modelId === snapshot.modelConfiguration.modelId &&
    m.providerConfigurationVersion === snapshot.modelConfiguration.providerConfigurationVersion;
}
function spend(result: ModelResult): ModelCallSettlement {
  return { failure: result.outcome.kind === "failure" ? result.outcome.code : null,attempts: result.attempts.map(({ attempt,usage }) =>
    ({ attempt,tokens: usage?.totalTokens ?? null,costUsdMicros: usage?.costUsdMicros ?? null })) };
}
async function updateBudget(u: ExecutionUnit) {
  const calls = (await u.tx.collection("exec_models").page(u.scope,{ ordinal: 1 },257)).map(doc => {
    const { callId,allowance,settlement } = decode("exec_models",doc);
    return { modelCallId: callId,allowance,settlement };
  });
  if (calls.length !== u.row.modelCalls || calls.length > 256) fail("invalid_record");
  u.row.value.budget = executionBudgetSnapshot(u.row.value.effectiveLimits,calls,next(u.row.value.budget.revision));
}
async function settle(u: ExecutionUnit, callId: string, result: ModelResult): Promise<ExecutionBudgetMutation> {
  const settlement = spend(result);
  // A JSON round trip omits absent optional fields before BSON can encode them as null.
  const evidence = { attempts: parse(ModelAttemptMetadataDto.array(),JSON.parse(JSON.stringify(result.attempts))),usageComplete: result.usageComplete };
  const filter = { ...u.scope,callId };
  const doc = await u.tx.collection("exec_models").findOne(filter);
  if (!doc) return "unavailable";
  const current = decode("exec_models",doc);
  if (current.settlement) return fingerprint(current.settlement) === fingerprint(settlement) && fingerprint(current.accounting ?? null) === fingerprint(evidence) ? "unchanged" : "conflict";
  if (u.row.value.budget.revision === Number.MAX_SAFE_INTEGER) return "revision_exhausted";
  const row = decode("exec_models",{ ...current,settlement,accounting: evidence });
  if (!(await u.tx.collection("exec_models").replaceOne({ ...filter,settlement: null },row)).matchedCount) fail("conflict");
  await updateBudget(u);
  await u.activity("model-settled",current.ordinal);
  await u.trace({ kind: "model-settlement",modelCallId: callId,revision: u.row.value.budget.revision,failure: settlement.failure,attempts: settlement.attempts.length });
  return "reconciled";
}
