import { lambdaReportId, lambdaReportPeriods, nextLambdaReport, lambdaReports, scoutLimits, type ScoutDefinition, type ScoutPolicy, type ScoutVersion, type ScoutWindow, scoutWindow,
  type ScoutEvidence, type TriggerVersion } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { Clock, CompositionDefinitions, ScoutRepository, ScoutState, TriggerRepository } from "@agentcontext/ports";
import type { ExecutionRepository } from "@agentcontext/ports/execution";
import { AuthorisationDeniedError } from "./authorisation";
import type { AuditService } from "./audit";
import { ExecutionConflictError, ExecutionProfileUnavailableError, ExecutionNotFoundError, type ExecutionService } from "./execution-service";
import { investigationIntent, scoutAudit, scoutAuditInput, ScoutMonitor, scoutUnavailable } from "./scout-monitor";
import type { TriggerAuthority } from "./trigger-authority";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

interface Dependencies {
  repo: ScoutRepository; triggers: TriggerRepository; auth: TriggerAuthority; catalog: CompositionDefinitions;
  executions: ExecutionRepository; results: ExecutionService; clock: Clock; audit: AuditService; generation: number; nativeEvidenceAvailable: boolean;
  wake(): void;
  republish(e: ExecutionRecord): Promise<void>;
  current(): boolean;
  policy(input: unknown, source: TriggerVersion): ScoutPolicy | null;
  project(result: unknown, e: ExecutionRecord, v: ScoutVersion, window: ScoutWindow): ScoutEvidence | null;
  trace(e: ExecutionRecord, scoutId: string, observationId: string): void;
}
const scoutId = (triggerId: string) => "scout-" + triggerId;
const conflict = () => new PlatformConflictError("Scout configuration changed or history full");
const eligible = (status: string) => status === "active" || status === "completed";
const denied = (error: unknown) => error instanceof PlatformNotFoundError || error instanceof ExecutionNotFoundError || error instanceof AuthorisationDeniedError;

export class ScoutService {
  private readonly monitor: ScoutMonitor;
  constructor(private readonly d: Dependencies) { this.monitor = new ScoutMonitor(d.repo, d.clock, d.audit); }

  private owned(actor: RequestActor, workspaceId: string, triggerId: string) {
    const row = this.d.triggers.get(triggerId), t = row?.definition;
    if (!t || !row || !this.d.current() || t.generation !== this.d.generation || t.workspaceId !== workspaceId ||
        t.organisationId !== actor.organisationId || t.ownerId !== actor.principalId || t.principalId !== actor.principalId) throw scoutUnavailable();
    return row;
  }
  private async authority(actor: RequestActor, ws: string, v: TriggerVersion) {
    const pin = await this.d.auth.prepare(actor, ws, v.input, v.version);
    if (JSON.stringify(v) !== JSON.stringify(pin.version) || !pin.current()) throw scoutUnavailable();
    return pin.current;
  }

