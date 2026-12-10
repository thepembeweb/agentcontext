import { canChangeTask, canonicalJson, nextTriggerDue, occurrenceExecutionId, occurrenceKey, taskOccurrenceRunId, taskLimits, taskTriggerId, taskVersionId, triggerLimits, type TaskEvaluation,
  type AgentTaskConfiguration, type ModelJson, type TaskSource, type TriggerDefinition, type TriggerInput, type TriggerOccurrence } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { Clock, IdGenerator, TriggerRepository, TriggerState } from "@agentcontext/ports";
import type { ExecutionQueue, ExecutionRepository } from "@agentcontext/ports/execution";
import type { AuditService, AuditInput } from "./audit";
import { ExecutionProfileUnavailableError, ExecutionService } from "./execution-service";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import { InvalidCompositionError } from "./agent-composition";
import { TriggerAuthority, triggerUnavailable } from "./trigger-authority";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";
import { monitors, validateTaskMonitoring, type TaskMonitoring } from "./task-monitoring";

const conflict = () => new PlatformConflictError("Trigger changed or capacity reached");
type Caller = () => boolean;
type Mutation = "pause" | "resume" | "cancel" | "version";
export type TaskPrecondition = { generation: number; expectedRevision: number; expectedVersionId: string };
type TaskChange = { id: string; expectedVersionId: string; configuration?: AgentTaskConfiguration };
type LockMode = "mutation" | "maintenance" | "occurrence";
type Dependencies = { repo: TriggerRepository; auth: TriggerAuthority; executions: ExecutionRepository; service: ExecutionService;
  queue: ExecutionQueue; clock: Clock; ids: IdGenerator; audit: AuditService; generation: number; current(): boolean;
  monitoring: TaskMonitoring; destinationGuard(actor: RequestActor, ws: string, configuration: AgentTaskConfiguration): Caller;
  dueReports(triggerId: string, version: number, now: number, owned: Caller): Promise<number>;
  scoutVersion(triggerId: string, triggerVersion?: number): { scoutId: string; scoutVersion: number } | undefined;
  observeDispatch(execution: ExecutionRecord, auditId: string): void; wake(): void };
const projected = (row: TriggerState) => ({ ...row.definition, input: row.versions.at(-1)!.input });
const actorOf = (t: TriggerDefinition, requestId: string): RequestActor => ({ organisationId: t.organisationId, principalId: t.principalId, requestId });
const runId = (o: TriggerOccurrence) => occurrenceExecutionId(o.id);
const taskRunId = (o: TriggerOccurrence) => taskOccurrenceRunId(o.id);
const sameConfiguration = (a: AgentTaskConfiguration, b: AgentTaskConfiguration) =>
  canonicalJson(JSON.parse(JSON.stringify(a)) as ModelJson) === canonicalJson(JSON.parse(JSON.stringify(b)) as ModelJson);
const retryDelayMs = 1000;
export function firstTriggerDue(input: TriggerInput, now: number) {
    const period = (input.monitoring?.periodSeconds ?? 60) * 1000;
    const anchor = input.monitoring && input.schedule.kind === "interval" ? Math.floor(now / period) * period : now;
    const due = nextTriggerDue(input.schedule, now, anchor);
    if (input.monitoring && due && Date.parse(due) % period !== 0) throw new PlatformInvalidInputError("Monitoring due time must align with the metric period");
    if (input.schedule.kind === "once" && !due) throw new PlatformInvalidInputError("One-time triggers require a future instant");
    return due;
  }

