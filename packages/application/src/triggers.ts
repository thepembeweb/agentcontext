import { nextTriggerDue, occurrenceKey, triggerLimits, type TriggerDefinition, type TriggerInput, type TriggerOccurrence } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { Clock, IdGenerator, TriggerRepository, TriggerState } from "@agentcontext/ports";
import type { ExecutionQueue, ExecutionRepository } from "@agentcontext/ports/execution";
import type { AuditService, AuditInput } from "./audit";
import { ExecutionProfileUnavailableError, ExecutionService } from "./execution-service";
import { AuthorisationDeniedError } from "./authorisation";
import { InvalidCompositionError } from "./agent-composition";
import { TriggerAuthority, triggerUnavailable } from "./trigger-authority";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

const conflict = () => new PlatformConflictError("Trigger changed or capacity reached");
type Caller = () => boolean;
type Mutation = "pause" | "resume" | "cancel" | "version";
type Dependencies = { repo: TriggerRepository; auth: TriggerAuthority; executions: ExecutionRepository; service: ExecutionService;
  queue: ExecutionQueue; clock: Clock; ids: IdGenerator; audit: AuditService; generation: number; current(): boolean;
  dueReports(triggerId: string, version: number, now: number): Promise<number>;
  scoutVersion(triggerId: string, triggerVersion?: number): { scoutId: string; scoutVersion: number } | undefined;
  observeDispatch(execution: ExecutionRecord, auditId: string): void; wake(): void };
