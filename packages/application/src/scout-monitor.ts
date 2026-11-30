import { assessScout, scoutLimits, scoutObservationId, scoutWindow, type ScoutDefinition, type ScoutAttemptEvidence,
  type ScoutEpisode, type ScoutInvestigationIntent, type ScoutObservation, type ScoutVersion } from "@agentcontext/domain";
import type { Clock, ScoutRepository, ScoutState } from "@agentcontext/ports";
import type { AuditInput, AuditService } from "./audit";
import { PlatformConflictError, PlatformNotFoundError } from "./workspaces";

export const scoutUnavailable = () => new PlatformNotFoundError("Scout unavailable");
export type ScoutOrigin = Pick<ScoutObservation, "occurrenceId" | "executionId" | "dueAt" | "completedAt">;
type ScoutAction = Extract<AuditInput["action"], `scout:${string}`>;
export function scoutAuditInput(s: ScoutDefinition, action: ScoutAction, requestId: string, correlationId: string): AuditInput {
  return { organisationId: s.organisationId, workspaceId: s.workspaceId, actorId: s.principalId,
    action, resourceType: "scout", resourceId: s.id, outcome: action === "scout:deny" ? "denied" : "success", requestId,
    metadata: { revisionId: String(s.version), correlationId, ...(action === "scout:deny" && { reasonCode: "AUTHORITY_UNAVAILABLE" }) } };
}
export function scoutAudit(audit: AuditService, s: ScoutDefinition, action: ScoutAction, requestId: string, correlationId: string) {
  return audit.createEvent(scoutAuditInput(s, action, requestId, correlationId));
}

// The caller holds the version and evidence proofs. A single compare-and-set publishes the whole transition.
export class ScoutMonitor {
  constructor(private readonly repo: ScoutRepository, private readonly clock: Clock, private readonly audit: AuditService) {}

  async accept(s: ScoutDefinition, v: ScoutVersion, origin: ScoutOrigin, evidence: ScoutAttemptEvidence, current: () => boolean) {
    const window = scoutWindow(origin.dueAt, v.lookbackMinutes);
    const id = await scoutObservationId(s, v, origin.occurrenceId, origin.executionId, window);
    for (;;) {
      const row = this.repo.get(s.id);
      if (!row || row.definition.version !== v.version || row.definition.generation !== s.generation || !current()) throw scoutUnavailable();
      const previous = row.readings.find(r => r.observation.id === id);
      if (previous) return previous;
      if (row.readings.length >= scoutLimits.observations) throw new PlatformConflictError("Scout history full");
      const now = this.clock.now().toISOString();
      const assessed = assessScout(v, { ...origin, window, acceptedAt: now, scoutId: s.id, id }, evidence);
      const historical = row.readings.some(r => r.observation.version === v.version && r.observation.window.end >= window.end);
      const reading: ScoutState["readings"][number] = { ...assessed, disposition: historical ? "historical" : "current" };
      row.readings.push(reading);
      const events = [scoutAudit(this.audit, s, "scout:observe", origin.occurrenceId, origin.executionId)];
      const episode = row.episodes.find(e => e.version === v.version && e.state === "open");
      if (!historical && reading.assessment.verdict === "anomalous") {
        if (episode) {
          episode.lastAnomalousObservationId = id;
          episode.anomalousCount++;
        } else {
          const episodeId = "episode-" + id, intentId = episodeId + "-opened";
          row.episodes.push({ id: episodeId, scoutId: s.id, version: v.version, ruleId: v.rule.id, target: v.target,
            state: "open", openingObservationId: id, firstDetectedAt: now, lastAnomalousObservationId: id, anomalousCount: 1,
            recoveryObservationId: null, closedAt: null, openingIntentId: intentId });
          if (row.destinations?.[v.version]) {
            (row.handoffs ??= []).push({ id: "insights-" + id, episodeId, version: v.version, sourceExecutionId: origin.executionId, state: "reserved" });
          }
          row.intents.push({ id: intentId, episodeId, scoutId: s.id, observationId: id, refs: reading.observation.refs,
            recipientId: s.ownerId, generation: s.generation, transition: "opened", status: "pending", createdAt: now });
          events.push(scoutAudit(this.audit, s, "scout:open", origin.occurrenceId, episodeId),
            scoutAudit(this.audit, s, "scout:intent", origin.occurrenceId, intentId));
        }
      } else if (!historical && episode && reading.assessment.verdict === "normal") {
        episode.state = "recovered";
        episode.recoveryObservationId = id;
        episode.closedAt = now;
        events.push(scoutAudit(this.audit, s, "scout:recover", origin.occurrenceId, episode.id));
      }
      const expected = row.definition.revision++;
      row.definition.updatedAt = now;
      const saved = await this.repo.commit(row, expected, events, current);
      if (saved === "committed") return reading;
      if (saved === "unavailable") throw scoutUnavailable();
      if (saved === "full") throw new PlatformConflictError("Scout history full");
      // A parallel delivery won the revision. Re-read its observation and episode before deciding.
    }
  }
}

export function investigationIntent(s: ScoutDefinition, episode: ScoutEpisode, opening: ScoutObservation): ScoutInvestigationIntent {
  return { scoutId: s.id, version: episode.version, episodeId: episode.id, observationId: opening.id, executionId: opening.executionId,
    organisationId: s.organisationId, workspaceId: s.workspaceId, principalId: s.principalId, generation: s.generation,
    window: opening.window, target: opening.target, refs: opening.refs };
}