export class TriggerService {
  private readonly owners = new Map<string, { mode: LockMode }>();
  private readonly retryAt = new Map<string, number>();
  private lastBatchEnd: string | undefined;
  constructor(private readonly d: Dependencies) {}
  private now() { return this.d.clock.now(); }
  private acquire(id: string, mode: LockMode = "mutation", fenceOccurrence = false) {
    const held = this.owners.get(id);
    if (held && !(mode === "mutation" && (held.mode === "maintenance" || (fenceOccurrence && held.mode === "occurrence")))) return null;
    const owner = { mode };
    this.owners.set(id, owner);
    return { owner, current: () => this.owners.get(id) === owner && this.d.current(),
      release: () => { if (this.owners.get(id) === owner) this.owners.delete(id); } };
  }
  private owned(actor: RequestActor, ws: string, id: string) {
    const row = this.d.repo.get(id), t = row?.definition;
    if (!row || !t || t.workspaceId !== ws || t.organisationId !== actor.organisationId || t.ownerId !== actor.principalId ||
        t.generation !== this.d.generation || !this.d.current()) throw triggerUnavailable();
    return row;
  }
  private async save(row: TriggerState, action: AuditInput["action"], requestId: string, current: Caller, correlationId?: string,
    occurrence?: TriggerOccurrence, executionStatus?: ExecutionRecord["status"], evaluation?: TaskEvaluation) {
    const t = row.definition, expected = t.revision++;
    t.updatedAt = this.now().toISOString();
    const lifecycle = action === "trigger:version" || action === "trigger:resume" || action === "trigger:create";
    if (action !== "trigger:due" && (row.scheduleHistory || (lifecycle && row.versions.at(-1)?.input.monitoring))) {
      const history = row.scheduleHistory ??= { phases: [], knownFrom: t.updatedAt };
      const phase = history.phases.at(-1);
      if (phase && phase.closedAt === null && (lifecycle || t.status !== "active")) phase.closedAt = t.updatedAt;
      if (lifecycle && t.status === "active" && t.nextDue && row.versions.at(-1)?.input.monitoring) {
        if (history.phases.length >= triggerLimits.occurrences) history.knownFrom = history.phases.shift()!.closedAt!;
        history.phases.push({ version: t.version, firstDue: t.nextDue, closedAt: null });
      }
    }
    const task = row.task;
    const event = this.d.audit.createEvent({ organisationId: t.organisationId, requestId, workspaceId: t.workspaceId, actorId: t.ownerId,
      action: task && action.startsWith("trigger:") ? ("task:" + action.slice(8)) as AuditInput["action"] : action,
      resourceType: task ? "task" : "trigger", resourceId: task?.id ?? t.id,
      outcome: action === "trigger:blocked" ? "denied" : "success",
      metadata: { revisionId: task ? taskVersionId(task.id, occurrence?.version ?? t.version) : String(t.version), ...(correlationId && { correlationId }),
        ...(executionStatus && { executionStatus }),
        ...(evaluation && { conditionVerdict: evaluation.verdict, conditionTransition: evaluation.transition,
          ...(evaluation.episodeId && { conditionEpisodeId: evaluation.episodeId }),
          ...(evaluation.notificationId && { notificationId: evaluation.notificationId }) }),
        ...(task && { triggerId: t.id, taskGeneration: t.generation, taskRevision: t.revision, taskStatus: task.draft ? "draft" : t.status,
          ...(occurrence && { occurrenceId: occurrence.id, taskRunId: taskRunId(occurrence),
            ...(occurrence.executionId && { executionId: occurrence.executionId }) }) }),
        ...((t.reason || task?.unfulfilled || (task && occurrence?.reason)) &&
          { reasonCode: t.reason ?? occurrence?.reason ?? "ONE_TIME_UNFULFILLED" }),
        ...(evaluation && !t.reason && !task?.unfulfilled && !occurrence?.reason && { reasonCode: evaluation.reason }) } });
    if (!await this.d.repo.commit(row, expected, event, () => this.d.current() && current())) throw conflict();
    return event;
  }
  private scheduleCurrent({ schedule }: TriggerInput) {
    return schedule.kind !== "once" || Date.parse(schedule.at) > this.now().getTime();
  }
  async create(actor: RequestActor, ws: string, input: TriggerInput, caller: Caller, generation = this.d.generation) {
    if (generation !== this.d.generation) throw conflict();
    const pin = await this.d.auth.prepare(actor, ws, input, 1);
    this.d.service.validateTriggerInput(input);
    const now = this.now().toISOString();
    const row: TriggerState = { definition: { id: this.d.ids.next("trigger") + "-g" + this.d.generation, workspaceId: ws,
      organisationId: actor.organisationId, ownerId: actor.principalId, principalId: actor.principalId, generation: this.d.generation,
      version: 1, revision: 0, status: "active", reason: null, createdAt: now, updatedAt: now, lastOccurrence: null, nextDue: firstTriggerDue(input, this.now().getTime()) },
      versions: [pin.version], occurrences: [] };
    await this.save(row, "trigger:create", actor.requestId, () => caller() && pin.current() && this.scheduleCurrent(pin.version.input));
    this.d.wake();
    return { data: projected(row), current: () => caller() && pin.current() };
  }
  async createForTask(actor: RequestActor, ws: string, configuration: AgentTaskConfiguration, operationId: string,
    generation: number, activate: boolean, caller: Caller) {
    if (generation !== this.d.generation || !this.d.current()) throw conflict();
    this.d.service.validateTaskInput(configuration.trigger, configuration.instructions);
    const actorTasks = () => this.d.repo.taskSummaries().filter(r => r.definition.organisationId === actor.organisationId && r.definition.generation === generation);
    const previous = () => {
      const match = actorTasks().find(r => r.definition.workspaceId === ws &&
        r.definition.ownerId === actor.principalId && r.creationKey === operationId);
      return match ? this.d.repo.task(match.id) : null;
    };
    const recover = (row: TriggerState) => {
      if (row.task!.activatedOnCreate !== activate || !sameConfiguration(row.task!.versions[0]!.configuration, configuration)) throw conflict();
      this.d.wake();
      return row;
    };
    const existing = previous();
    if (existing) return recover(existing);
    const input = configuration.trigger;
    const pin = await this.d.auth.prepare(actor, ws, input, 1, true);
    validateTaskMonitoring(configuration, pin.version, this.now().getTime());
    const destination = this.d.destinationGuard(actor, ws, configuration);
    const now = this.now().toISOString();
    const id = this.d.ids.next("task") + "-g" + generation;
    const nextDue = firstTriggerDue(input, Date.parse(now));
    const row: TriggerState = { definition: {
      id: taskTriggerId(id), workspaceId: ws, organisationId: actor.organisationId, ownerId: actor.principalId, principalId: actor.principalId,
      generation, version: 1, revision: 0, status: activate ? "active" : "paused", reason: null, createdAt: now, updatedAt: now,
      lastOccurrence: null, nextDue: activate ? nextDue : null
    }, versions: [pin.version], occurrences: [], task: {
      id, creationKey: operationId, activatedOnCreate: activate, draft: !activate, unfulfilled: false,
      versions: [{ configuration, createdAt: now }], runs: [], cancelling: [], settled: []
    } };
    let quotaReached = false;
    try {
      await this.save(row, "task:create", actor.requestId, () => {
        const rows = actorTasks();
        if (!caller() || !pin.current() || !destination() || !this.scheduleCurrent(input) ||
            rows.some(r => r.definition.workspaceId === ws && r.definition.ownerId === actor.principalId && r.creationKey === operationId)) return false;
        quotaReached = rows.length >= taskLimits.perOrganisation || rows.filter(r => r.definition.ownerId === actor.principalId).length >= taskLimits.perOwner;
        return !quotaReached;
      });
    } catch (error) {
      const committed = previous();
      if (committed) return recover(committed);
      if (quotaReached && caller()) await this.d.audit.record({ ...actor, actorId: actor.principalId, workspaceId: ws,
        action: "task:deny", resourceType: "task", resourceId: null, outcome: "denied", metadata: { reasonCode: "TASK_CAPACITY" } });
      throw error;
    }
    this.d.wake();
    return row;
  }
  async inspect(actor: RequestActor, ws: string, id: string, caller: Caller) {
    const row = this.owned(actor, ws, id);
    if (row.task) throw triggerUnavailable();
    const v = row.versions.at(-1)!;
    const access = await this.d.auth.access(actor, ws, v.input.agentProfileId);
    if (!access() || !caller()) throw triggerUnavailable();
    const pin = await this.d.auth.prepare(actor, ws, v.input, v.version).catch(() => null);
    const current = () => caller() && access() && (pin?.current() ?? true) && this.d.repo.get(id)?.definition.revision === row.definition.revision;
    if (!pin) {
      const { id, revision, version, generation, status, reason } = row.definition;
      return { data: { id, revision, version, generation, status, reason, input: null }, current };
    }
    if (!current()) throw triggerUnavailable();
    const scoutVersion = v.input.monitoring ? this.d.scoutVersion(id)?.scoutVersion ?? 0 : undefined;
    return { data: { ...projected(row), ...(scoutVersion !== undefined && { scoutVersion, scoutConfigured: !!this.d.scoutVersion(id, v.version) }) },
      current: () => current() && (scoutVersion === undefined || (this.d.scoutVersion(id)?.scoutVersion ?? 0) === scoutVersion) };
  }
  async list(actor: RequestActor, ws: string, caller: Caller) {
    const access = await this.d.auth.access(actor, ws);
    if (!access()) throw triggerUnavailable();
    const found: Awaited<ReturnType<TriggerService["inspect"]>>[] = [];
    for (const t of this.d.repo.all()) {
      if (t.ownerId !== actor.principalId || t.workspaceId !== ws || t.organisationId !== actor.organisationId) continue;
      try { found.push(await this.inspect(actor, ws, t.id, caller)); } catch { continue; }
    }
    return { data: found.map(r => r.data), current: () => caller() && access() && found.every(r => r.current()) };
  }
  async options(actor: RequestActor, ws: string) {
    const result = await this.d.auth.options(actor, ws);
    return { data: { generation: this.d.generation, choices: result.data.map(({ region: _region, connectorId: _connector, ...choice }) => choice) },
      current: result.current };
  }
  async history(actor: RequestActor, ws: string, id: string, caller: Caller) {
    const inspected = await this.inspect(actor, ws, id, caller);
    if (!inspected.data.input) throw triggerUnavailable();
    const state = this.owned(actor, ws, id);
    const rows = state.occurrences;
    const guards = [inspected.current];
    const visible = new Set([state.definition.version]);
    for (const v of state.versions.slice(0, -1)) {
      try {
        const pin = await this.d.auth.prepare(actor, ws, v.input, v.version);
        visible.add(v.version); guards.push(pin.current);
      } catch { continue; }
    }
    const data = [];
    for (const { key: _key, ...o } of rows) {
      if (!visible.has(o.version)) continue;
      if (o.executionId) {
        try {
          const read = await this.d.service.observation(actor, ws, o.executionId, undefined, caller);
          read();
          guards.push(() => { try { read(); return true; } catch { return false; } });
        } catch { o.executionId = null; }
      }
      data.push(o);
    }
    return { data, current: () => guards.every(g => g()) };
  }
  async change(actor: RequestActor, ws: string, id: string, command: Mutation, expected: number, generation: number, caller: Caller, input?: TriggerInput) {
    if (this.owned(actor, ws, id).task) throw triggerUnavailable();
    const lock = this.acquire(id);
    if (!lock) throw conflict();
    try { await this.changeLocked(actor, ws, id, command, expected, generation, () => caller() && lock.current(), input); }
    finally { lock.release(); }
  }
  async changeForTask(actor: RequestActor, ws: string, taskId: string, command: Mutation, expected: TaskPrecondition,
    caller: Caller, configuration?: AgentTaskConfiguration) {
    const id = taskTriggerId(taskId);
    const row = this.owned(actor, ws, id);
    if (row.task?.id !== taskId) throw triggerUnavailable();
    if (row.definition.revision !== expected.expectedRevision || row.definition.generation !== expected.generation ||
        taskVersionId(taskId, row.definition.version) !== expected.expectedVersionId) throw conflict();
    const lock = this.acquire(id, "mutation", command === "pause" || command === "cancel");
    if (!lock) throw conflict();
    try {
      await this.changeLocked(actor, ws, id, command, expected.expectedRevision, expected.generation, () => caller() && lock.current(),
        configuration?.trigger, { id: taskId, expectedVersionId: expected.expectedVersionId, ...(configuration && { configuration }) });
    } finally { lock.release(); this.d.wake(); }
  }
  private async changeLocked(actor: RequestActor, ws: string, id: string, command: Mutation, expected: number, generation: number,
    caller: Caller, input?: TriggerInput, taskChange?: TaskChange) {
    const row = this.owned(actor, ws, id), t = row.definition, previous = row.versions.at(-1)!;
    const task = row.task;
    if (task?.id !== taskChange?.id || (task && (taskChange!.expectedVersionId !== taskVersionId(task.id, t.version) ||
        !canChangeTask(task.draft ? "draft" : t.status, command)))) throw conflict();
    if (task && command === "resume" && t.reason === "HISTORY_FULL") throw conflict();
    if (generation !== t.generation || t.revision !== expected || t.status === "completed" || t.status === "cancelled" ||
        (command === "pause" && t.status !== "active") || (command === "resume" && !["paused", "blocked"].includes(t.status))) throw conflict();
    const stops = command === "pause" || command === "cancel";
    const access = await this.d.auth.access(actor, ws, task && (stops || command === "version") ? undefined : previous.input.agentProfileId);
    if (!access()) throw triggerUnavailable();
    if (command === "version" && !input) throw new PlatformInvalidInputError("A configuration version requires reviewed input");
    const pin = command === "version" || command === "resume" ? await this.d.auth.prepare(actor, ws, command === "version" ? input! : previous.input,
      command === "version" ? t.version + 1 : t.version, !!task) : undefined;
    let destination = () => true;
    if (pin) {
      const configuration = taskChange?.configuration ?? task?.versions[pin.version.version - 1]?.configuration;
      if (configuration) {
        this.d.service.validateTaskInput(pin.version.input, configuration.instructions);
        validateTaskMonitoring(configuration, pin.version, this.now().getTime());
        destination = this.d.destinationGuard(actor, ws, configuration);
      }
      else this.d.service.validateTriggerInput(pin.version.input);
    }
    if (task && command === "resume" && JSON.stringify(pin?.version) !== JSON.stringify(previous)) throw triggerUnavailable();
    if (command === "resume" && !this.scheduleCurrent(previous.input)) {
      throw new PlatformConflictError("One-time schedule has passed. Save a future schedule before resuming.");
    }
    const nextDue = pin ? firstTriggerDue(pin.version.input, this.now().getTime()) : null;
    for (const o of row.occurrences.filter(o => o.status === "preparing")) {
      const admitted = await this.d.executions.findById(runId(o));
      if (admitted) {
        if (task && stops && matchesOccurrence(t, o, admitted)) {
          o.status = "dispatched"; o.executionId = admitted.id;
          continue;
        }
        // Complete the interrupted outbox and its audit before comparing a new lifecycle revision.
        await this.dispatch(row, o, caller);
        throw conflict();
      }
      o.status = "skipped"; o.reason = "CONFIGURATION_CHANGED";
    }
    if (command === "version" && pin) {
      row.versions.push(pin.version); t.version++;
      if (task) {
        task.versions.push({ configuration: taskChange!.configuration!, createdAt: this.now().toISOString() });
        task.unfulfilled = false;
      }
    }
    if (command === "pause" || command === "cancel") t.status = command === "pause" ? "paused" : "cancelled";
    const wasDraft = task?.draft;
    if (command === "resume") { t.status = "active"; if (task) { task.draft = false; task.unfulfilled = false; } }
    if (task && command === "cancel") task.draft = false;
    if (task && stops) task.cancelling = row.occurrences.flatMap(o => o.executionId && !task.settled.includes(o.executionId) ? [o.executionId] : []);
    t.reason = t.status === "blocked" ? t.reason : null;
    t.nextDue = t.status === "active" ? nextDue : null;
    await this.save(row, wasDraft && command === "resume" ? "task:activate" :
      "trigger:" + command as AuditInput["action"], actor.requestId,
      () => caller() && access() && destination() && (!pin || (pin.current() && this.scheduleCurrent(pin.version.input))));
    this.retryAt.delete(t.id);
    if (task?.cancelling.length) await this.settleTask(row, () => this.d.current()).catch(() => {});
    this.d.wake();
  }
  private async occurrence(row: TriggerState, identity: string, dueAt: string, caller: Caller, source: TaskSource = "schedule") {
    const t = row.definition, key = occurrenceKey(t, identity);
    const existing = row.occurrences.find(o => o.key === key);
    if (existing) {
      await this.d.audit.record({ organisationId: t.organisationId, workspaceId: t.workspaceId, actorId: t.principalId, requestId: existing.id,
        action: "trigger:duplicate", resourceType: "trigger", resourceId: t.id, outcome: "success", metadata: { correlationId: existing.id } }).catch(() => {});
      return existing;
    }
    if (t.status !== "active") throw conflict();
    if (row.occurrences.length >= triggerLimits.occurrences) {
      t.status = "blocked"; t.reason = "HISTORY_FULL"; t.nextDue = null;
      await this.save(row, "trigger:blocked", t.id, caller);
      throw conflict();
    }
    const id = this.d.ids.next("occurrence") + "-g" + t.generation;
    const o: TriggerOccurrence = { id, key, triggerId: t.id, version: t.version, dueAt, status: "preparing", reason: null, executionId: null };
    row.occurrences.push(o);
    if (row.task) row.task.runs.push({ id: taskRunId(o), occurrenceId: o.id, taskVersionId: taskVersionId(row.task.id, o.version),
      source, dueAt, createdAt: this.now().toISOString() });
    t.lastOccurrence = dueAt;
    await this.save(row, source === "manual" ? "task:run-now" : row.task && source === "webhook" ? "task:webhook" : "trigger:due", id, caller, id, o);
    return o;
  }
  async webhook(actor: RequestActor, ws: string, id: string, event: { generation: number; version: number; eventId: string }, caller: Caller) {
    const row = this.owned(actor, ws, id), t = row.definition;
    if (row.task) throw triggerUnavailable();
    if (t.generation !== event.generation || t.version !== event.version || row.versions.at(-1)!.input.schedule.kind !== "webhook") throw conflict();
    const access = await this.d.auth.access(actor, ws, row.versions.at(-1)!.input.agentProfileId);
    if (!caller() || !access()) throw triggerUnavailable();
    if (row.occurrences.some(o => o.status === "preparing" && o.key !== occurrenceKey(t, event.eventId))) throw conflict();
    const lock = this.acquire(id, "occurrence");
    if (!lock) throw conflict();
    try {
      const o = await this.occurrence(row, event.eventId, this.now().toISOString(), () => caller() && access());
      if (o.status === "preparing") {
        if ((this.retryAt.get(id) ?? 0) > this.now().getTime()) throw conflict();
        try { await this.dispatch(row, o, lock.current); }
        catch (error) { this.retryAt.set(id, this.now().getTime() + retryDelayMs); throw error; }
        this.retryAt.delete(id);
      }
      const pin = await this.d.auth.prepare(actor, ws, row.versions.at(-1)!.input, t.version);
      return { data: { occurrenceId: o.id }, current: () => caller() && access() && pin.current() };
    } finally {
      lock.release();
      if (this.d.repo.get(id)?.occurrences.some(o => o.status === "preparing")) this.d.wake();
    }
  }
  async requestTaskOccurrence(actor: RequestActor, ws: string, taskId: string, expected: TaskPrecondition,
    request: { source: "manual"; key: string } | { source: "webhook"; key: string; triggerId: string; triggerVersion: number }, caller: Caller) {
    const id = taskTriggerId(taskId);
    const lock = this.acquire(id, "occurrence");
    if (!lock) throw conflict();
    try {
      const row = this.owned(actor, ws, id), t = row.definition, task = row.task, v = row.versions.at(-1)!;
      if (task?.id !== taskId) throw triggerUnavailable();
      if (expected.generation !== t.generation || expected.expectedVersionId !== taskVersionId(taskId, t.version) ||
          (request.source === "webhook" && (request.triggerId !== id || request.triggerVersion !== t.version || v.input.schedule.kind !== "webhook")))
        throw conflict();
      const access = await this.d.auth.access(actor, ws);
      if (!caller() || !lock.current() || !access()) throw triggerUnavailable();
      const identity = request.source + ":" + request.key;
      const key = occurrenceKey(t, identity);
      const existing = row.occurrences.find(o => o.key === key);
      if (t.status !== "active" || (!existing && (t.revision !== expected.expectedRevision ||
          row.occurrences.some(o => o.status === "preparing")))) throw conflict();
      if (!existing && monitors(task.versions.at(-1)!.configuration)) {
        const last = [...row.occurrences].reverse().find(o => o.executionId);
        if (last?.executionId && !task.settled.includes(last.executionId) &&
            (await this.d.executions.findById(last.executionId))?.terminalOutcome) throw conflict();
      }
      const now = this.now().getTime();
      if (request.source === "manual" && !existing &&
          task.runs.filter(r => r.source === "manual" && Date.parse(r.createdAt) > now - 60_000).length >= taskLimits.manualPerMinute) {
        await this.d.audit.record({ ...actor, actorId: actor.principalId, workspaceId: ws, action: "task:deny", resourceType: "task",
          resourceId: taskId, outcome: "denied", metadata: { reasonCode: "MANUAL_RATE_LIMIT" } });
        throw conflict();
      }
      const o = existing ?? await this.occurrence(row, identity, new Date(now).toISOString(), () => caller() && access() && lock.current(), request.source);
      if (o.status === "preparing") {
        if ((this.retryAt.get(id) ?? 0) > now) throw conflict();
        await this.dispatch(row, o, lock.current);
        this.retryAt.delete(id);
      }
      const pin = await this.d.auth.prepare(actor, ws, v.input, v.version);
      const current = () => caller() && access() && pin.current() && JSON.stringify(pin.version) === JSON.stringify(v) &&
        this.d.repo.get(id)?.definition.version === v.version;
      if (!current()) throw triggerUnavailable();
      return { data: { runId: taskRunId(o), occurrenceId: o.id, taskVersionId: taskVersionId(taskId, o.version) }, current };
    } finally { lock.release(); this.d.wake(); }
  }

