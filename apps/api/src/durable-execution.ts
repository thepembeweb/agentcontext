import { LangGraphExecutionHandler } from "@agentcontext/agent-framework";
import { IamState, MongoExecutionStore, MongoGraphState, PersistenceError, fingerprint, verifyFoundation,
  type MongoInfrastructure, type Attribution, type ExecutionAuthority, type TransactionContext } from "@agentcontext/adapters-mongodb";
import { ArchetypeDefinitionDto, CompositionSnapshotDto, SkillDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { CreateExecutionInputDto } from "@agentcontext/contracts/execution";
import { effectiveExecutionLimits, executionBudgetSnapshot, GraphExecutionError, type ExecutionFence, type ExecutionRecord } from "@agentcontext/domain/execution";
import type { Permission, RequestedExecutionLimits, VersionedReference } from "@agentcontext/domain";
import type { Clock, IdGenerator, ModelGateway, CompositionDefinitions } from "@agentcontext/ports";
import type { ExecutionGraphAccess, ExecutionToolLedger, ToolGateway } from "@agentcontext/ports/execution";
import { fenceCurrentPermission } from "./current-iam";
import { captureActor } from "./permission-pin";

const unavailable = (): never => { throw new PersistenceError("not_found"); };
type Dependencies = { clock: Clock; ids: IdGenerator; ceilings: RequestedExecutionLimits; model: ModelGateway;
  providerId: string; modelId: string; modelCallCeiling?: { maxTotalTokens: number; maxCostUsdMicros: number };
  barrier?: (point: string) => Promise<void> };
async function definition(tx: TransactionContext, actor: Attribution, kind: "archetype" | "skill", ref: VersionedReference) {
  const row = await new IamState(tx,actor.organisationId).one("exec_definitions",{ workspaceId: actor.workspaceId,kind,
    "value.id": ref.id,"value.version": ref.version });
  return row?.value ?? unavailable();
}
async function composition(tx: TransactionContext, actor: Attribution, agentProfileId: string, versionId?: string) {
  const state = new IamState(tx,actor.organisationId), workspaceId = actor.workspaceId;
  const profile = await state.one("profile_bindings",{ workspaceId,id: agentProfileId });
  if (!profile || profile.value.status !== "active") return unavailable();
  const row = await state.one("profile_versions",{ workspaceId,"value.agentProfileId": agentProfileId,"value.id": versionId ?? profile.value.currentVersionId });
  if (!row) return unavailable();
  const { id,version,createdBy: _creator,createdAt: _created,sourceTemplate: _template,...fields } = row.value;
  const archetype = ArchetypeDefinitionDto.parse(await definition(tx,actor,"archetype",fields.archetype));
  if (archetype.status !== "active") return unavailable();
  return { profile,snapshot: CompositionSnapshotDto.parse({ ...fields,schemaVersion: 1,organisationId: actor.organisationId,workspaceId,
    agentProfileVersionId: id,agentProfileVersion: version,graph: archetype.graph }) };
}
function executionAuthority(deps: Dependencies): ExecutionAuthority {
  return { async check(tx,actor,record,operation) {
    const { workspaceId } = actor, scope = { resource: { type: "agent" as const,id: record.agentProfileId,workspaceId } };
    const evaluate = (action: Permission) => fenceCurrentPermission(tx,actor,action,async () => ({ scope,value: null }),deps.clock);
    const { pin } = await evaluate("agent:execute");
    let validUntil = Math.min(pin.validUntil,(await evaluate("agent:read")).pin.validUntil);
    const { snapshot,profile } = await composition(tx,actor,record.agentProfileId,record.compositionSnapshot.agentProfileVersionId);
    if (operation === "admit" && profile.value.currentVersionId !== snapshot.agentProfileVersionId ||
        fingerprint(snapshot) !== fingerprint(record.compositionSnapshot) || snapshot.modelConfiguration.providerId !== deps.providerId ||
        snapshot.modelConfiguration.modelId !== deps.modelId || snapshot.tools.length || snapshot.connectorBindings.length ||
        snapshot.knowledgeScopes.length || snapshot.policyReferences.length || operation === "review" || operation === "tool" || operation === "policy" ||
        !["graph-knowledge","graph-investigator"].includes(snapshot.graph.id) || snapshot.graph.version !== 1) return unavailable();
    if (operation === "admit" && fingerprint(record.effectiveLimits) !== fingerprint(effectiveExecutionLimits(snapshot.executionLimits,deps.ceilings))) return unavailable();
    for (const ref of snapshot.skills) {
      const skill = SkillDefinitionDto.parse(await definition(tx,actor,"skill",ref));
      if (skill.status !== "active" || skill.scope.organisationId !== actor.organisationId ||
          skill.scope.type !== "organisation" && skill.scope.workspaceId !== workspaceId ||
          skill.scope.type === "user" && skill.scope.ownerId !== actor.principalId) return unavailable();
      const checked = await fenceCurrentPermission(tx,actor,"skill:read",async () => ({
        scope: { resource: { type: "skill",workspaceId,id: ref.id } },value: null }),deps.clock);
      validUntil = Math.min(validUntil,checked.pin.validUntil);
    }
    return { revision: pin.revision,role: pin.role,validUntil };
  } };
}

// A controlled session-bound host. Only explicitly installed immutable fixtures can enter this graph.
export async function openDurableExecution(runtime: MongoInfrastructure, attribution: Attribution, generation: number, dependencies: Dependencies) {
  await verifyFoundation(runtime.db);
  const actor = captureActor(attribution), deps = { ...dependencies,ceilings: structuredClone(dependencies.ceilings) };
  const store = new MongoExecutionStore(runtime,actor,generation,executionAuthority(deps),deps.clock,deps.ids);
  async function admit(raw: unknown) {
    const input = CreateExecutionInputDto.parse(raw);
    if (input.investigation || input.jiraTask || input.knowledgeQuestion || input.expectedPersonalSkill ||
        input.expectedGeneration !== undefined && input.expectedGeneration !== generation) return unavailable();
    if (input.idempotencyKey) {
      const replay = await store.findStart(input.idempotencyKey);
      if (replay) {
        if (replay === "input_conflict" || replay.existing.agentProfileId !== input.agentProfileId ||
            input.expectedProfileVersionId && replay.existing.compositionSnapshot.agentProfileVersionId !== input.expectedProfileVersionId) throw new PersistenceError("conflict");
        return replay.existing;
      }
    }
    const { snapshot } = await runtime.transaction("execution-pin-profile",tx => composition(tx,actor,input.agentProfileId));
    if (input.expectedProfileVersionId && input.expectedProfileVersionId !== snapshot.agentProfileVersionId) throw new PersistenceError("conflict");
    const timestamp = deps.clock.now().toISOString(), limits = effectiveExecutionLimits(snapshot.executionLimits,deps.ceilings);
    const execution: ExecutionRecord = { id: deps.ids.next("execution"),organisationId: actor.organisationId,workspaceId: actor.workspaceId,
      principalId: actor.principalId,agentProfileId: input.agentProfileId,compositionSnapshot: snapshot,simulationGeneration: generation,revision: 1,
      correlationId: deps.ids.next("correlation"),status: "queued",createdAt: timestamp,queuedAt: timestamp,updatedAt: timestamp,completedAt: null,
      startedAt: null,cancellationRequestedAt: null,terminalOutcome: null,workerAttempts: 0,effectiveLimits: limits,budget: executionBudgetSnapshot(limits,[],0) };
    const result = await store.create(execution,input.idempotencyKey);
    if (result === "created") return execution;
    if (typeof result === "object" && result.existing.agentProfileId === execution.agentProfileId &&
        (!input.expectedProfileVersionId || input.expectedProfileVersionId === result.existing.compositionSnapshot.agentProfileVersionId)) return result.existing;
    throw new PersistenceError("conflict");
  }
  async function run(executionId: string, workerId: string, leaseMs: number, signal: AbortSignal) {
    const eligibility = await store.recoverEligibility(executionId);
    if (eligibility !== "complete") return { status: eligibility } as const;
    const acquired = await store.acquireLease(executionId,workerId,leaseMs);
    if (acquired.status !== "acquired") return acquired;
    const lease = acquired.lease;
    const execution = await store.findById(executionId);
    const claimed = await store.transition(lease,execution.revision,"running",null);
    if (claimed.status !== "updated") return claimed;
    const graph = new MongoGraphState(store,lease);
    const context = await store.withExecution(executionId,"work",async ({ tx,row }) => {
      const snapshot = row.value.compositionSnapshot;
      const archetype = ArchetypeDefinitionDto.parse(await definition(tx,actor,"archetype",snapshot.archetype));
      const skills: import("@agentcontext/domain").SkillDefinition[] = [];
      for (const ref of snapshot.skills) skills.push(SkillDefinitionDto.parse(await definition(tx,actor,"skill",ref)));
      const catalog: CompositionDefinitions = { findArchetype: async ref => same(ref,archetype) ? archetype : null,
        findSkill: async ref => skills.find(s => same(s,ref)) ?? null,findTool: async () => null,
        hasGraph: async ref => same(ref,snapshot.graph),hasSchema: async () => false,findModelCapabilities: async () => null,findPolicyScope: async () => null };
      return catalog;
    },lease);
    const handler = new LangGraphExecutionHandler({ catalog: context,model: deps.model,tools: noTools,
      ...(deps.modelCallCeiling && { modelCallCeiling: deps.modelCallCeiling }),...(deps.barrier && { barrier: deps.barrier }) });
    const result = await handler.execute({ execution: claimed.execution,signal,lease,checkpoint: await graph.checkpoint(),
      persistence: graph,persistCheckpoint: input => graph.persistCheckpoint(input),budget: graph,toolLedger: noLedger,
      graphAccess: () => scopedAccess(store,lease,signal) });
    if (result.status === "succeeded") {
      await store.stageResult(lease,result.summary ?? "");
      return store.transition(lease,claimed.execution.revision,"succeeded",{ status: "succeeded",summary: "Protected execution result available." });
    }
    if (result.status === "cancelled") return store.transition(lease,claimed.execution.revision,"cancelled",{ status: "cancelled" });
    return store.transition(lease,claimed.execution.revision,"failed",{ status: "failed",code: result.status === "failed" ? result.code ?? "HANDLER_FAILED" : "INVALID_GRAPH_STATE",
      message: "Execution could not continue." });
  }
  return { store,admit,run };
}
function same(a: VersionedReference,b: VersionedReference) { return a.id === b.id && a.version === b.version; }
const unsupported = (): never => { throw new GraphExecutionError("UNSUPPORTED_GRAPH"); };
const noTools: ToolGateway = { selectResource: unsupported,supports: () => false,eligible: async () => false,dispatch: unsupported,retrieve: unsupported };
const noLedger: ExecutionToolLedger = { invocationBudget: unsupported,recordedIntent: unsupported,ensureIntent: unsupported,admitAttempt: unsupported,
  recordOutcome: unsupported,recover: unsupported,retainLateEvidence: unsupported };
function scopedAccess(store: MongoExecutionStore, fence: ExecutionFence, signal: AbortSignal): Promise<ExecutionGraphAccess> {
  return store.withExecution(fence.executionId,"work",async ({ row }) => {
    const deadlineMs = row.deadlineMs!, expires = Date.parse(row.lease!.expiresAt);
    const check = () => {
      const now = store.clock.now().getTime();
      if (signal.aborted || now >= expires) throw new GraphExecutionError("EXECUTION_LEASE_LOST");
      if (now >= deadlineMs) throw new GraphExecutionError("EXECUTION_TIMEOUT");
      return now;
    };
    return { check,plannedResumes: () => 0,suspension: () => null,protectedInput: unsupported,stageResult: unsupported,
      timeAllowance: () => ({ deadlineMs,remainingMs: deadlineMs-check() }),budget: () => row.value.budget,
      checkAdmission: unsupported,checkResult: unsupported,checkpoint: unsupported,checkpoints: unsupported,pending: unsupported,
      putPending: unsupported,modelOutcome: unsupported,completeModel: unsupported };
  },fence);
}
