import { durableApprovals, jiraAuthority, matchesJiraInstallation, jiraDisclosure, workerJira, type DurableJiraControls, type JiraAuthorityControls } from "./durable-jira";
import { isProtectedAwsDefinition, workerAws, type DurableAwsControls } from "./durable-aws";
import { isProtectedAwsInvestigation, lambdaToolContracts, lambdaToolOperation } from "@agentcontext/contracts/lambda-tools";
import { githubAgentReadId,isGitHubRepositoryInvestigation } from "@agentcontext/contracts/github-reads";
import { LangGraphExecutionHandler } from "@agentcontext/agent-framework";
import { IamState, MongoExecutionPolicies, MongoExecutionStore, MongoGraphState, PersistenceError, fingerprint, verifyFoundation,
  taskConsentContinuity, type MongoInfrastructure, type Attribution, type ExecutionAuthority, type TransactionContext } from "@agentcontext/adapters-mongodb";
import { ArchetypeDefinitionDto, CompositionSnapshotDto, SkillDefinitionDto, ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { CreateExecutionInputDto, ToolArgumentsDto } from "@agentcontext/contracts/execution";
import { effectiveExecutionLimits, executionBudgetSnapshot, GraphExecutionError, sameToolAttemptReceipt, type ExecutionFence, type ExecutionRecord } from "@agentcontext/domain/execution";
import type { RequestedExecutionLimits, ToolDefinition, VersionedReference } from "@agentcontext/domain";
import type { Clock, IdGenerator, ModelGateway, CompositionDefinitions } from "@agentcontext/ports";
import type { ExecutionGraphAccess, ExecutionToolLedger, ToolGateway } from "@agentcontext/ports/execution";
import { fenceBackgroundTaskPermission, fenceCurrentPermission, type ScopedRequirement } from "./current-iam";
import { backgroundLimits, checkBackgroundExecution, type BackgroundConnectorControls } from "./task-background-authority";
import type { TaskArtifactStorage } from "./task-background-artifacts";
import { captureActor } from "./permission-pin";
import { githubExecutionPin,workerGitHub,type DurableGitHubControls } from "./github-tools";

const unavailable = (): never => { throw new PersistenceError("not_found"); };
export type DurableExecutionDependencies = { clock: Clock; ids: IdGenerator; ceilings: RequestedExecutionLimits; model: ModelGateway;
  jira?: DurableJiraControls; aws?: DurableAwsControls; github?: DurableGitHubControls;
  background?: BackgroundConnectorControls;
  taskArtifactStorage?: TaskArtifactStorage;
  providerId: string; modelId: string; modelCallCeiling?: { maxTotalTokens: number; maxCostUsdMicros: number };
  barrier?: (point: string) => Promise<void> };
async function definition(tx: TransactionContext, actor: Attribution, kind: "archetype" | "skill" | "tool", ref: VersionedReference) {
  const row = await new IamState(tx,actor.organisationId).one("exec_definitions",{ workspaceId: actor.workspaceId,kind,
    "value.id": ref.id,"value.version": ref.version });
  return row?.value ?? unavailable();
}
export async function durableComposition(tx: TransactionContext, actor: Attribution, agentProfileId: string, versionId?: string) {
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
export type RecoveryDependencies = Pick<DurableExecutionDependencies,"clock"|"ids"|"ceilings"|"providerId"|"modelId"|"background"> &
  { jira?: JiraAuthorityControls; aws?: Pick<DurableAwsControls,"checkDisclosure" | "checkGraphDisclosure">; github?: Pick<DurableGitHubControls,"connectorId"> };
export function executionAuthority(input: RecoveryDependencies,inspection = false): ExecutionAuthority {
  const { providerId,modelId,clock,jira,aws,github } = input;
  const deps = { providerId,modelId,clock,ceilings: structuredClone(input.ceilings),jira: jira && { connectorId: jira.connectorId,projectKey: jira.projectKey,
    provider: { id: jira.provider.id,kind: jira.provider.kind,guarantee: jira.provider.guarantee,capability: jira.provider.capability } } };
  return { async check(tx,actor,record,operation,disclosingGraphState) {
    const pinned = record.compositionSnapshot;
    if (record.background && !input.background) throw new PersistenceError("unavailable");
    const background = record.background && await checkBackgroundExecution(tx,actor,record,input,
      operation === "result" || operation === "trace" || operation === "observe");
    const authorityAws = background ? input.background!.aws : aws;
    // A worker with a different installation cannot testify to loss of the original authority.
    if (inspection && (pinned.modelConfiguration.providerId !== deps.providerId || pinned.modelConfiguration.modelId !== deps.modelId ||
        pinned.graph.id === "graph-workflow" && (!deps.jira || !matchesJiraInstallation(pinned,deps.jira)) ||
        pinned.graph.id === "graph-investigator" && pinned.graph.version === 2 && !authorityAws ||
        !github && pinned.tools.some(binding => githubAgentReadId(binding.tool.id)))) throw new PersistenceError("unavailable");
    const { workspaceId } = actor, scope = { resource: { type: "agent" as const,id: record.agentProfileId,workspaceId } };
    const review = operation === "review" || operation === "policy";
    const requirements: ScopedRequirement[] = [];
    if (!review) requirements.push({ action: "agent:read",scope });
    if (operation === "policy") requirements.push({ action: "permission:manage" });
    for (const ref of record.compositionSnapshot.skills) requirements.push({ action: "skill:read",scope: { resource: { type: "skill",id: ref.id,workspaceId } } });
    for (const tool of record.compositionSnapshot.tools) {
      const toolScope = { resource: { type: "tool" as const,id: tool.tool.id,workspaceId } };
      requirements.push({ action: "tool:read",scope: toolScope });
      if (!review) requirements.push({ action: "tool:execute",scope: toolScope });
    }
    for (const binding of record.compositionSnapshot.connectorBindings) {
      requirements.push({ action: "connector:read",scope: { resource: { type: "connector",id: binding.connectorId,workspaceId } } });
    }
    const mode = await new IamState(tx,actor.organisationId).one("workspace_modes",{ workspaceId,status: "active" });
    if (!mode || mode.generation !== record.simulationGeneration) return unavailable();
    const worker = background && actor.sessionId === record.background!.principalId;
    if (background && (review || (["admit","work","tool"].includes(operation) && !worker))) return unavailable();
    const action = review ? "agent:read" : "agent:execute";
    const { pin } = worker
      ? await fenceBackgroundTaskPermission(tx,actor,action,scope,deps.clock,requirements,null,background.validUntil)
      : await fenceCurrentPermission(tx,actor,action,async () => ({ scope,value: null }),deps.clock,requirements);
    if (background && !await taskConsentContinuity(tx,actor,pinned,pin.role,background.consent.authorizationRevision,pin.revision)) return unavailable();
    let validUntil = Math.min(pin.validUntil,background ? background.validUntil : Infinity);
    const { snapshot,profile } = await durableComposition(tx,actor,record.agentProfileId,record.compositionSnapshot.agentProfileVersionId);
    const protectedAws = !!authorityAws && (!record.trigger || !!background) && isProtectedAwsInvestigation(snapshot);
    if (authorityAws?.checkGraphDisclosure && !protectedAws &&
        (operation === "result" || operation === "trace" || disclosingGraphState)) return unavailable();
    if (operation === "admit" && !background && profile.value.currentVersionId !== snapshot.agentProfileVersionId ||
        fingerprint(snapshot) !== fingerprint(record.compositionSnapshot) || snapshot.modelConfiguration.providerId !== deps.providerId ||
        snapshot.modelConfiguration.modelId !== deps.modelId || snapshot.knowledgeScopes.length || snapshot.policyReferences.length ||
        (snapshot.graph.version !== 1 && !protectedAws)) return unavailable();
    let dependencyPin = background ? fingerprint(background.consent) : undefined;
    if (github && snapshot.tools.length && snapshot.tools.every(binding => binding.tool.id.startsWith("github.repository."))) {
      dependencyPin = await githubExecutionPin(tx,actor,record,github.connectorId);
      if ((operation === "result" || operation === "trace") && (await new IamState(tx,actor.organisationId)
        .one("exec_records",{ workspaceId,executionId: record.id,simulationGeneration: record.simulationGeneration }))?.dependencyPin !== dependencyPin) {
        return unavailable();
      }
    } else if (snapshot.graph.id === "graph-workflow" && deps.jira) {
      const proof = await jiraAuthority(tx,actor,record,deps.jira);
      dependencyPin = proof.dependencyPin;
      if (operation === "result" || operation === "trace") validUntil = Math.min(validUntil,
        await jiraDisclosure(tx,actor,record,deps.jira,deps.clock.now().getTime()));
      const tool = ToolDefinitionDto.parse(await definition(tx,actor,"tool",snapshot.tools[0]!.tool));
      if (tool.status !== "active" || tool.sideEffect !== deps.jira.provider.guarantee) return unavailable();
    } else if (protectedAws) {
      for (const bound of snapshot.tools) {
        const tool = ToolDefinitionDto.parse(await definition(tx,actor,"tool",bound.tool));
        if (!isProtectedAwsDefinition(tool)) return unavailable();
      }
      if (operation === "result" || operation === "trace" || disclosingGraphState && authorityAws!.checkGraphDisclosure) {
        if (!pin.role) return unavailable();
        validUntil = Math.min(validUntil,await authorityAws!.checkDisclosure(tx,actor,record,deps.clock.now().getTime(),{
          role: pin.role,validUntil
        }));
      }
    } else if (snapshot.tools.length || snapshot.connectorBindings.length || operation === "policy" || operation === "review" || operation === "tool" ||
        !["graph-knowledge","graph-investigator"].includes(snapshot.graph.id)) return unavailable();
    if (background && fingerprint(background.row.versions[record.trigger!.version - 1]?.composition) !== fingerprint(pinned)) return unavailable();
    const limits = background ? backgroundLimits(background.row,deps.ceilings) : effectiveExecutionLimits(snapshot.executionLimits,deps.ceilings);
    if (operation === "admit" && fingerprint(record.effectiveLimits) !== fingerprint(limits)) return unavailable();
    for (const ref of snapshot.skills) {
      const skill = SkillDefinitionDto.parse(await definition(tx,actor,"skill",ref));
      if (skill.status !== "active" || skill.scope.organisationId !== actor.organisationId ||
          skill.scope.type !== "organisation" && skill.scope.workspaceId !== workspaceId ||
          skill.scope.type === "user" && skill.scope.ownerId !== actor.principalId) return unavailable();
    }
    return { revision: pin.revision,role: pin.role,validUntil,...(dependencyPin && { dependencyPin }) };
  } };
}

// A controlled session-bound host. Only explicitly installed immutable fixtures can enter this graph.
export async function openDurableExecution(runtime: MongoInfrastructure, attribution: Attribution, generation: number, dependencies: DurableExecutionDependencies,
  workSignal?: AbortSignal) {
  if (dependencies.background && runtime.environment === "production") throw new PersistenceError("unavailable");
  const actor = captureActor(attribution), deps = { ...dependencies,...(dependencies.jira && { jira: Object.freeze({ ...dependencies.jira }) }),ceilings: structuredClone(dependencies.ceilings),
    ...(dependencies.modelCallCeiling && { modelCallCeiling: Object.freeze({ ...dependencies.modelCallCeiling }) }) };
  if (deps.aws && (typeof deps.aws.effects !== "function" || typeof deps.aws.checkDisclosure !== "function" ||
      typeof deps.aws.gateway?.forDurableProtectedReads !== "function")) throw new PersistenceError("unavailable");
  await verifyFoundation(runtime.db);
  const store = new MongoExecutionStore(runtime,actor,generation,executionAuthority(deps),deps.clock,deps.ids,workSignal,deps.github?.disclose);
  async function admit(raw: unknown) {
    const input = CreateExecutionInputDto.parse(raw);
    if (input.investigation && !deps.aws || input.jiraTask && (!deps.jira || !input.idempotencyKey) ||
        input.repositoryQuestion && (!deps.github || !input.idempotencyKey) || input.knowledgeQuestion || input.expectedPersonalSkill ||
        input.expectedGeneration !== undefined && input.expectedGeneration !== generation) return unavailable();
    const protectedInput = input.investigation ? ToolArgumentsDto.parse(JSON.parse(JSON.stringify(input.investigation))) :
      input.jiraTask ?? input.repositoryQuestion;
    if (input.idempotencyKey) {
      const replay = await store.findStart(input.idempotencyKey,protectedInput);
      if (replay) {
        if (replay === "input_conflict" || replay.existing.agentProfileId !== input.agentProfileId ||
            input.expectedProfileVersionId && replay.existing.compositionSnapshot.agentProfileVersionId !== input.expectedProfileVersionId) throw new PersistenceError("conflict");
        return replay.existing;
      }
    }
    const { snapshot } = await runtime.transaction("execution-pin-profile",tx => durableComposition(tx,actor,input.agentProfileId));
    if ((snapshot.graph.id === "graph-workflow") !== !!input.jiraTask ||
        isProtectedAwsInvestigation(snapshot) !== !!input.investigation ||
        isGitHubRepositoryInvestigation(snapshot) !== !!input.repositoryQuestion) return unavailable();
    if (input.expectedProfileVersionId && input.expectedProfileVersionId !== snapshot.agentProfileVersionId) throw new PersistenceError("conflict");
    const timestamp = deps.clock.now().toISOString(), limits = effectiveExecutionLimits(snapshot.executionLimits,deps.ceilings);
    const execution: ExecutionRecord = { id: deps.ids.next("execution"),organisationId: actor.organisationId,workspaceId: actor.workspaceId,
      principalId: actor.principalId,agentProfileId: input.agentProfileId,compositionSnapshot: snapshot,simulationGeneration: generation,revision: 1,
      correlationId: deps.ids.next("correlation"),status: "queued",createdAt: timestamp,queuedAt: timestamp,updatedAt: timestamp,completedAt: null,
      startedAt: null,cancellationRequestedAt: null,terminalOutcome: null,workerAttempts: 0,effectiveLimits: limits,budget: executionBudgetSnapshot(limits,[],0) };
    const result = await store.create(execution,input.idempotencyKey,protectedInput);
    if (result === "created") return execution;
    if (typeof result === "object" && result.existing.agentProfileId === execution.agentProfileId &&
        (!input.expectedProfileVersionId || input.expectedProfileVersionId === result.existing.compositionSnapshot.agentProfileVersionId)) return result.existing;
    throw new PersistenceError("conflict");
  }
  async function run(executionId: string, workerId: string, leaseMs: number, signal: AbortSignal,
    delivery?: { logicalId: string; recoveryBudget: number; onClaim(fence: ExecutionFence): () => Promise<void> }) {
    const command = delivery && { ...delivery };
    if (signal.aborted) return { status: "interrupted" } as const;
    const eligibility = await store.recoverEligibility(executionId);
    if (eligibility !== "complete") return { status: eligibility } as const;
    const acquired = await store.acquireLease(executionId,workerId,leaseMs,command?.logicalId,command?.recoveryBudget);
    if (acquired.status !== "acquired") return acquired;
    const lease = Object.freeze({ ...acquired.lease });
    const execution = await store.findById(executionId);
    const claimed = await store.transition(lease,execution.revision,"running",null);
    if (claimed.status !== "updated") return claimed;
    const stop = command?.onClaim(lease);
    try {
      if (signal.aborted) return { status: "interrupted" } as const;
      return await executeClaim(executionId,lease,claimed.execution,signal,!!command);
    } finally {
      await stop?.();
      if (command && signal.aborted) await store.releaseLease(lease);
    }
  }
  async function executeClaim(executionId: string, lease: import("@agentcontext/domain/execution").ExecutionLease,
    execution: ExecutionRecord,signal: AbortSignal,queued: boolean) {
    const graph = new MongoGraphState(store,lease,async () => { await deps.barrier?.("after-checkpoint"); });
    const { catalog: context,taskVersion } = await store.withExecution(executionId,"work",async ({ tx,row }) => {
      const snapshot = row.value.compositionSnapshot;
      const archetype = ArchetypeDefinitionDto.parse(await definition(tx,actor,"archetype",snapshot.archetype));
      const skills: import("@agentcontext/domain").SkillDefinition[] = [];
      for (const ref of snapshot.skills) skills.push(SkillDefinitionDto.parse(await definition(tx,actor,"skill",ref)));
      const tools: ToolDefinition[] = [];
      for (const bound of snapshot.tools) tools.push(ToolDefinitionDto.parse(await definition(tx,actor,"tool",bound.tool)));
      const catalog: CompositionDefinitions = { findArchetype: async ref => same(ref,archetype) ? archetype : null,
        findSkill: async ref => skills.find(s => same(s,ref)) ?? null,findTool: async ref => tools.find(tool => same(ref,tool)) ?? null,
        hasGraph: async ref => same(ref,snapshot.graph),hasSchema: async () => false,findModelCapabilities: async () => null,findPolicyScope: async () => null };
      const authorized = execution.background && await checkBackgroundExecution(tx,actor,execution,deps,false);
      const taskVersion = authorized ? authorized.row.versions[execution.trigger!.version - 1] : undefined;
      return { catalog,taskVersion };
    },lease);
    const governed = execution.compositionSnapshot.graph.id === "graph-workflow" && deps.jira ?
      workerJira(store,execution,lease,context,deps.jira) :
      execution.background ? workerAws(store,execution,lease,context,deps.background?.aws ?? unavailable(),
        async (tx,intent) => {
          const { row } = await checkBackgroundExecution(tx,actor,execution,deps,false);
          const resource = intent.resource;
          const operation = lambdaToolOperation(intent.tool);
          return !!operation && !!resource && row.versions[execution.trigger!.version - 1]!.bindings.some(binding =>
            binding.connectorId === intent.connectorId && binding.capability === lambdaToolContracts[operation].capability &&
            binding.providerResourceId === resource.id && binding.region === resource.region &&
            (!resource.members || (resource.members.length === 1 && resource.members[0]?.id === resource.id &&
              resource.members[0]?.region === resource.region)));
        },taskVersion) :
      deps.aws && isProtectedAwsInvestigation(execution.compositionSnapshot) ? workerAws(store,execution,lease,context,deps.aws) :
      deps.github && execution.compositionSnapshot.tools.some(binding => binding.tool.id.startsWith("github.repository.")) ?
        workerGitHub(store,execution,lease,context,deps.github) : null;
    const handler = new LangGraphExecutionHandler({ catalog: context,model: deps.model,tools: governed?.tools ?? noTools,
      ...(governed?.approvals && { approvals: governed.approvals }),...(deps.github?.observations && { githubObservations: deps.github.observations }),
      ...(deps.modelCallCeiling && { modelCallCeiling: deps.modelCallCeiling }),...(deps.barrier && { barrier: async point => { if (point !== "after-checkpoint") await deps.barrier?.(point); } }) });
    const result = await handler.execute({ execution,signal,lease,checkpoint: await graph.checkpoint(),
      persistence: graph,persistCheckpoint: input => graph.persistCheckpoint(input),budget: graph,toolLedger: governed?.ledger ?? noLedger,...(governed && { toolEffects: governed.effects }),
      graphAccess: () => scopedAccess(store,lease,signal) });
    if (queued && signal.aborted) return { status: "interrupted" } as const;
    const current = await store.findById(executionId);
    if (current.cancellationRequestedAt && !current.completedAt) return store.transition(lease,current.revision,"cancelled",{ status: "cancelled" });
    if (result.status === "succeeded") {
      if (!governed) await store.stageResult(lease,result.summary ?? "");
      return store.transition(lease,execution.revision,"succeeded",{ status: "succeeded",summary: "Protected execution result available." });
    }
    if (result.status === "waiting-human") return store.transition(lease,execution.revision,"waiting-human",null,result.suspension);
    if (result.status === "waiting-tool") return store.transition(lease,execution.revision,"waiting-tool",null);
    if (result.status === "cancelled") return store.transition(lease,execution.revision,"cancelled",{ status: "cancelled" });
    return store.transition(lease,execution.revision,"failed",{ status: "failed",code: result.status === "failed" ? result.code ?? "HANDLER_FAILED" : "INVALID_GRAPH_STATE",
      message: "Execution could not continue." });
  }
  return { store,admit,run,policies: new MongoExecutionPolicies(store),
    async listApprovals(executionId: string,after?: string) {
      if (!deps.jira) return unavailable();
      return durableApprovals(store,deps.jira).list(executionId,after);
    },
    async resolve(executionId: string,id: string,command: unknown) {
      if (!deps.jira) return unavailable();
      return durableApprovals(store,deps.jira).resolve(executionId,id,command);
    }
  };
}
function same(a: VersionedReference,b: VersionedReference) { return a.id === b.id && a.version === b.version; }
const unsupported = (): never => { throw new GraphExecutionError("UNSUPPORTED_GRAPH"); };
const noTools: ToolGateway = { selectResource: unsupported,supports: () => false,eligible: async () => false,dispatch: unsupported,retrieve: unsupported };
const noLedger: ExecutionToolLedger = { invocationBudget: unsupported,recordedIntent: unsupported,ensureIntent: unsupported,admitAttempt: unsupported,
  recordOutcome: unsupported,recover: unsupported,retainLateEvidence: unsupported };
export async function scopedAccess(store: MongoExecutionStore, fence: ExecutionFence, signal: AbortSignal): Promise<ExecutionGraphAccess> {
  const view = await store.workerView(fence);
  const { deadlineMs, expiresAt: expires } = view;
  const check = () => {
    const now = store.clock.now().getTime();
    if (now >= view.authorityUntil) throw new GraphExecutionError("AUTHORIZATION_REVOKED");
    if (signal.aborted || now >= expires) throw new GraphExecutionError("EXECUTION_LEASE_LOST");
    if (now >= deadlineMs) throw new GraphExecutionError("EXECUTION_TIMEOUT");
    return now;
  };
  return { check,plannedResumes: () => view.plannedResumes,suspension: () => { check(); return view.suspension; },
    protectedInput: () => { check(); return view.input; },stageResult: value => store.stageResult(fence,value),
    timeAllowance: () => ({ deadlineMs,remainingMs: deadlineMs-check() }),budget: () => view.budget,
    checkAdmission(receipt,key,tool,resource,hash) {
      const nowMs = check(), r = view.attempt, attempt = r?.attempts.at(-1);
      if (!r || !attempt || !sameToolAttemptReceipt(attempt,receipt) || r.idempotencyKey !== key || !same(r.tool,tool) ||
          fingerprint(r.resource ?? null) !== fingerprint(resource ?? null) || r.argumentsHash !== hash) throw new GraphExecutionError("INVALID_TOOL_RESPONSE");
      return { firstAdmissionMs: Date.parse(r.attempts[0]!.admittedAt),nowMs };
    },checkResult: unsupported,checkpoint: unsupported,checkpoints: unsupported,pending: unsupported,
    putPending: unsupported,modelOutcome: unsupported,completeModel: unsupported };
}