const projected = (row: TriggerState) => ({ ...row.definition, input: row.versions.at(-1)!.input });
const actorOf = (t: TriggerDefinition, requestId: string): RequestActor => ({ organisationId: t.organisationId, principalId: t.principalId, requestId });
const runId = (o: TriggerOccurrence) => "execution-" + o.id;
const retryDelayMs = 1000;
export class TriggerService {
  private readonly dispatching = new Set<string>();
  private readonly retryAt = new Map<string, number>();
  private lastBatchEnd: string | undefined;
  constructor(private readonly d: Dependencies) {}
  private now() { return this.d.clock.now(); }
  private owned(actor: RequestActor, ws: string, id: string) {
    const row = this.d.repo.get(id), t = row?.definition;
    if (!row || !t || t.workspaceId !== ws || t.organisationId !== actor.organisationId || t.ownerId !== actor.principalId ||
        t.generation !== this.d.generation || !this.d.current()) throw triggerUnavailable();
    return row;
  }
  private async save(row: TriggerState, action: AuditInput["action"], requestId: string, current: Caller, correlationId?: string) {
    const t = row.definition, expected = t.revision++;
    t.updatedAt = this.now().toISOString();
    const event = this.d.audit.createEvent({ organisationId: t.organisationId, requestId, workspaceId: t.workspaceId, actorId: t.ownerId,
      action, resourceType: "trigger", resourceId: t.id, outcome: action === "trigger:blocked" ? "denied" : "success",
      metadata: { revisionId: String(t.version), ...(correlationId && { correlationId }), ...(t.reason && { reasonCode: t.reason }) } });
    if (!await this.d.repo.commit(row, expected, event, () => this.d.current() && current())) throw conflict();
    return event;
  }
  private firstDue(input: TriggerInput) {
    const now = this.now().getTime(), period = (input.monitoring?.periodSeconds ?? 60) * 1000;
    const anchor = input.monitoring && input.schedule.kind === "interval" ? Math.floor(now / period) * period : now;
    const due = nextTriggerDue(input.schedule, now, anchor);
    if (input.monitoring && due && Date.parse(due) % period !== 0) throw new PlatformInvalidInputError("Monitoring due time must align with the metric period");
    if (input.schedule.kind === "once" && !due) throw new PlatformInvalidInputError("One-time triggers require a future instant");
    return due;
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
      version: 1, revision: 0, status: "active", reason: null, createdAt: now, updatedAt: now, lastOccurrence: null, nextDue: this.firstDue(input) },
      versions: [pin.version], occurrences: [] };
    await this.save(row, "trigger:create", actor.requestId, () => caller() && pin.current() && this.scheduleCurrent(pin.version.input));
    this.d.wake();
    return { data: projected(row), current: () => caller() && pin.current() };
  }
  async inspect(actor: RequestActor, ws: string, id: string, caller: Caller) {
    const row = this.owned(actor, ws, id);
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
    return { data: { generation: this.d.generation, choices: result.data }, current: result.current };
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
    if (this.dispatching.has(id)) throw conflict();
    this.dispatching.add(id);
    try { await this.changeLocked(actor, ws, id, command, expected, generation, caller, input); }
    finally { this.dispatching.delete(id); }
  }
  private async changeLocked(actor: RequestActor, ws: string, id: string, command: Mutation, expected: number, generation: number, caller: Caller, input?: TriggerInput) {
    const row = this.owned(actor, ws, id), t = row.definition, previous = row.versions.at(-1)!;
    if (generation !== t.generation || t.revision !== expected || t.status === "completed" || t.status === "cancelled" ||
        (command === "pause" && t.status !== "active") || (command === "resume" && !["paused", "blocked"].includes(t.status))) throw conflict();
    const access = await this.d.auth.access(actor, ws, previous.input.agentProfileId);
    if (!access()) throw triggerUnavailable();
    if (command === "version" && !input) throw new PlatformInvalidInputError("A configuration version requires reviewed input");
    const pin = command === "version" || command === "resume" ? await this.d.auth.prepare(actor, ws, command === "version" ? input! : previous.input,
      command === "version" ? t.version + 1 : t.version) : undefined;
    if (pin) this.d.service.validateTriggerInput(pin.version.input);
    if (command === "resume" && !this.scheduleCurrent(previous.input)) {
      throw new PlatformConflictError("One-time schedule has passed. Save a future schedule before resuming.");
    }
    const nextDue = pin ? this.firstDue(pin.version.input) : null;
    for (const o of row.occurrences.filter(o => o.status === "preparing")) {
      const admitted = await this.d.executions.findById(runId(o));
      if (admitted) {
        // Complete the interrupted outbox and its audit before comparing a new lifecycle revision.
        await this.dispatch(row, o);
        throw conflict();
      }
      o.status = "skipped"; o.reason = "CONFIGURATION_CHANGED";
    }
    if (command === "version" && pin) { row.versions.push(pin.version); t.version++; }
    if (command === "pause" || command === "cancel") t.status = command === "pause" ? "paused" : "cancelled";
    if (command === "resume") t.status = "active";
    t.reason = t.status === "blocked" ? t.reason : null;
    t.nextDue = t.status === "active" ? nextDue : null;
    await this.save(row, "trigger:" + command as AuditInput["action"], actor.requestId,
      () => caller() && access() && (!pin || (pin.current() && this.scheduleCurrent(pin.version.input))));
    this.retryAt.delete(t.id);
    this.d.wake();
  }
  private async occurrence(row: TriggerState, identity: string, dueAt: string, caller: Caller) {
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
    t.lastOccurrence = dueAt;
    await this.save(row, "trigger:due", id, caller, id);
    return o;
  }
  async webhook(actor: RequestActor, ws: string, id: string, event: { generation: number; version: number; eventId: string }, caller: Caller) {
    const row = this.owned(actor, ws, id), t = row.definition;
    if (t.generation !== event.generation || t.version !== event.version || row.versions.at(-1)!.input.schedule.kind !== "webhook") throw conflict();
    const access = await this.d.auth.access(actor, ws, row.versions.at(-1)!.input.agentProfileId);
    if (!caller() || !access()) throw triggerUnavailable();
    if (this.dispatching.has(id) || row.occurrences.some(o => o.status === "preparing" && o.key !== occurrenceKey(t, event.eventId))) throw conflict();
    this.dispatching.add(id);
    try {
      const o = await this.occurrence(row, event.eventId, this.now().toISOString(), () => caller() && access());
      if (o.status === "preparing") {
        if ((this.retryAt.get(id) ?? 0) > this.now().getTime()) throw conflict();
        try { await this.dispatch(row, o); }
        catch (error) { this.retryAt.set(id, this.now().getTime() + retryDelayMs); throw error; }
        this.retryAt.delete(id);
      }
      const pin = await this.d.auth.prepare(actor, ws, row.versions.at(-1)!.input, t.version);
      return { data: { occurrenceId: o.id }, current: () => caller() && access() && pin.current() };
    } finally {
      this.dispatching.delete(id);
      if (this.d.repo.get(id)?.occurrences.some(o => o.status === "preparing")) this.d.wake();
    }
  }
  async tick(): Promise<number | null> {
    const now = this.now().getTime();
    let count = 0, next = Infinity;
    const candidates = this.d.repo.all();
    const start = candidates.findIndex(t => t.id === this.lastBatchEnd) + 1;
    for (let offset = 0; offset < candidates.length; offset++) {
      const { id } = candidates[(start + offset) % candidates.length]!;
      if (!this.d.current()) break;
      const retry = this.retryAt.get(id) ?? 0;
      if (retry > now || this.dispatching.has(id)) {
        next = Math.min(next, retry > now ? retry : now + retryDelayMs);
        continue;
      }
      try {
        const row = this.d.repo.get(id);
        if (row?.versions.at(-1)?.input.monitoring && ["active", "completed"].includes(row.definition.status)) {
          const reportDue = await this.d.dueReports(id, row.definition.version, now).catch(() => now + 60000);
          next = Math.min(next, reportDue);
        }
        if (!row || row.definition.status !== "active") continue;
        const t = row.definition;
        const pending = row.occurrences.find(o => o.status === "preparing");
        const due = pending ? now : t.nextDue ? Date.parse(t.nextDue) : Infinity;
        if (due > now || count >= triggerLimits.perTick) { next = Math.min(next, due); continue; }
        count++;
        if (count === triggerLimits.perTick) this.lastBatchEnd = id;
        this.dispatching.add(t.id);
        const o = pending ?? await this.occurrence(row, t.nextDue!, t.nextDue!, this.d.current);
        await this.dispatch(row, o);
        this.retryAt.delete(t.id);
        if (row.definition.nextDue) next = Math.min(next, Date.parse(row.definition.nextDue));
      } catch {
        const retry = this.now().getTime() + retryDelayMs;
        this.retryAt.set(id, retry);
        next = Math.min(next, retry);
      } finally { this.dispatching.delete(id); }
    }
    return Number.isFinite(next) ? Math.max(0, Math.min(2_147_000_000, next - this.now().getTime())) : null;
  }
  private async dispatch(row: TriggerState, o: TriggerOccurrence) {
    const t = row.definition, v = row.versions.at(-1)!, actor = actorOf(t, o.id);
    const prepared = () => this.d.current() && this.d.repo.get(t.id)?.definition.revision === t.revision && t.status === "active" && t.version === o.version;
    const id = runId(o);
    let execution = await this.d.executions.findById(id);
    if (!execution) {
      try {
        const pin = await this.d.auth.prepare(actor, t.workspaceId, v.input, v.version);
        if (!pin.current() || JSON.stringify(pin.version) !== JSON.stringify(v)) throw triggerUnavailable();
        const latest = [...row.occurrences].reverse().find(other => other.executionId);
        const previous = latest?.executionId && await this.d.executions.findById(latest.executionId);
        if (previous && !previous.terminalOutcome) { o.status = "skipped"; o.reason = "ACTIVE_EXECUTION"; }
        else {
          const scout = v.input.monitoring ? this.d.scoutVersion(t.id, v.version) : undefined;
          if (v.input.monitoring && !scout) throw triggerUnavailable();
          execution = await this.d.service.admitTrigger(t, v, o, id, () => prepared() && pin.current() &&
            (!scout || this.d.scoutVersion(t.id, v.version)?.scoutVersion === scout.scoutVersion), scout);
        }
      } catch (error) {
        // Admission can commit before an audit or queue acknowledgement fails.
        if (await this.d.executions.findById(id)) throw error;
        if (error instanceof PlatformNotFoundError || error instanceof ExecutionProfileUnavailableError ||
            error instanceof InvalidCompositionError || error instanceof AuthorisationDeniedError) o.reason = "AUTHORITY_UNAVAILABLE";
        else if (error instanceof PlatformInvalidInputError) o.reason = "ADMISSION_INPUT_REJECTED";
        else throw error;
        o.status = "blocked"; t.status = "blocked"; t.reason = o.reason; t.nextDue = null;
        await this.save(row, "trigger:blocked", o.id, this.d.current, o.id);
        return;
      }
    } else if (execution.status === "queued") {
      // Replay the identity-only delivery. The worker independently checks authority and its lease.
      await this.d.queue.enqueue({ executionId: id, simulationGeneration: t.generation });
    }
    if (execution) { o.status = "dispatched"; o.executionId = execution.id; }
    if (v.input.schedule.kind === "once") t.status = "completed";
    t.nextDue = nextTriggerDue(v.input.schedule, this.now().getTime(), Date.parse(o.dueAt));
    const event = await this.save(row, execution ? "trigger:dispatch" : "trigger:skip", o.id, this.d.current, execution?.id ?? o.id);
    if (execution) {
      this.d.observeDispatch(execution, event.id);
      this.d.wake();
    }
  }
}

export function triggerVersionForExecution(repo: TriggerRepository, e: ExecutionRecord) {
  const origin = e.trigger;
  if (!origin) return undefined;
  const row = repo.get(origin.triggerId);
  if (!row || row.definition.organisationId !== e.organisationId || row.definition.workspaceId !== e.workspaceId ||
      row.definition.generation !== e.simulationGeneration || row.definition.principalId !== e.principalId ||
      !row.occurrences.some(o => o.id === origin.occurrenceId && o.version === origin.version && runId(o) === e.id)) return undefined;
  return row.versions.find(v => v.version === origin.version && v.composition.agentProfileVersionId === e.compositionSnapshot.agentProfileVersionId);
}