  async configure(actor: RequestActor, ws: string, triggerId: string, input: { generation: number; triggerVersion: number;
    expectedVersion: number; destination?: Pick<TriggerVersion["input"], "agentProfileId" | "agentProfileVersionId" | "selectionRevision" | "consentIds"> | undefined; policy: ScoutPolicy }, session: () => boolean) {
    const trigger = this.owned(actor, ws, triggerId), t = trigger.definition, source = trigger.versions.at(-1)!;
    if (!session()) throw scoutUnavailable();
    if (t.generation !== input.generation || t.version !== input.triggerVersion || !(["active", "paused"].includes(t.status) || (t.status === "blocked" && source.input.monitoring))) throw conflict();
    const policy = this.d.policy(input.policy, source);
    if (!policy) throw new PlatformInvalidInputError("Unsupported Scout monitoring policy");
    const pin = await this.authority(actor, ws, source);
    const target = source.bindings[0]!;
    const destination = input.destination && await this.d.auth.prepare(actor, ws, { ...input.destination,
      schedule: { kind: "webhook" }, investigation: { question: "Investigate the monitored Lambda anomaly." } }, input.expectedVersion + 1);
    if (destination && (!source.input.monitoring || destination.version.composition.agentProfileId !== "agent-lambda-investigator" ||
        destination.version.composition.graph.id !== "graph-investigator" || destination.version.composition.graph.version !== 2 ||
        destination.version.bindings.some(b => b.connectorId !== target.connectorId || b.providerResourceId !== target.providerResourceId ||
          b.region !== target.region))) throw scoutUnavailable();
    const archetype = await this.d.catalog.findArchetype(source.input.monitoring ? source.composition.archetype : { id: "scout", version: 1 });
    if (archetype?.category !== "scout" || archetype.status !== "active" || !archetype.requiredCapabilities.includes("monitoring")) throw scoutUnavailable();
    const now = this.d.clock.now().toISOString(), id = scoutId(t.id);
    const row: ScoutState = this.d.repo.get(id) ?? { definition: { id, triggerId, organisationId: t.organisationId, workspaceId: ws,
      generation: t.generation, ownerId: t.ownerId, principalId: t.principalId, createdAt: now, updatedAt: now, version: 0, revision: 0 },
      versions: [], readings: [], episodes: [], intents: [] } satisfies ScoutState;
    const s = row.definition;
    if (input.expectedVersion !== s.version) throw conflict();
    const expected = s.revision++;
    s.version++; s.updatedAt = now;
    if (source.input.monitoring) row.reportSchedule = (["daily", "weekly"] as const).map(cadence => ({
      version: s.version, cadence, due: nextLambdaReport(cadence, Date.parse(now)), lastPeriodId: null }));
    if (destination) (row.destinations ??= {})[s.version] = destination.version;
    row.versions.push({ ...policy, version: s.version, archetype: { id: archetype.id, version: archetype.version }, triggerVersion: t.version,
      ...(source.input.monitoring && { scheduleAnchor: t.nextDue ?? now, activatedAt: now }),
      agentProfileId: source.composition.agentProfileId, agentProfileVersionId: source.composition.agentProfileVersionId,
      target: { connectorId: target.connectorId, resourceId: target.providerResourceId, region: target.region! }, occurrenceOffset: trigger.occurrences.length });
    const current = () => this.d.current() && session() && pin() && (destination?.current() ?? true) && this.d.triggers.get(t.id)?.definition.revision === t.revision;
    const saved = await this.d.repo.commit(row, expected, [scoutAudit(this.d.audit, s, "scout:configure", actor.requestId, t.id)], current);
    if (saved === "unavailable") throw scoutUnavailable();
    if (saved !== "committed") throw conflict();
    if (source.input.monitoring) this.d.wake();
    return { data: { id, version: s.version }, current };
  }

  private async original(s: ScoutDefinition, v: ScoutVersion, occurrenceId: string, executionId: string) {
    const trigger = this.d.triggers.get(s.triggerId), t = trigger?.definition;
    const occurrence = trigger?.occurrences.slice(v.occurrenceOffset).find(o => o.id === occurrenceId);
    const source = trigger?.versions.find(p => p.version === v.triggerVersion);
    if (!t || !source || !this.d.current() || t.generation !== s.generation || t.organisationId !== s.organisationId ||
        t.workspaceId !== s.workspaceId || t.ownerId !== s.ownerId || t.principalId !== s.principalId ||
        occurrence?.version !== source.version || occurrence.status !== "dispatched" || occurrence.executionId !== executionId) throw scoutUnavailable();
    const e = await this.d.executions.findById(executionId);
    if (!e?.completedAt || !e.terminalOutcome || e.status !== e.terminalOutcome.status ||
        e.simulationGeneration !== t.generation || e.organisationId !== t.organisationId || e.workspaceId !== t.workspaceId ||
        e.principalId !== t.principalId || e.trigger?.triggerId !== t.id || e.trigger.version !== source.version ||
        e.trigger.occurrenceId !== occurrenceId || e.id !== "execution-" + occurrenceId || e.correlationId !== occurrenceId ||
        e.agentProfileId !== v.agentProfileId || e.compositionSnapshot.agentProfileVersionId !== v.agentProfileVersionId ||
        JSON.stringify(e.compositionSnapshot) !== JSON.stringify(source.composition)) throw scoutUnavailable();
    return { e, source, status: e.terminalOutcome.status, origin: { occurrenceId, executionId, dueAt: occurrence.dueAt, completedAt: e.completedAt } };
  }

