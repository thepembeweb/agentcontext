import { scoutLimits, type ScoutDefinition, type ScoutPolicy, type ScoutVersion, type ScoutWindow, scoutWindow,
  type ScoutEvidence, type TriggerVersion } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { Clock, CompositionDefinitions, ScoutRepository, ScoutState, TriggerRepository } from "@agentcontext/ports";
import type { ExecutionRepository } from "@agentcontext/ports/execution";
import { AuthorisationDeniedError } from "./authorisation";
import type { AuditService } from "./audit";
import { ExecutionNotFoundError, type ExecutionService } from "./execution-service";
import { investigationIntent, scoutAudit, scoutAuditInput, ScoutMonitor, scoutUnavailable } from "./scout-monitor";
import type { TriggerAuthority } from "./trigger-authority";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

interface Dependencies {
  repo: ScoutRepository; triggers: TriggerRepository; auth: TriggerAuthority; catalog: CompositionDefinitions;
  executions: ExecutionRepository; results: ExecutionService; clock: Clock; audit: AuditService; generation: number; nativeEvidenceAvailable: boolean;
  current(): boolean;
  policy(input: unknown): ScoutPolicy | null;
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
    expectedVersion: number; policy: ScoutPolicy }, session: () => boolean) {
    const trigger = this.owned(actor, ws, triggerId), t = trigger.definition, source = trigger.versions.at(-1)!;
    if (!session()) throw scoutUnavailable();
    if (t.generation !== input.generation || t.version !== input.triggerVersion || !["active", "paused"].includes(t.status)) throw conflict();
    const policy = this.d.policy(input.policy);
    if (!policy) throw new PlatformInvalidInputError("Unsupported Scout monitoring policy");
    const pin = await this.authority(actor, ws, source);
    const archetype = await this.d.catalog.findArchetype({ id: "scout", version: 1 });
    if (archetype?.category !== "scout" || archetype.status !== "active" || !archetype.requiredCapabilities.includes("monitoring")) throw scoutUnavailable();
    const now = this.d.clock.now().toISOString(), id = scoutId(t.id);
    const row = this.d.repo.get(id) ?? { definition: { id, triggerId, organisationId: t.organisationId, workspaceId: ws,
      generation: t.generation, ownerId: t.ownerId, principalId: t.principalId, createdAt: now, updatedAt: now, version: 0, revision: 0 },
      versions: [], readings: [], episodes: [], intents: [] } satisfies ScoutState;
    const s = row.definition;
    if (input.expectedVersion !== s.version) throw conflict();
    const expected = s.revision++;
    s.version++; s.updatedAt = now;
    const target = source.bindings[0]!;
    row.versions.push({ ...policy, version: s.version, archetype: { id: archetype.id, version: archetype.version }, triggerVersion: t.version,
      agentProfileId: source.composition.agentProfileId, agentProfileVersionId: source.composition.agentProfileVersionId,
      target: { connectorId: target.connectorId, resourceId: target.providerResourceId, region: target.region! }, occurrenceOffset: trigger.occurrences.length });
    const current = () => this.d.current() && session() && pin() && this.d.triggers.get(t.id)?.definition.revision === t.revision;
    const saved = await this.d.repo.commit(row, expected, [scoutAudit(this.d.audit, s, "scout:configure", actor.requestId, t.id)], current);
    if (saved === "unavailable") throw scoutUnavailable();
    if (saved !== "committed") throw conflict();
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
    if (!e?.completedAt || e.status !== "succeeded" || e.terminalOutcome?.status !== "succeeded" ||
        e.simulationGeneration !== t.generation || e.organisationId !== t.organisationId || e.workspaceId !== t.workspaceId ||
        e.principalId !== t.principalId || e.trigger?.triggerId !== t.id || e.trigger.version !== source.version ||
        e.trigger.occurrenceId !== occurrenceId || e.id !== "execution-" + occurrenceId || e.correlationId !== occurrenceId ||
        e.agentProfileId !== v.agentProfileId || e.compositionSnapshot.agentProfileVersionId !== v.agentProfileVersionId ||
        JSON.stringify(e.compositionSnapshot) !== JSON.stringify(source.composition)) throw scoutUnavailable();
    return { e, source, origin: { occurrenceId, executionId, dueAt: occurrence.dueAt, completedAt: e.completedAt } };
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
    const { e, source, origin } = await this.original(s, v, occurrenceId, executionId);
    const actor = { organisationId: s.organisationId, principalId: s.principalId, requestId: occurrenceId };
    try {
      const pin = await this.authority(actor, s.workspaceId, source);
      const result = await this.readEvidence(actor, e, triggerCurrent);
      const current = () => pin() && result.current();
      if (!current()) throw scoutUnavailable();
      const evidence = this.d.project(result.data, e, v, scoutWindow(origin.dueAt, v.lookbackMinutes));
      const reading = await this.monitor.accept(s, v, origin, evidence, current);
      this.d.trace(e, s.id, reading.observation.id);
    } catch (error) {
      if (denied(error) && this.d.current()) {
        await this.d.audit.record(scoutAuditInput(s, "scout:deny", occurrenceId, executionId)).catch(() => {});
      }
      throw error;
    }
  }

  private async readEvidence(actor: RequestActor, e: ExecutionRecord, caller: () => boolean) {
    const { data, current } = await this.d.results.resultDisclosure(actor, e.workspaceId, e.id, undefined, caller);
    // The result store and its original evidence dependencies must still authorise this exact terminal record.
    return { data, current: () => this.d.executions.protectedResult(e, time => caller() && current(time)) !== null };
  }

  async terminal(e: ExecutionRecord) {
    const o = e.trigger;
    if (!this.d.nativeEvidenceAvailable || !o || e.status !== "succeeded" || e.simulationGeneration !== this.d.generation || !this.d.current()) return;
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

  async inspect(actor: RequestActor, ws: string, triggerId: string, session: () => boolean) {
    const trigger = this.owned(actor, ws, triggerId), t = trigger.definition;
    const row = this.d.repo.get(scoutId(triggerId));
    if (!row || !session()) throw scoutUnavailable();
    const guards = [session, this.d.current];
    for (const version of row.versions) {
      const source = trigger.versions.find(p => p.version === version.triggerVersion);
      if (!source) throw scoutUnavailable();
      guards.push(await this.authority(actor, ws, source));
    }
    for (const { observation: o } of row.readings) {
      const v = row.versions[o.version - 1]!;
      const { e } = await this.original(row.definition, v, o.occurrenceId, o.executionId);
      const protectedResult = await this.readEvidence(actor, e, session);
      guards.push(protectedResult.current);
    }
    const current = () => guards.every(check => check()) && this.d.repo.get(row.definition.id)?.definition.revision === row.definition.revision &&
      this.d.triggers.get(triggerId)?.definition.revision === t.revision;
    if (!current()) throw scoutUnavailable();
    const v = row.versions.at(-1)!;
    const activeReadings = row.readings.filter(r => r.observation.version === v.version && r.disposition === "current");
    const status = v.triggerVersion !== t.version ? "configuration-changed" : row.readings.length >= scoutLimits.observations ? "history-full" :
      !this.d.nativeEvidenceAvailable && eligible(t.status) ? "native-evidence-unavailable" : t.status;
    return { data: { ...row, status, latestAssessment: activeReadings.at(-1)?.assessment ?? null,
      investigationIntents: row.episodes.map(ep => investigationIntent(row.definition, ep,
        row.readings.find(r => r.observation.id === ep.openingObservationId)!.observation)) }, current };
  }
}
