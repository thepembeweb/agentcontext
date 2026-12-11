import { canonicalJson, scoutWindow, type LambdaMonitoringInput, guardrailLimits, inspectJson, inspectText, safeContent, type TriggerInput } from "@agentcontext/domain";
import type { ExecutionCheckpoint, ExecutionRecord } from "@agentcontext/domain/execution";
import { traceLimits, executionTraceId, cursorSequence, effectiveExecutionLimits, executionBudgetSnapshot } from "@agentcontext/domain/execution";
import type {
  AgentReader, AuthorisationService, AuthorisationWriteProof, Clock, CompositionRepository, IdGenerator
} from "@agentcontext/ports";
import { AuthenticationError } from "./authentication";
import type { CheckpointRepository, ExecutionWriteGuard, ExecutionMutationResult, ExecutionQueue, ExecutionRepository } from "@agentcontext/ports/execution";
import { withSkillReadProof } from "./execution-skill-access";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import { type CompositionValidator, InvalidCompositionError } from "./agent-composition";
import type { AuditService } from "./audit";
import { PlatformInvalidInputError, type RequestActor } from "./workspaces";

export function disclosedTraceEvents<Event extends { detail: { kind: string } }>(events: Event[]): Event[] {
  // Selectors and governing references belong to policy management and audit inspection.
  return events.map(event => event.detail.kind === "policy"
    ? { ...event, detail: { ...event.detail, governing: null } } : event);
}

export type ExecutionDecoder<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

export class ExecutionNotFoundError extends Error {
  constructor() { super("Execution not found"); }
}

export class ExecutionProfileUnavailableError extends Error {
  constructor() { super("Agent is unavailable for new executions"); }
}

export class ExecutionConflictError extends Error {
  constructor(message = "Execution state changed; retry the request") { super(message); }
}

export function assertTerminalInvocationClassification(result: ExecutionMutationResult): void {
  if (result.status === "revision_exhausted") throw new ExecutionConflictError("Tool invocation revision exhausted");
  if (result.status === "invocation_classification_failed") throw new ExecutionConflictError("Running tool attempt cannot be classified");
}

export class ExecutionDispatchError extends Error {
  constructor(readonly executionId: string) {
    super(`Execution ${executionId} was persisted but could not be published to the queue`);
  }
}

function triggerExecutionInput(input: TriggerInput) {
  return { agentProfileId: input.agentProfileId, ...(input.investigation && { investigation: input.investigation }) };
}

export function taskExecutionInput(input: TriggerInput, taskInstructions: string) {
  if (!input.investigation || input.monitoring) throw new PlatformInvalidInputError("Tasks require an investigation");
  return { agentProfileId: input.agentProfileId, investigation: { question: input.investigation.question, taskInstructions } };
}

type TaskExecutionConfiguration = Pick<import("@agentcontext/domain").AgentTaskConfiguration, "instructions" | "requestedBudgets">;
type ExecutionAdmission = { agentProfileId: string; expectedProfileVersionId?: string | undefined;
  expectedPersonalSkill?: import("@agentcontext/domain").VersionedReference | undefined; expectedGeneration?: number | undefined;
  idempotencyKey?: string | undefined; investigation?: unknown; knowledgeQuestion?: unknown; repositoryQuestion?: unknown; jiraTask?: unknown };

export class ExecutionCancellationRegistry {
  private readonly active = new Map<string, Set<AbortController>>();

  register(executionId: string, controller: AbortController): void {
    const controllers = this.active.get(executionId) ?? new Set<AbortController>();
    controllers.add(controller);
    this.active.set(executionId, controllers);
  }

  request(executionId: string): void {
    for (const controller of this.active.get(executionId) ?? []) controller.abort();
  }

  release(executionId: string, controller: AbortController): void {
    const controllers = this.active.get(executionId);
    controllers?.delete(controller);
    if (controllers?.size === 0) this.active.delete(executionId);
  }

  interruptAll(): void {
    for (const id of this.active.keys()) this.request(id);
  }
}

interface ExecutionServiceDependencies {
  readonly traces?: import("@agentcontext/ports/execution").ExecutionTraceRepository;
  readonly evaluationOperations?: (e: ExecutionRecord, ledger: import("@agentcontext/domain/execution").TrajectoryLedger) => import("@agentcontext/domain").EvaluationOperations;
  readonly trajectoryLedger?: (e: ExecutionRecord) => import("@agentcontext/domain/execution").TrajectoryLedger | null;
  readonly traceAuthority?: (e: ExecutionRecord, window: Pick<import("@agentcontext/domain/execution").TraceWindow, "authorities" | "available" | "lost">) => Promise<(time: number) => boolean>;
  readonly protectedInputKind?: (snapshot: ExecutionRecord["compositionSnapshot"]) => "investigation" | "knowledgeQuestion" | "jiraTask" | "monitoring" | "repositoryQuestion" | undefined;
  readonly repository: ExecutionRepository & CheckpointRepository;
  readonly queue: ExecutionQueue;
  readonly compositions: CompositionRepository;
  readonly validator: Pick<CompositionValidator, "pin">;
  readonly connectorGovernance: import("./connector-governance").ConnectorGovernance;
  readonly agents: AgentReader;
  readonly authorisation: AuthorisationService;
  readonly authorisationCurrent: (proof: AuthorisationWriteProof, commitTime?: number) => boolean;
  readonly trustedModelText: (execution: ExecutionRecord, input: unknown) => readonly string[] | null;
  readonly safeCheckpointModelContent: (checkpoint: ExecutionCheckpoint, trustedText: readonly string[]) => boolean;
  readonly refreshContent?: (e: ExecutionRecord) => Promise<void>;
  readonly protectedContentCurrent: (execution: ExecutionRecord, time: number) => boolean;
  readonly codecs: {
    readonly create: ExecutionDecoder<ExecutionAdmission>;
    readonly taskCreate: ExecutionDecoder<ReturnType<typeof taskExecutionInput>>;
    readonly record: ExecutionDecoder<ExecutionRecord>;
    readonly checkpointNamespace: ExecutionDecoder<string>;
    readonly checkpoint: ExecutionDecoder<ExecutionCheckpoint>;
  };
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly audit: AuditService;
  readonly executionCeilings: import("@agentcontext/domain").RequestedExecutionLimits;
  readonly simulationGeneration: () => number;
  readonly cancellations: ExecutionCancellationRegistry;
}