  /** Trusted completion delivery accepts identifiers only and returns no protected measurements. */
  async consume(triggerId: string, version: number, occurrenceId: string, executionId: string): Promise<void> {
    const row = this.d.repo.get(scoutId(triggerId)), s = row?.definition, v = row?.versions.at(-1);
    if (!s || !v || v.version !== version || !this.d.nativeEvidenceAvailable) throw scoutUnavailable();
    const triggerCurrent = () => {
      const t = this.d.triggers.get(triggerId)?.definition;
      return this.d.current() && t?.version === v.triggerVersion && eligible(t.status);
    };
    if (!triggerCurrent()) throw scoutUnavailable();
    const { e, source, origin, status } = await this.original(s, v, occurrenceId, executionId);
    const actor = { organisationId: s.organisationId, principalId: s.principalId, requestId: occurrenceId };
    try {
      const pin = await this.authority(actor, s.workspaceId, source);
      const result = await this.protectedAttempt(actor, e, triggerCurrent);
      const current = () => pin() && result.current();
      if (!current()) throw scoutUnavailable();
      const evidence = status === "succeeded" ? this.d.project(result.data, e, v, scoutWindow(origin.dueAt, v.lookbackMinutes)) : status;
      const reading = await this.monitor.accept(s, v, origin, evidence, current);
      this.d.trace(e, s.id, reading.observation.id);
      const committed = this.d.repo.get(s.id)!;
      const episode = committed.episodes.find(ep => ep.openingObservationId === reading.observation.id);
      if (episode && committed.destinations?.[v.version]) {
        await this.dispatchInvestigation(investigationIntent(s, episode, reading.observation), e, v, current);
      }
    } catch (error) {
      if (denied(error) && this.d.current()) {
        // A replay can lose its original proof after reserving, even before admission.
        const committed = this.d.repo.get(s.id);
        const opening = committed?.readings.find(r => r.observation.executionId === e.id && r.observation.version === v.version);
        const episode = opening && committed?.episodes.find(ep => ep.openingObservationId === opening.observation.id);
        if (episode && opening) await this.dispatchInvestigation(investigationIntent(s, episode, opening.observation), e, v, () => false);
        await this.d.audit.record(scoutAuditInput(s, "scout:deny", occurrenceId, executionId)).catch(() => {});
      }
      throw error;
    }
  }

  private async dispatchInvestigation(intent: ReturnType<typeof investigationIntent>, source: ExecutionRecord, version: ScoutVersion, current: () => boolean) {
    const actor = { organisationId: intent.organisationId, principalId: intent.principalId, requestId: intent.episodeId };
    for (;;) {
      const row = this.d.repo.get(intent.scoutId), reservation = row?.handoffs?.find(h => h.episodeId === intent.episodeId);
      const destination = row?.destinations?.[intent.version];
      if (!row || !reservation || !destination || reservation.state !== "reserved" || row.definition.version !== intent.version) return;
      const valid = () => current() && this.d.repo.get(intent.scoutId)?.definition.version === intent.version;
      const id = reservation.id;
      const admitted = await this.d.executions.findById(id);
      try {
        if (admitted?.status === "queued") {
          // Recover publication for this existing identity. The worker rechecks both proofs before issuing tools.
          await this.d.republish(admitted);
        } else if (!admitted) {
          const proof = await this.authority(actor, intent.workspaceId, destination);
          if (!valid() || !proof()) throw scoutUnavailable();
          await this.d.results.admitScoutInvestigation(intent, destination, source.trigger!, id, version.metric, () => valid() && proof());
        }
        reservation.state = "admitted";
      } catch (err) {
        if (err instanceof ExecutionConflictError && await this.d.executions.findById(id)) continue;
        if (!denied(err) && !(err instanceof ExecutionProfileUnavailableError)) throw err;
        reservation.state = await this.d.executions.findById(id) ? "admitted" : "blocked";
      }
      const expected = row.definition.revision++;
      const saved = await this.d.repo.commit(row, expected, [scoutAudit(this.d.audit, row.definition, "scout:handoff", intent.episodeId, id)],
        () => this.d.current() && this.d.repo.get(intent.scoutId)?.definition.version === intent.version);
      if (saved === "committed") return;
      if (saved !== "stale") throw scoutUnavailable();
    }
  }