  private async settleTask(row: TriggerState, current: Caller) {
    const task = row.task!, t = row.definition;
    for (const o of row.occurrences) {
      if (!o.executionId || task.settled.includes(o.executionId)) continue;
      let e = await this.d.executions.findById(o.executionId);
      if (!e || !current() || !matchesOccurrence(t, o, e)) continue;
      if (task.cancelling.includes(e.id) && !e.terminalOutcome) {
        e = await this.d.service.cancelTaskExecution(e, current);
      }
      if (!e.terminalOutcome) continue;
      const active = t.status === "active" && o.version === t.version;
      const run = task.runs.find(r => r.occurrenceId === o.id)!;
      const monitoring = await this.d.monitoring.settle(row, run, e, this.now().toISOString(),
        active && !task.cancelling.includes(e.id), current);
      task.settled.push(e.id);
      task.cancelling = task.cancelling.filter(id => id !== e.id);
      const scheduledOnce = run.source === "schedule" &&
        row.versions.at(-1)?.input.schedule.kind === "once";
      let action: AuditInput["action"] = "task:settle";
      if (active && e.terminalOutcome.status === "failed" &&
          ["AUTHORIZATION_REVOKED", "TOOL_ACCESS_DENIED", "TOOL_POLICY_DENIED"].includes(e.terminalOutcome.code)) {
        t.status = "blocked"; t.reason = "AUTHORITY_UNAVAILABLE"; t.nextDue = null; action = "trigger:blocked";
      } else if (active && (scheduledOnce || monitoring?.complete)) {
        t.status = e.terminalOutcome.status === "succeeded" ? "completed" : "blocked";
        task.unfulfilled = t.status === "blocked";
        t.nextDue = null;
        action = t.status === "completed" ? "task:complete" : "task:settle";
      }
      await this.save(row, action, o.id, () => current() && (monitoring?.authorised() ?? true), e.id, o, e.status, monitoring?.evaluation);
    }
  }
  async tick(): Promise<number | null> {
    const now = this.now().getTime();
    let count = 0, next = Infinity;
    let pendingSettlement = false;
    const candidates = this.d.repo.all();
    const start = candidates.findIndex(t => t.id === this.lastBatchEnd) + 1;
    for (let offset = 0; offset < candidates.length; offset++) {
      const { id } = candidates[(start + offset) % candidates.length]!;
      if (!this.d.current()) break;
      const retry = this.retryAt.get(id) ?? 0;
      const lock = this.acquire(id, "maintenance");
      if (!lock) {
        next = Math.min(next, retry > now ? retry : now + retryDelayMs);
        continue;
      }
      try {
        const before = this.d.repo.get(id);
        if (!before) continue;
        if (retry > now && !before.task) {
          next = Math.min(next, retry);
          continue;
        }
        if (before.versions.at(-1)?.input.monitoring && ["active", "completed"].includes(before.definition.status)) {
          const reportDue = await this.d.dueReports(id, before.definition.version, now, lock.current).catch(() => now + 60000);
          next = Math.min(next, reportDue);
        }
        const row = this.d.repo.get(id);
        if (!lock.current() || !row || row.definition.revision !== before.definition.revision ||
            row.definition.version !== before.definition.version || row.definition.generation !== this.d.generation) {
          next = Math.min(next, now + retryDelayMs);
          continue;
        }
        if (row.task) {
          try { await this.settleTask(row, lock.current); }
          catch {
            pendingSettlement = true;
            continue;
          }
          pendingSettlement ||= row.task.cancelling.length > 0;
        }
        if (!lock.current() || row.definition.status !== "active") continue;
        if (retry > now) {
          next = Math.min(next, retry);
          continue;
        }
        lock.owner.mode = "occurrence";
        const t = row.definition;
        const pending = row.occurrences.find(o => o.status === "preparing");
        const due = pending ? now : t.nextDue ? Date.parse(t.nextDue) : Infinity;
        if (due > now || count >= triggerLimits.perTick) { next = Math.min(next, due); continue; }
        count++;
        if (count === triggerLimits.perTick) this.lastBatchEnd = id;
        const o = pending ?? await this.occurrence(row, t.nextDue!, t.nextDue!, lock.current);
        await this.dispatch(row, o, lock.current);
        this.retryAt.delete(t.id);
        if (row.definition.nextDue) next = Math.min(next, Date.parse(row.definition.nextDue));
      } catch {
        const retry = this.now().getTime() + retryDelayMs;
        if (lock.current()) this.retryAt.set(id, retry);
        next = Math.min(next, retry);
      } finally { lock.release(); }
    }
    const scheduleDelay = Number.isFinite(next) ? Math.max(0, Math.min(2_147_000_000, next - this.now().getTime())) : Infinity;
    // Settlement is already due; use the pump's elapsed timer, independent of advancing operational time.
    const delay = pendingSettlement ? Math.min(retryDelayMs, scheduleDelay) : scheduleDelay;
    return Number.isFinite(delay) ? delay : null;
  }
  private async dispatch(row: TriggerState, o: TriggerOccurrence, current: Caller) {
    const t = row.definition, v = row.versions.at(-1)!, actor = actorOf(t, o.id);
    const prepared = () => current() && this.d.current() && this.d.repo.get(t.id)?.definition.revision === t.revision && t.status === "active" && t.version === o.version;
    const id = runId(o);
    if (!prepared()) throw conflict();
    let execution = await this.d.executions.findById(id);
    if (!execution) {
      try {
        const pin = await this.d.auth.prepare(actor, t.workspaceId, v.input, v.version, !!row.task);
        if (!pin.current() || JSON.stringify(pin.version) !== JSON.stringify(v)) throw triggerUnavailable();
        const latest = [...row.occurrences].reverse().find(other => other.executionId);
        const previous = latest?.executionId && await this.d.executions.findById(latest.executionId);
        if (previous && !previous.terminalOutcome) { o.status = "skipped"; o.reason = "ACTIVE_EXECUTION"; }
        else {
          const scout = v.input.monitoring ? this.d.scoutVersion(t.id, v.version) : undefined;
          if (v.input.monitoring && !scout) throw triggerUnavailable();
          execution = await this.d.service.admitTrigger(t, v, o, id, () => prepared() && pin.current() &&
            (!scout || this.d.scoutVersion(t.id, v.version)?.scoutVersion === scout.scoutVersion), scout,
            row.task?.versions[o.version - 1]!.configuration);
        }
      } catch (error) {
        // Admission can commit before an audit or queue acknowledgement fails.
        if (await this.d.executions.findById(id)) throw error;
        if (error instanceof PlatformNotFoundError || error instanceof ExecutionProfileUnavailableError ||
            error instanceof InvalidCompositionError || error instanceof AuthorisationDeniedError || error instanceof AuthorisationStateChangedError) o.reason = "AUTHORITY_UNAVAILABLE";
        else if (error instanceof PlatformInvalidInputError) o.reason = "ADMISSION_INPUT_REJECTED";
        else throw error;
        o.status = "blocked"; t.status = "blocked"; t.reason = o.reason; t.nextDue = null;
        await this.save(row, "trigger:blocked", o.id, current, o.id, o);
        return;
      }
    } else if (!matchesOccurrence(t, o, execution)) {
      throw conflict();
    } else if (execution.status === "queued" && prepared()) {
      // Replay the identity-only delivery. The worker independently checks authority and its lease.
      await this.d.queue.enqueue({ executionId: id, simulationGeneration: t.generation });
    }
    if (execution) { o.status = "dispatched"; o.executionId = execution.id; }
    if (!row.task || row.task.runs.find(r => r.occurrenceId === o.id)?.source === "schedule") {
      if (v.input.schedule.kind === "once") {
        if (!row.task) t.status = "completed";
        else if (!execution) { t.status = "blocked"; row.task.unfulfilled = true; }
      }
      t.nextDue = nextTriggerDue(v.input.schedule, this.now().getTime(), Date.parse(o.dueAt));
    }
    const event = await this.save(row, execution ? "trigger:dispatch" : "trigger:skip", o.id, current, execution?.id ?? o.id, o, execution?.status);
    if (execution) {
      this.d.observeDispatch(execution, event.id);
      this.d.wake();
    }
  }
}