export class ExecutionService {
  constructor(private readonly deps: ExecutionServiceDependencies) {}

  private validSession(session?: ExecutionWriteGuard, time?: number): true {
    if (session && !session(time)) throw new AuthenticationError();
    return true;
  }

  async rejectedAdmission(actor: RequestActor, workspaceId: string, input: unknown, session: ExecutionWriteGuard) {
    const decision = inspectJson(input, guardrailLimits.admissionBytes, { content: true });
    if (decision !== "sensitive" && decision !== "limit") return;
    if (!input || typeof input !== "object" || !("agentProfileId" in input) || typeof input.agentProfileId !== "string") return;
    const profile = await this.deps.compositions.findProfile(workspaceId, input.agentProfileId);
    if (!profile || profile.organisationId !== actor.organisationId) return;
    const proof = await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "agent:execute",
      resource: { workspaceId, type: "agent", id: profile.id } });
    if (!proof.decision.allowed || !this.deps.authorisationCurrent(proof) || !session()) return;
    await this.deps.audit.record({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      requestId: actor.requestId, action: "execution:create", outcome: "denied", resourceType: "agent", resourceId: profile.id,
      metadata: { reasonCode: "INPUT_REJECTED" } });
  }

  create(actor: RequestActor, workspaceId: string, input: unknown, admission?: () => Promise<() => boolean>, session?: ExecutionWriteGuard) {
    return this.admit(actor, workspaceId, input, admission, session);
  }

  private admissionInput<T>(input: unknown, decoder: ExecutionDecoder<T>) {
    const decision = inspectJson(input, guardrailLimits.admissionBytes, { content: true });
    if (decision === "allow" || decision === "instruction-like") {
      const parsed = decoder.safeParse(input);
      if (parsed.success) return { data: parsed.data, decision };
    }
    throw new PlatformInvalidInputError("Invalid execution creation request");
  }

  validateTriggerInput(input: TriggerInput) {
    this.admissionInput(triggerExecutionInput(input), this.deps.codecs.create);
  }

  validateTaskInput(input: TriggerInput, instructions: string) {
    return this.admissionInput(taskExecutionInput(input, instructions), this.deps.codecs.taskCreate).data;
  }

  taskExecutionLimits(composition: ExecutionRecord["compositionSnapshot"], requested: TaskExecutionConfiguration["requestedBudgets"]) {
    return effectiveExecutionLimits(requested, effectiveExecutionLimits(composition.executionLimits, this.deps.executionCeilings));
  }

  /** Internal scheduler entry. Identity and input come from the committed occurrence's version. */
  admitTrigger(t: import("@agentcontext/domain").TriggerDefinition, v: import("@agentcontext/domain").TriggerVersion,
    o: import("@agentcontext/domain").TriggerOccurrence, executionId: string, current: () => boolean,
    scout?: { scoutId: string; scoutVersion: number }, task?: TaskExecutionConfiguration) {
    if (t.generation !== this.deps.simulationGeneration() || t.id !== o.triggerId || t.version !== v.version ||
        o.version !== v.version || t.ownerId !== t.principalId || !current()) throw new ExecutionProfileUnavailableError();
    const binding = v.bindings[0];
    const monitoring = scout && v.input.monitoring && binding?.region ? { ...scout, ...v.input.monitoring, triggerId: t.id,
      triggerVersion: v.version, occurrenceId: o.id, window: scoutWindow(o.dueAt, v.input.monitoring.lookbackMinutes),
      target: { connectorId: binding.connectorId, region: binding.region, resourceId: binding.providerResourceId } } : undefined;
    return this.admit({ organisationId: t.organisationId, principalId: t.principalId, requestId: o.id }, t.workspaceId,
      task ? taskExecutionInput(v.input, task.instructions) : triggerExecutionInput(v.input), undefined, undefined,
      { origin: { triggerId: t.id, occurrenceId: o.id, version: v.version }, executionId, version: v, current, monitoring, task });
  }

  admitScoutInvestigation(intent: import("@agentcontext/domain").ScoutInvestigationIntent, destination: import("@agentcontext/domain").TriggerVersion,
    origin: NonNullable<ExecutionRecord["trigger"]>, id: string, metric: string, current: () => boolean) {
    if (intent.generation !== this.deps.simulationGeneration() || destination.input.agentProfileId !== "agent-lambda-investigator" ||
        destination.composition.graph.id !== "graph-investigator" || destination.composition.graph.version !== 2 ||
        !destination.bindings.every(b => b.connectorId === intent.target.connectorId && b.providerResourceId === intent.target.resourceId &&
          b.region === intent.target.region) || !current()) throw new ExecutionProfileUnavailableError();
    return this.admit({ organisationId: intent.organisationId, principalId: intent.principalId, requestId: id }, intent.workspaceId,
      { agentProfileId: destination.input.agentProfileId, investigation: { question: "Investigate the " + metric + " anomaly in Lambda telemetry.",
        resource: intent.target.resourceId, region: intent.target.region, incident: intent.window } },
      undefined, undefined, { origin, executionId: id, version: destination, current });
  }

  private async admit(actor: RequestActor, workspaceId: string, input: unknown, admission?: () => Promise<() => boolean>,
    session?: ExecutionWriteGuard, background?: { origin: NonNullable<ExecutionRecord["trigger"]>;
      monitoring?: LambdaMonitoringInput | undefined; executionId: string; version: import("@agentcontext/domain").TriggerVersion;
      task?: TaskExecutionConfiguration | undefined; current(): boolean }): Promise<ExecutionRecord> {
    let parsed;
    try { parsed = this.admissionInput<ExecutionAdmission>(input, background?.task ? this.deps.codecs.taskCreate : this.deps.codecs.create); }
    catch (error) {
      await this.rejectedAdmission(actor, workspaceId, input, session ?? (() => true)).catch(() => {});
      throw error;
    }
    const admissionDecision = parsed.decision;
    const { agentProfileId, expectedProfileVersionId, expectedPersonalSkill, expectedGeneration, idempotencyKey, investigation, knowledgeQuestion, repositoryQuestion, jiraTask } = parsed.data;
    const checkVersion = (snapshot: ExecutionRecord["compositionSnapshot"]) => {
      if (expectedPersonalSkill && !snapshot.skills.some(s => s.id === expectedPersonalSkill.id && s.version === expectedPersonalSkill.version))
        throw new ExecutionConflictError("The selected personal skill changed. Review the exact version before testing.");
      if (expectedProfileVersionId && snapshot.agentProfileVersionId !== expectedProfileVersionId)
        throw new ExecutionConflictError("The profile version changed. Review the current profile before starting a run.");
    };
    const simulationGeneration = this.deps.simulationGeneration();
    if (expectedGeneration !== undefined && expectedGeneration !== simulationGeneration)
      throw new ExecutionConflictError("The simulation changed. Review the current session.");
    if (!Number.isSafeInteger(simulationGeneration) || simulationGeneration < 1) {
      throw new Error("Invalid simulated runtime generation");
    }
    const resource = { id: agentProfileId, workspaceId, type: "agent" as const };
    const initialProof = await this.requireExecution(actor, workspaceId, resource);
    if (expectedPersonalSkill) {
      const skill = await this.deps.compositions.findSkill(expectedPersonalSkill);
      if (skill?.scope.type !== "user" || skill.scope.ownerId !== actor.principalId ||
          skill.scope.organisationId !== actor.organisationId || skill.scope.workspaceId !== workspaceId)
        throw new ExecutionConflictError("The reviewed personal skill is unavailable.");
    }
    const protectedInput = background?.monitoring ?? investigation ?? knowledgeQuestion ?? repositoryQuestion ?? jiraTask;
    const inputJson = protectedInput === undefined ? undefined : JSON.parse(JSON.stringify(protectedInput));
    if(idempotencyKey && admission) {
      const prior=this.deps.repository.findStart({...actor,workspaceId,simulationGeneration},idempotencyKey,inputJson,time=>this.validSession(session,time));
      if(prior==="stale_authorisation") throw new AuthenticationError();
      if(prior==="input_conflict") throw new ExecutionConflictError("Execution start key is already in use");
      if(prior) {
        const row=prior.existing, kind=this.deps.protectedInputKind?.(row.compositionSnapshot);
        if(row.agentProfileId!==agentProfileId || kind!==(jiraTask ? "jiraTask" : investigation ? "investigation" : repositoryQuestion ? "repositoryQuestion" : "knowledgeQuestion")) throw new ExecutionConflictError("Execution start key is already in use");
        if(!(await this.contentGuard(actor,row))()) throw new ExecutionNotFoundError();
        this.validSession(session);
        checkVersion(row.compositionSnapshot);
        if(row.status==="queued") await this.publish(row);
        return row;
      }
    }
    const admit=await admission?.();
    const [agent, profile] = await Promise.all([
      this.deps.agents.listByWorkspace(workspaceId).then((agents) => agents.find((item) => item.id === agentProfileId)),
      this.deps.compositions.findProfile(workspaceId, agentProfileId)
    ]);
    if (!agent || agent.status !== "active" || !profile || profile.status !== "active" ||
        profile.organisationId !== actor.organisationId) {
      throw new ExecutionProfileUnavailableError();
    }

    const profileRevision = this.deps.compositions.profileRevision?.(agentProfileId);
    const selection = this.deps.compositions.selection?.(agentProfileId, actor.principalId);
    if (expectedPersonalSkill && (selection?.skill?.id !== expectedPersonalSkill.id || selection.skill.version !== expectedPersonalSkill.version))
      throw new ExecutionConflictError("Your personal selection changed. Review the selected skill before testing.");
    const compositionSnapshot = selection?.skill
      ? await this.deps.validator.pin(agentProfileId, workspaceId, actor, undefined, selection.skill)
      : await this.deps.validator.pin(agentProfileId, workspaceId, actor);
    if (compositionSnapshot.agentProfileId !== agentProfileId || compositionSnapshot.workspaceId !== workspaceId ||
        compositionSnapshot.organisationId !== actor.organisationId) {
      throw new ExecutionProfileUnavailableError();
    }
    if (background && (jiraTask || (!investigation && !background.monitoring) || idempotencyKey || !background.current() ||
        JSON.stringify(compositionSnapshot) !== JSON.stringify(background.version.composition))) throw new ExecutionProfileUnavailableError();
    checkVersion(compositionSnapshot);
    const connectorCurrent = background?.current ?? await this.deps.connectorGovernance.bindings(actor, workspaceId, compositionSnapshot.connectorBindings);
    if (!connectorCurrent()) throw new ExecutionProfileUnavailableError();
    const kind = this.deps.protectedInputKind?.(compositionSnapshot);
    if ((kind === "monitoring") !== !!background?.monitoring || (kind === "investigation") !== (investigation !== undefined) || (kind === "knowledgeQuestion") !== (knowledgeQuestion !== undefined) || (kind === "jiraTask") !== (jiraTask !== undefined) ||
        (kind === "repositoryQuestion") !== (repositoryQuestion !== undefined)) {
      throw new PlatformInvalidInputError("Protected input must match the selected graph");
    }
    const finalProof = await withSkillReadProof(await this.requireExecution(actor, workspaceId, resource),
      this.deps.authorisation, this.deps.compositions, actor, workspaceId, compositionSnapshot.skills);
    const now = this.deps.clock.now();
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid execution clock");
    const createdAt = now.toISOString();
    const effectiveLimits = background?.task ? this.taskExecutionLimits(compositionSnapshot, background.task.requestedBudgets) :
      effectiveExecutionLimits(compositionSnapshot.executionLimits, this.deps.executionCeilings);
    const execution = this.readRecord({
      id: background?.executionId ?? this.deps.ids.next("execution") + (protectedInput === undefined ? "" : "-g" + simulationGeneration),
      ...(background && { trigger: background.origin }),
      organisationId: actor.organisationId,
      workspaceId,
      principalId: actor.principalId,
      agentProfileId,
      compositionSnapshot,
      status: "queued",
      createdAt,
      queuedAt: createdAt,
      startedAt: null,
      updatedAt: createdAt,
      completedAt: null,
      cancellationRequestedAt: null,
      effectiveLimits,
      budget: executionBudgetSnapshot(effectiveLimits, [], 0),
      workerAttempts: 0,
      correlationId: background?.origin.occurrenceId ?? this.deps.ids.next("correlation"),
      simulationGeneration,
      terminalOutcome: null,
      revision: 1
    });

    const created = await this.deps.repository.create(execution, time => {
      const permitted = connectorCurrent() && (admit?.() ?? true) && this.deps.simulationGeneration() === simulationGeneration &&
      this.deps.compositions.profileRevision?.(agentProfileId) === profileRevision &&
      compositionSnapshot.skills.every(s => this.deps.compositions.skillAvailable?.(s) !== false) &&
      this.deps.compositions.selection?.(agentProfileId,actor.principalId).revision === selection?.revision &&
      this.deps.authorisationCurrent(initialProof,time) && this.deps.authorisationCurrent(finalProof,time);
      return this.validSession(session,time) && permitted;
    }, idempotencyKey, inputJson);
    if (created === "input_conflict") throw new ExecutionConflictError("Execution start key is already in use");
    if (created === "stale_authorisation") {
      if (background) throw new ExecutionProfileUnavailableError();
      throw new ExecutionConflictError("Execution access changed; retry the request");
    }
    if (created === "duplicate") throw new ExecutionConflictError("Execution identifier already exists");
    if (typeof created === "object") {
      const existing = this.readRecord(created.existing);
      if (existing.agentProfileId !== agentProfileId || this.deps.protectedInputKind?.(existing.compositionSnapshot) !== kind) throw new ExecutionConflictError("Execution start key is already in use");
      checkVersion(existing.compositionSnapshot);
      if (existing.status === "queued") await this.publish(existing);
      return existing;
    }
    await this.deps.audit.record({
      organisationId: execution.organisationId,
      workspaceId,
      actorId: actor.principalId,
      action: "execution:create",
      resourceType: "execution",
      resourceId: execution.id,
      outcome: "success",
      requestId: actor.requestId,
      metadata: { executionStatus: "queued", correlationId: execution.correlationId,
        ...(admissionDecision === "instruction-like" && { reasonCode: "UNTRUSTED_INSTRUCTION_FLAGGED" }) }
    });
    await this.publish(execution);
    return execution;
  }

  async get(actor: RequestActor, workspaceId: string, executionId: string): Promise<ExecutionRecord> {
    const execution = await this.deps.repository.findById(executionId);
    if (!execution || execution.workspaceId !== workspaceId || execution.organisationId !== actor.organisationId ||
        execution.simulationGeneration !== this.deps.simulationGeneration()) {
      throw new ExecutionNotFoundError();
    }
    const resource = { id: execution.agentProfileId, workspaceId, type: "agent" as const };
    const request = { ...actor, workspaceId, action: "agent:read" as const, resource };
    const initial = await this.deps.authorisation.evaluateWithValidity(request);
    if (!initial.decision.allowed) throw new ExecutionNotFoundError();
    const current = await this.deps.repository.findById(executionId);
    if (!current || current.workspaceId !== workspaceId || current.organisationId !== actor.organisationId ||
        current.agentProfileId !== execution.agentProfileId || current.simulationGeneration !== execution.simulationGeneration ||
        current.simulationGeneration !== this.deps.simulationGeneration()) {
      throw new ExecutionNotFoundError();
    }
    const final = await this.deps.authorisation.evaluateWithValidity(request);
    if (!final.decision.allowed) throw new ExecutionNotFoundError();
    if (initial.revision !== final.revision) throw new ExecutionConflictError("Access changed; retry the request");
    const now = this.deps.clock.now().getTime();
    if (current.simulationGeneration !== this.deps.simulationGeneration() || !this.deps.authorisationCurrent(final, now)) {
      throw new ExecutionNotFoundError();
    }
    return this.readRecord(current);
  }

  summary(record:ExecutionRecord) {
    const kind = this.deps.protectedInputKind?.(record.compositionSnapshot);
    if (!kind) throw new ExecutionNotFoundError();
    const {id,agentProfileId,simulationGeneration,status,revision,createdAt,startedAt,completedAt,cancellationRequestedAt,workerAttempts,budget} = record;
    return {id,agentProfileId,simulationGeneration,status,revision,createdAt,startedAt,completedAt,cancellationRequestedAt,workerAttempts,budget,
      kind, profileVersion: record.compositionSnapshot.agentProfileVersion,
      failureCode:record.terminalOutcome?.status==="failed" ? record.terminalOutcome.code : null};
  }

  async history(actor:RequestActor,workspaceId:string,after?:string,session:()=>boolean=()=>true) {
    return (await this.historyDisclosure(actor,workspaceId,after,session)).data;
  }

  async historyDisclosure(actor: RequestActor, workspaceId: string, after: string | undefined, session: () => boolean) {
    const records = (await this.list(actor,workspaceId)).filter(row=>row.principalId===actor.principalId &&
      row.simulationGeneration === this.deps.simulationGeneration() && this.deps.protectedInputKind?.(row.compositionSnapshot)).reverse();
    const offset = after ? records.findIndex(r=>r.id===after)+1 : 0;
    if(after && !offset) throw new ExecutionConflictError("History changed. Reload the first page.");
    const batch=records.slice(offset,offset+25);
    const proofs=await Promise.all(batch.map(r=>this.deps.authorisation.evaluateWithValidity({...actor,workspaceId,
      action:"agent:read",resource:{id:r.agentProfileId,workspaceId,type:"agent"}})));
    const current = () => {
      const time = this.deps.clock.now().getTime();
      return session() && batch.every((r,i) => r.simulationGeneration === this.deps.simulationGeneration() &&
        proofs[i]?.decision.allowed && this.deps.authorisationCurrent(proofs[i]!,time));
    };
    if (!current()) throw new ExecutionNotFoundError();
    const runs = batch.map(r=>this.summary(r));
    return { current, data: {runs,next:offset+runs.length < records.length ? runs.at(-1)!.id : null} };
  }

  async owned(actor:RequestActor,ws:string,id:string) {
    const execution = await this.get(actor,ws,id);
    if(execution.principalId!==actor.principalId || !this.deps.protectedInputKind?.(execution.compositionSnapshot)) throw new ExecutionNotFoundError();
    return execution;
  }

  private async contentGuard(actor:RequestActor,execution:ExecutionRecord) {
    await this.refreshProtected(execution);
    const workspaceId=execution.workspaceId, resource={id:execution.agentProfileId,workspaceId,type:"agent" as const};
    const read=await this.deps.authorisation.evaluateWithValidity({...actor,workspaceId,action:"agent:read",resource});
    const execute=await this.deps.authorisation.evaluateWithValidity({...actor,workspaceId,action:"agent:execute",resource});
    const skills=await this.disclosureProof(execute,actor,execution);
    return (time=this.deps.clock.now().getTime()) => read.decision.allowed && execute.decision.allowed &&
      this.deps.simulationGeneration()===execution.simulationGeneration && this.deps.authorisationCurrent(read,time) &&
      this.skillAccessCurrent(execution,skills,time) && this.deps.protectedContentCurrent(execution,time);
  }

  private async prepareTrace(actor: RequestActor, ws: string, id: string, after: string | undefined,
    session: () => boolean, captureLedger = false) {
    const owned = await this.owned(actor, ws, id);
    const e = this.deps.repository.observe(owned, 0, session)?.record;
    if (!e) throw new ExecutionNotFoundError();
    const traceId = executionTraceId(e);
    const sequence = after === undefined ? 0 : Number(after.slice(after.lastIndexOf("/") + 1));
    if (after !== undefined && (!Number.isSafeInteger(sequence) || sequence < 1 || after !== traceId + "/" + sequence)) {
      throw new PlatformInvalidInputError("Invalid execution trace cursor");
    }
    // Freeze the eligible window before capturing current proofs for its tool dependencies.
    const window = this.deps.traces?.page(e, sequence);
    if (!window) throw new ExecutionConflictError("Trace page unavailable");
    const ledger = captureLedger ? this.deps.trajectoryLedger?.(e) : undefined;
    const operations = ledger && this.deps.evaluationOperations?.(e, ledger);
    if (!window.authoritiesComplete) throw new ExecutionNotFoundError();
    const bindings = await this.deps.connectorGovernance.bindings(actor, ws, e.compositionSnapshot.connectorBindings);
    const content = await this.contentGuard(actor, e);
    let tools;
    try { tools = await this.deps.traceAuthority?.(e, window); } catch { throw new ExecutionNotFoundError(); }
    const current = () => {
      const time = this.deps.clock.now().getTime();
      try { return session() && content(time) && bindings() && tools?.(time) === true; }
      catch { return false; }
    };
    if (!current()) throw new ExecutionNotFoundError();
    return { e, traceId, window, ledger, operations, current };
  }

  async artifactInvestigation(actor: RequestActor, ws: string, id: string, session: () => boolean) {
    const result = await this.resultDisclosure(actor, ws, id, "investigation", session);
    const { e, current, window } = await this.prepareTrace(actor, ws, id, undefined, session);
    const original = canonicalJson(result.data);
    const eligible = () => {
      const retained = this.deps.repository.protectedResult(e, time => session() && current() && result.current(time));
      return retained !== null && canonicalJson(retained) === original;
    };
    if (!eligible()) throw new ExecutionNotFoundError();
    return { record: e, content: result.data, authorities: window.authorities, current: eligible };
  }

  async trajectoryDisclosure(actor: RequestActor, ws: string, id: string, session: () => boolean) {
    return (await this.prepareTrace(actor, ws, id, undefined, session)).current;
  }

  private traceCompleteness(window: import("@agentcontext/domain/execution").TraceWindow, e: ExecutionRecord): import("@agentcontext/domain").EvaluationWindow["completeness"] {
    return !window.available ? "unavailable" : window.floor > 0 ? "truncated" : window.lost ? "partial" :
      e.terminalOutcome ? "retained" : "in-progress";
  }

  async tracePage(actor: RequestActor, ws: string, id: string, after: string | undefined, session: () => boolean) {
    const { e, traceId, window, current } = await this.prepareTrace(actor, ws, id, after, session);
    const { retainedCounts, floor, head, next, waitingMs } = window;
    const events = disclosedTraceEvents(window.events);
    const pinned = e.compositionSnapshot;
    return { current, data: { traceId, executionId: e.id, organisationId: e.organisationId, workspaceId: ws,
      generation: e.simulationGeneration, principalId: e.principalId, correlationId: e.correlationId,
      profile: { id: e.agentProfileId, version: pinned.agentProfileVersion }, profileVersionId: pinned.agentProfileVersionId,
      graph: pinned.graph, providerId: pinned.modelConfiguration.providerId, modelId: pinned.modelConfiguration.modelId,
      status: e.status, budget: e.budget, events, retainedCounts, head, floor, next, waitingMs,
      completeness: this.traceCompleteness(window, e) } };
  }

  /** Trusted process-local capability. Each detached page is disclosed only under fresh requester authority. */
  async captureTrajectory(actor: RequestActor, ws: string, id: string, session: () => boolean) {
    const captured = await this.prepareTrace(actor, ws, id, undefined, session, true);
    const { e, traceId, window, ledger } = captured;
    if (!ledger || !captured.current()) throw new ExecutionNotFoundError();
    const { head, floor } = window;
    const snapshotId = traceId + "/" + this.deps.ids.next("trajectory") + "/" + head;
    const header = { snapshotId, traceId, organisationId: e.organisationId, workspaceId: ws, generation: e.simulationGeneration,
      executionId: id, head, floor, available: window.available, observationLoss: window.lost, completeness: this.traceCompleteness(window, e),
      status: e.status, revision: e.revision, completedAt: e.completedAt, terminalStatus: e.terminalOutcome?.status ?? null,
      failureCode: e.terminalOutcome?.status === "failed" ? e.terminalOutcome.code : null,
      budget: e.budget, retainedCounts: window.retainedCounts, ledger };
    return { current: captured.current, operations: () => {
      if (!captured.current()) throw new ExecutionNotFoundError();
      return structuredClone(captured.operations);
    }, read: async (cursor?: string) => {
      const after = cursor === undefined ? floor : Number(cursor.slice(cursor.lastIndexOf("/") + 1));
      if (cursor !== undefined && (cursor !== snapshotId + "/" + after || !Number.isSafeInteger(after) ||
          after <= floor || after >= head || (after - floor) % traceLimits.page !== 0)) {
        throw new PlatformInvalidInputError("Invalid trajectory continuation");
      }
      const prepared = await this.prepareTrace(actor, ws, id, after ? traceId + "/" + after : undefined, session);
      if (prepared.traceId !== traceId) throw new ExecutionNotFoundError();
      const page = prepared.window;
      const events = page.events.filter(event => event.sequence <= head);
      if (page.head < head || page.floor > after || events.length !== Math.min(traceLimits.page, head - after) ||
          events.some((event, i) => event.sequence !== after + i + 1)) {
        throw new ExecutionConflictError("Captured trajectory range is unavailable");
      }
      const last = after + events.length;
      return () => {
        if (!prepared.current()) throw new ExecutionNotFoundError();
        return structuredClone({ header, events: disclosedTraceEvents(events), next: last < head ? snapshotId + "/" + last : null });
      };
    } };
  }

  async question(actor:RequestActor,ws:string,id:string,session:()=>boolean) {
    const execution=await this.owned(actor,ws,id), current=await this.contentGuard(actor,execution);
    const value=this.deps.repository.protectedQuestion(execution,time=>session() && current(time));
    if(!value || !safeContent(value, guardrailLimits.admissionBytes)) throw new ExecutionNotFoundError();
    return value;
  }

  /** A failed or cancelled run can disclose its terminal status under the same proofs as its summary. */
  async unsuccessfulStatusGuard(actor: RequestActor, execution: ExecutionRecord, session: () => boolean) {
    const owned = await this.owned(actor, execution.workspaceId, execution.id);
    const current = await this.contentGuard(actor, owned);
    return () => {
      const record = this.deps.repository.observe(owned, 0, time => session() && current(time))?.record;
      return !!record && (record.status === "failed" || record.status === "cancelled") &&
        record.status === execution.status && record.terminalOutcome?.status === record.status &&
        record.completedAt === execution.completedAt;
    };
  }

  /** Capture proofs asynchronously. The transport invokes read synchronously at its send boundary. */
  async observation(actor:RequestActor,ws:string,id:string,after:string|undefined,session:()=>boolean,
    matches?: (record: ExecutionRecord) => boolean) {
    const execution=await this.owned(actor,ws,id);
    if (execution.id !== id || (matches && !matches(execution))) throw new ExecutionNotFoundError();
    const sequence=after===undefined ? 0 : cursorSequence(after,id,execution.simulationGeneration);
    if(sequence===null) throw new PlatformInvalidInputError("Invalid execution cursor");
    const current=await this.contentGuard(actor,execution);
    return () => {
      const observation=this.deps.repository.observe(execution,sequence,time=>session() && current(time));
      if(!observation || observation.record.id !== id || (matches && !matches(observation.record))) throw new ExecutionNotFoundError();
      if(!observation.page) throw new ExecutionConflictError("Execution cursor unavailable. Reload the execution.");
      return {run:this.summary(observation.record),...observation.page};
    };
  }

  async getResult(actor: RequestActor, workspaceId: string, executionId: string, expected?: "investigation" | "knowledgeQuestion" | "jiraTask" | "monitoring" | "repositoryQuestion", session:()=>boolean=()=>true) {
    return (await this.resultDisclosure(actor,workspaceId,executionId,expected,session)).data;
  }

  async resultDisclosure(actor: RequestActor, workspaceId: string, executionId: string, expected?: "investigation" | "knowledgeQuestion" | "jiraTask" | "monitoring" | "repositoryQuestion", session:()=>boolean=()=>true) {
    const execution = await this.get(actor, workspaceId, executionId);
    if ((expected && this.deps.protectedInputKind?.(execution.compositionSnapshot) !== expected) || execution.principalId !== actor.principalId || execution.status !== "succeeded") throw new ExecutionNotFoundError();
    const current=await this.contentGuard(actor,execution);
    const value = this.deps.repository.protectedResult(execution,time=>session() && current(time));
    const input = this.deps.repository.protectedQuestion(execution, time => session() && current(time));
    const trusted = this.deps.trustedModelText(execution, input);
    if (!value || !trusted || !safeContent(value, guardrailLimits.checkpointBytes, trusted)) throw new ExecutionNotFoundError();
    return {data:value,current};
  }

  private async disclosureProof(base: AuthorisationWriteProof, actor: RequestActor, execution: ExecutionRecord) {
    try {
      return await withSkillReadProof(base, this.deps.authorisation, this.deps.compositions, actor, execution.workspaceId, execution.compositionSnapshot.skills);
    } catch (error) {
      if (error instanceof AuthorisationDeniedError || error instanceof AuthorisationStateChangedError || error instanceof InvalidCompositionError) throw new ExecutionNotFoundError();
      throw error;
    }
  }

  private skillAccessCurrent(execution: ExecutionRecord, proof: AuthorisationWriteProof, time?: number) {
    return this.deps.authorisationCurrent(proof,time) && execution.compositionSnapshot.skills.every(s=>this.deps.compositions.skillAvailable?.(s)!==false);
  }

  private async refreshProtected(execution: ExecutionRecord) {
    try { await this.deps.refreshContent?.(execution); } catch { throw new ExecutionNotFoundError(); }
  }

  async listCheckpoints(actor: RequestActor, workspaceId: string, executionId: string, namespace = ""):
    Promise<readonly ExecutionCheckpoint[]> {
    const execution = await this.get(actor, workspaceId, executionId);
    if (execution.principalId !== actor.principalId) throw new ExecutionNotFoundError();
    await this.refreshProtected(execution);
    const parsed = this.deps.codecs.checkpointNamespace.safeParse(namespace);
    if (!parsed.success) throw new PlatformInvalidInputError("Invalid checkpoint namespace");
    const history = await this.deps.repository.listCheckpoints({
      executionId, workspaceId, organisationId: execution.organisationId, simulationGeneration: execution.simulationGeneration
    }, parsed.data);
    const checkpoints = history.map((item) => {
      const decoded = this.deps.codecs.checkpoint.safeParse(item);
      if (!decoded.success) throw new Error("Invalid execution checkpoint");
      const checkpoint = decoded.data;
      if (!safeContent([checkpoint.state, checkpoint.pendingWrites], guardrailLimits.checkpointBytes)) throw new ExecutionNotFoundError();
      if (checkpoint.executionId !== executionId || checkpoint.threadId !== executionId || checkpoint.namespace !== parsed.data ||
          checkpoint.workspaceId !== workspaceId || checkpoint.organisationId !== execution.organisationId ||
          checkpoint.simulationGeneration !== execution.simulationGeneration) throw new ExecutionNotFoundError();
      return checkpoint;
    });
    const current = await this.deps.repository.findById(executionId);
    if (!current || current.id !== executionId || current.principalId !== actor.principalId ||
        current.workspaceId !== workspaceId || current.organisationId !== actor.organisationId ||
        current.agentProfileId !== execution.agentProfileId || current.simulationGeneration !== execution.simulationGeneration) {
      throw new ExecutionNotFoundError();
    }
    const access = await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "agent:read",
      resource: { type: "agent", id: execution.agentProfileId, workspaceId } });
    const execute = this.deps.protectedInputKind?.(execution.compositionSnapshot)
      ? await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "agent:execute",
        resource: { type: "agent", id: execution.agentProfileId, workspaceId } }) : undefined;
    const skillAccess = await this.disclosureProof(access, actor, execution);
    const currentAccess = (time = this.deps.clock.now().getTime()) => execution.simulationGeneration === this.deps.simulationGeneration() &&
      access.decision.allowed && (!execute || (execute.decision.allowed && this.deps.authorisationCurrent(execute, time))) &&
      this.skillAccessCurrent(execution, skillAccess, time) && this.deps.protectedContentCurrent(execution, time);
    if (!currentAccess()) throw new ExecutionNotFoundError();
    const trusted = this.deps.trustedModelText(execution, this.deps.repository.protectedQuestion(execution, currentAccess));
    if (!trusted || !checkpoints.every(cp => this.deps.safeCheckpointModelContent(cp, trusted)) || !currentAccess()) throw new ExecutionNotFoundError();
    return checkpoints;
  }

  async list(actor: RequestActor, workspaceId: string): Promise<readonly ExecutionRecord[]> {
    await this.deps.authorisation.requireResourceScope({ ...actor, workspaceId, action: "agent:read" });
    const executions = (await this.deps.repository.listByWorkspace(workspaceId))
      .filter((execution) => execution.organisationId === actor.organisationId && execution.workspaceId === workspaceId);
    const resources = executions.map((execution) => ({
      resource: { id: execution.agentProfileId, workspaceId, type: "agent" as const }
    }));
    const first = await this.deps.authorisation.evaluateResources({ ...actor, workspaceId, action: "agent:read" }, resources);
    const final = await this.deps.authorisation.evaluateResources({ ...actor, workspaceId, action: "agent:read" }, resources);
    if (first.revision !== final.revision) throw new ExecutionConflictError("Access changed; retry the request");
    return executions.filter((_execution, index) => final.decisions[index]?.allowed === true).map((execution) => this.readRecord(execution));
  }

  async cancel(actor: RequestActor, workspaceId: string, executionId: string, session?: ExecutionWriteGuard): Promise<ExecutionRecord> {
    const execution = await this.deps.repository.findById(executionId);
    if (!execution || execution.workspaceId !== workspaceId || execution.organisationId !== actor.organisationId) {
      throw new ExecutionNotFoundError();
    }
    return this.requestCancellation(execution, actor.principalId, actor.requestId, async () => {
      this.validSession(session);
      const resource = { id: execution.agentProfileId, workspaceId, type: "agent" as const };
      const proof = await this.requireExecution(actor, workspaceId, resource);
      return time => this.validSession(session, time) && this.deps.authorisationCurrent(proof, time);
    });
  }

  /** The task scheduler has already committed a cancellation intent for this exact occurrence. */
  cancelTaskExecution(execution: ExecutionRecord, current: () => boolean) {
    if (!execution.trigger || !current()) throw new ExecutionNotFoundError();
    return this.requestCancellation(execution, execution.principalId, execution.correlationId, () => current);
  }

  private async requestCancellation(execution: ExecutionRecord, actorId: string, requestId: string,
    prepare: () => ExecutionWriteGuard | Promise<ExecutionWriteGuard>): Promise<ExecutionRecord> {
    const { id: executionId, workspaceId, organisationId } = execution;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await prepare();
      const now = this.deps.clock.now();
      if (!Number.isFinite(now.getTime())) throw new Error("Invalid execution clock");
      const simulationGeneration = execution.simulationGeneration;
      const result = await this.deps.repository.requestCancellation({
        executionId, simulationGeneration,
        expectedRevision: execution.revision, requestedAt: now.toISOString(),
        authorise: (commitTime) => current(commitTime) && this.deps.simulationGeneration() === simulationGeneration
      });
      assertTerminalInvocationClassification(result);
      if (result.status === "updated" || result.status === "unchanged") {
        if (result.execution.status === "cancelled" ||
            (result.execution.status === "running" && result.execution.cancellationRequestedAt !== null)) {
          this.deps.cancellations.request(executionId);
        }
        if (result.status === "updated") {
          await this.deps.audit.record({
            organisationId: result.execution.organisationId,
            workspaceId,
            actorId,
            action: "execution:cancel",
            resourceType: "execution",
            resourceId: executionId,
            outcome: "success",
            requestId,
            metadata: {
              executionStatus: result.execution.status,
              correlationId: result.execution.correlationId
            }
          });
        }
        return this.readRecord(result.execution);
      }
      if (result.status === "stale") {
        const latest = await this.deps.repository.findById(executionId);
        if (!latest || latest.workspaceId !== workspaceId || latest.organisationId !== organisationId ||
            latest.simulationGeneration !== simulationGeneration) {
          throw new ExecutionNotFoundError();
        }
        execution = latest;
        continue;
      }
      if (result.status === "not_found") throw new ExecutionNotFoundError();
      if (result.status === "wrong_generation") throw new ExecutionConflictError("Runtime was reset");
      throw new ExecutionConflictError();
    }
    throw new ExecutionConflictError();
  }

  async recoverQueued(): Promise<number> {
    const generation = this.deps.simulationGeneration();
    const recoverable = await this.deps.repository.listRecoverable(generation);
    for (const execution of recoverable) await this.publish(execution);
    return recoverable.length;
  }

  private async publish(execution: ExecutionRecord): Promise<void> {
    try {
      await this.deps.queue.enqueue({ executionId: execution.id, simulationGeneration: execution.simulationGeneration });
    } catch {
      throw new ExecutionDispatchError(execution.id);
    }
  }

  private async requireExecution(
    actor: RequestActor,
    workspaceId: string,
    resource: { id: string; workspaceId: string; type: "agent" }
  ) {
    return this.deps.authorisation.requireForWrite({
      ...actor, workspaceId, action: "agent:execute", resource
    });
  }

  private readRecord(value: unknown): ExecutionRecord {
    const parsed = this.deps.codecs.record.safeParse(value);
    if (!parsed.success) throw new Error("Invalid execution record");
    const record = parsed.data;
    if (record.terminalOutcome?.status === "succeeded" && inspectText(record.terminalOutcome.summary) === "sensitive") {
      return { ...record, terminalOutcome: { status: "succeeded", summary: "Execution summary withheld." } };
    }
    // Legacy generic graphs could put model text in publicly readable lifecycle summaries.
    // Preserve the immutable record and expose only a status message on this metadata surface.
    if (record.terminalOutcome?.status === "succeeded" && record.compositionSnapshot.skills.length &&
        !this.deps.protectedInputKind?.(record.compositionSnapshot) &&
        record.terminalOutcome.summary !== "Execution completed with protected tool evidence.") {
      return { ...record, terminalOutcome: { status: "succeeded", summary: "Execution completed using protected skill instructions." } };
    }
    return record;
  }
}