  /** Calendar receipts run inside the existing trigger tick. Only identifiers enter the audit transaction. */
  async dueReports(triggerId: string, triggerVersion: number, at: number, owned: () => boolean) {
    const row = this.d.repo.get(scoutId(triggerId)), v = row?.versions.at(-1);
    if (!this.d.nativeEvidenceAvailable || !row?.reportSchedule || v?.triggerVersion !== triggerVersion) return Infinity;
    const schedules = row.reportSchedule;
    if (schedules.some(s => Date.parse(s.due) <= at)) {
      const trigger = this.d.triggers.get(triggerId), source = trigger?.versions.at(-1);
      if (!source?.input.monitoring || !trigger || !eligible(trigger.definition.status)) return Infinity;
      const actor = { organisationId:row.definition.organisationId, principalId:row.definition.principalId, requestId:row.definition.id };
      const current = await this.authority(actor, row.definition.workspaceId, source);
      const events = [];
      for (const [cadence, boundary, length] of lambdaReportPeriods(at)) {
        const schedule = schedules.find(s => s.cadence === cadence)!;
        if (Date.parse(schedule.due) > at) continue;
        schedule.lastPeriodId = lambdaReportId(row.definition.id, v.version, cadence, boundary - length);
        schedule.due = nextLambdaReport(cadence, at);
        events.push(scoutAudit(this.d.audit, row.definition, "scout:report", triggerId, schedule.lastPeriodId));
      }
      const expected = row.definition.revision++;
      const saved = await this.d.repo.commit(row, expected, events, () => owned() && current() && this.d.current() &&
        this.d.triggers.get(triggerId)?.definition.revision === trigger.definition.revision);
      if (saved !== "committed") return at + 1000;
    }
    return Math.min(...schedules.map(s => Date.parse(s.due)));
  }

  async handoffSourceGuard(e: ExecutionRecord) {
    const origin = e.trigger;
    if (!origin) throw scoutUnavailable();
    const row = this.d.repo.get(scoutId(origin.triggerId)), h = row?.handoffs?.find(r => r.id === e.id);
    const v = h && row?.versions.find(version => version.version === h.version);
    if (!row || !h || !v || h.state === "blocked") throw scoutUnavailable();
    const { e: original, source } = await this.original(row.definition, v, origin.occurrenceId, h.sourceExecutionId);
    const actor = { organisationId: e.organisationId, principalId: e.principalId, requestId: e.correlationId };
    const proof = await this.authority(actor, e.workspaceId, source);
    const protectedOpening = await this.protectedAttempt(actor, original, this.d.current);
    return () => proof() && protectedOpening.current();
  }

  private async protectedAttempt(actor: RequestActor, e: ExecutionRecord, caller: () => boolean) {
    if (e.status !== "succeeded") return { data: null, current: await this.d.results.unsuccessfulStatusGuard(actor, e, caller) };
    const { data, current } = await this.d.results.resultDisclosure(actor, e.workspaceId, e.id, undefined, caller);
    // The result store and its original evidence dependencies must still authorise this exact terminal record.
    return { data, current: () => this.d.executions.protectedResult(e, time => caller() && current(time)) !== null };
  }

  async terminal(e: ExecutionRecord) {
    const o = e.trigger;
    if (!this.d.nativeEvidenceAvailable || !o || e.id !== "execution-" + o.occurrenceId || e.terminalOutcome?.status !== e.status || e.simulationGeneration !== this.d.generation || !this.d.current()) return;
    const v = this.d.repo.get(scoutId(o.triggerId))?.versions.at(-1);
    if (!v || v.triggerVersion !== o.version) return;
    const trigger = this.d.triggers.get(o.triggerId);
    const occurrence = trigger?.occurrences.slice(v.occurrenceOffset).find(item => item.id === o.occurrenceId);
    if (!occurrence) return;
    // Queue publication can beat the trigger dispatch acknowledgement. Replay the same terminal delivery.
    if (occurrence.status === "preparing") throw new Error("Scout awaits committed dispatch");
    try { await this.consume(o.triggerId, v.version, o.occurrenceId, e.id); }
    catch (error) { if (!denied(error) && !(error instanceof PlatformConflictError)) throw error; }
  }

  async inspect(actor: RequestActor, ws: string, triggerId: string, session: () => boolean, scope?: "current") {
    return this.inspection(actor, ws, triggerId, session, scope);
  }