function matchesOccurrence(t: TriggerDefinition, o: TriggerOccurrence, e: ExecutionRecord) {
  return e.id === runId(o) && e.trigger?.triggerId === t.id && e.trigger.occurrenceId === o.id && e.trigger.version === o.version &&
    e.organisationId === t.organisationId && e.workspaceId === t.workspaceId && e.principalId === t.principalId && e.simulationGeneration === t.generation;
}

export function taskExecutionCurrent(repo: TriggerRepository, e: ExecutionRecord): boolean {
  const origin = e.trigger;
  if (!origin) return true;
  const row = repo.get(origin.triggerId);
  if (!row?.task) return true;
  const t = row.definition;
  const occurrence = row.occurrences.find(o => o.id === origin.occurrenceId);
  const canFinish = t.status === "active" || (t.status === "blocked" && (t.reason === "HISTORY_FULL" || row.task.unfulfilled));
  return !!occurrence && (occurrence.status === "preparing" || occurrence.status === "dispatched") &&
    canFinish && t.version === occurrence.version && !row.task.cancelling.includes(e.id) && matchesOccurrence(t, occurrence, e);
}

export function triggerVersionForExecution(repo: TriggerRepository, e: ExecutionRecord) {
  const origin = e.trigger;
  if (!origin) return undefined;
  const row = repo.get(origin.triggerId);
  if (!row || !row.occurrences.some(o => matchesOccurrence(row.definition, o, e))) return undefined;
  return row.versions.find(v => v.version === origin.version && v.composition.agentProfileVersionId === e.compositionSnapshot.agentProfileVersionId);
}