  /** Rebuild historical proofs only for the exact configuration and captured dependencies. */
  async artifactReport(actor: RequestActor, ws: string, source: Extract<import("@agentcontext/domain").ArtifactSource, {kind:"lambda-scout-summary"}>,
    session: () => boolean, captured?: { observations: { id: string }[]; episodeIds: string[]; investigations: string[] }) {
    if (!this.d.nativeEvidenceAvailable || source.scoutId !== scoutId(source.triggerId)) throw scoutUnavailable();
    const read = await this.inspection(actor, ws, source.triggerId, session, "current",
      captured && { version: source.scoutVersion, observations: new Set(captured.observations.map(o => o.id)),
        episodes: new Set(captured.episodeIds), investigations: new Set(captured.investigations) });
    const { definition, versions, readings, episodes, reports, handoffs } = read.data;
    const version = versions[0]!;
    const trigger = this.owned(actor, ws, source.triggerId);
    const pin = trigger.versions.find(t => t.version === version.triggerVersion);
    if (definition.id !== source.scoutId || version.version !== source.scoutVersion || !pin?.input.monitoring ||
        (!captured && pin.version !== trigger.definition.version)) throw scoutUnavailable();
    if (captured) {
      if (readings.length !== captured.observations.length || episodes.length !== captured.episodeIds.length ||
          !captured.investigations.every(id => handoffs.some(h => h.executionId === id))) throw scoutUnavailable();
    }
    const report = reports?.find(r => r.cadence === source.cadence && r.interval.start === source.start && r.interval.end === source.end);
    if (!captured && !report) throw scoutUnavailable();
    const start = Date.parse(source.start), end = Date.parse(source.end);
    const selectedEpisodes = episodes.filter(e => Date.parse(e.firstDetectedAt) < end && (!e.closedAt || Date.parse(e.closedAt) >= start));
    const selectedReadings = readings.map(r => r.observation).filter(o =>
      (Date.parse(o.window.end) > start && Date.parse(o.window.start) < end) ||
      selectedEpisodes.some(e => o.id === e.openingObservationId || o.id === e.recoveryObservationId ||
        (o.acceptedAt >= e.firstDetectedAt && o.acceptedAt < source.end && (!e.closedAt || o.acceptedAt <= e.closedAt))));
    const occurrences = trigger.occurrences.slice(version.occurrenceOffset).filter(o => o.version === pin.version &&
      Date.parse(o.dueAt) > start && Date.parse(o.dueAt) <= Math.min(end, this.d.clock.now().getTime()));
    return { report, pin, observations: selectedReadings.map(({ id, occurrenceId, executionId, refs }) => ({ id, occurrenceId, executionId, refs })),
      episodeIds: selectedEpisodes.map(e => e.id), occurrenceIds: occurrences.map(o => o.id), current: read.current };
  }

  private async inspection(actor: RequestActor, ws: string, triggerId: string, session: () => boolean, scope?: "current",
    captured?: { version: number; observations: Set<string>; episodes: Set<string>; investigations: Set<string> }) {
    const trigger = this.owned(actor, ws, triggerId), t = trigger.definition;
    const row = this.d.repo.get(scoutId(triggerId));
    if (!row || !session()) throw scoutUnavailable();
    const v = captured ? row.versions.find(v => v.version === captured.version) : row.versions.at(-1);
    if (!v) throw scoutUnavailable();
    const versions = scope === "current" ? [v] : row.versions;
    const readings = scope === "current" ? row.readings.filter(r => r.observation.version === v.version && (!captured || captured.observations.has(r.observation.id))) : row.readings;
    const episodes = scope === "current" ? row.episodes.filter(ep => ep.version === v.version && (!captured || captured.episodes.has(ep.id))) : row.episodes;
    const episodeIds = new Set(episodes.map(ep => ep.id));
    const intents = row.intents.filter(i => episodeIds.has(i.episodeId));
    const guards = [session, this.d.current];
    for (const version of versions) {
      const source = trigger.versions.find(p => p.version === version.triggerVersion);
      if (!source) throw scoutUnavailable();
      guards.push(await this.authority(actor, ws, source));
    }
    const active = readings.filter(r => r.observation.version === v.version);
    const latest = active.filter(r => r.disposition === "current").at(-1);
    let latestAttempt = null;
    for (const { observation: o } of readings) {
      const { e, status } = await this.original(row.definition, row.versions[o.version - 1]!, o.occurrenceId, o.executionId);
      guards.push((await this.protectedAttempt(actor, e, session)).current);
      if (o.id === latest?.observation.id) {
        latestAttempt = { observationId: o.id, triggerId, triggerVersion: v.triggerVersion, version: v.version,
          occurrenceId: o.occurrenceId, executionId: o.executionId, window: o.window, completedAt: o.completedAt, status };
      }
    }
    const handoffs = [];
    const followGuards = new Map<string, () => boolean>();
    for (const ep of episodes.filter(ep => row.versions[ep.version - 1]?.agentProfileId === "agent-lambda-scout")) {
      const h = row.handoffs?.find(h => h.episodeId === ep.id), destination = row.destinations?.[ep.version];
      let executionId = null, executionStatus = null;
      let state: "admitted" | "reserved" | "blocked" | "unavailable" = destination ? h?.state ?? "unavailable" : "unavailable";
      if (h && destination && state !== "blocked" && (!captured || captured.investigations.has(h.id))) {
        try {
          const authority = await this.authority(actor, ws, destination);
          if (!authority()) throw scoutUnavailable();
          if (state === "admitted") {
            const opening = readings.find(r => r.observation.id === ep.openingObservationId)?.observation;
            if (!opening || opening.version !== ep.version || h.version !== ep.version || h.sourceExecutionId !== opening.executionId ||
                h.id !== "insights-" + opening.id) throw scoutUnavailable();
            const observe = await this.d.results.observation(actor, ws, h.id, undefined, () => session() && authority(), e =>
              e.id === h.id && e.correlationId === opening.occurrenceId && e.organisationId === actor.organisationId && e.workspaceId === ws &&
              e.principalId === actor.principalId && e.simulationGeneration === t.generation &&
              e.trigger?.triggerId === triggerId && e.trigger.occurrenceId === opening.occurrenceId &&
              e.trigger.version === row.versions[ep.version - 1]!.triggerVersion &&
              e.agentProfileId === destination.input.agentProfileId && JSON.stringify(e.compositionSnapshot) === JSON.stringify(destination.composition));
            const { run } = observe();
            executionId = run.id; executionStatus = run.status;
            followGuards.set(ep.id, () => { try { return observe().run.status === run.status; } catch { return false; } });
          } else followGuards.set(ep.id, authority);
        } catch { state = "unavailable"; }
      }
      handoffs.push({ episodeId: ep.id, state, executionId, executionStatus });
    }
    const sourceCurrent = () => guards.every(check => check()) && this.d.repo.get(row.definition.id)?.definition.revision === row.definition.revision &&
      this.d.triggers.get(triggerId)?.definition.revision === t.revision;
    if (!sourceCurrent()) throw scoutUnavailable();
    const latestMeasurement = active.map(r => r.observation).filter(o => o.complete)
      .sort((a, b) => b.window.end.localeCompare(a.window.end))[0] ?? null;
    const status = v.triggerVersion !== t.version ? "configuration-changed" : row.readings.length >= scoutLimits.observations ? "history-full" :
      !this.d.nativeEvidenceAvailable && eligible(t.status) ? "native-evidence-unavailable" : t.status;
    const source = trigger.versions.find(tv => tv.version === v.triggerVersion)!;
    const reports = source.input.monitoring && !captured ? lambdaReports({ scout: row.definition, version: v, schedule: source.input.schedule,
      history: trigger.scheduleHistory, now: this.d.clock.now().getTime(), readings: active,
      episodes: episodes.filter(ep => ep.version === v.version), occurrences: trigger.occurrences.slice(v.occurrenceOffset), follow: handoffs }).map(report => ({ ...report, scheduled: row.reportSchedule?.some(s => s.lastPeriodId === report.id) ?? false })) : undefined;
    const unavailable = () => new Set([...followGuards].filter(([, check]) => !check()).map(([id]) => id));
    const data = { definition: row.definition, versions, readings, episodes, intents, handoffs, reports, status, latestAttempt, latestMeasurement,
      latestAssessment: latest?.assessment ?? null, investigationIntents: episodes.map(ep => investigationIntent(row.definition, ep,
        readings.find(r => r.observation.id === ep.openingObservationId)!.observation)) };
    const withheld = unavailable();
    redactScoutHandoffs(data, withheld);
    for (const id of withheld) followGuards.delete(id);
    return { data, current: () => sourceCurrent() && !unavailable().size, sourceCurrent, unavailable };
  }
}

/** Only removes independently protected destination fields from the inspection and its period projections. */
export function redactScoutHandoffs(data: {
  handoffs?: { episodeId: string; state: string; executionId: string | null; executionStatus: string | null }[] | undefined;
  reports?: { investigations: string[] }[] | undefined;
}, withheld: ReadonlySet<string>) {
  if (!withheld.size) return;
  const ids = new Set<string>();
  for (const h of data.handoffs ?? []) {
    if (!withheld.has(h.episodeId)) continue;
    if (h.executionId) ids.add(h.executionId);
    h.state = "unavailable"; h.executionId = null; h.executionStatus = null;
  }
  for (const report of data.reports ?? []) report.investigations = report.investigations.filter(id => !ids.has(id));
}
