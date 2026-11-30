import type { VersionedReference } from "./agent-composition";
import { sha256 } from "./model-gateway";

export const scoutLimits = { definitions: 64, versions: 16, observations: 128, lookbackMinutes: 120, samples: 120, references: 8 } as const;
export const scoutComparators = ["gt", "gte", "lt", "lte"] as const;
export const scoutRuleKinds = ["threshold", "absolute-deviation", "percentage-deviation"] as const;
export const scoutReasons = ["RULE_MATCH", "RULE_CLEAR", "MISSING_EVIDENCE", "INCOMPLETE_EVIDENCE", "INCOMPATIBLE_EVIDENCE",
  "INVALID_EVIDENCE", "MISSING_BASELINE", "ZERO_BASELINE", "INVALID_COMPARISON", "EXECUTION_FAILED", "EXECUTION_CANCELLED"] as const;

export interface ScoutPolicy {
  metric: string;
  unit: string;
  lookbackMinutes: number;
  minSamples: number;
  baseline: number | null;
  rule: { id: string; kind: typeof scoutRuleKinds[number]; comparator: typeof scoutComparators[number]; threshold: number };
}
export interface ScoutTarget { connectorId: string; resourceId: string; region: string }
export interface ScoutVersion extends ScoutPolicy {
  version: number;
  archetype: VersionedReference;
  triggerVersion: number;
  agentProfileId: string;
  agentProfileVersionId: string;
  target: ScoutTarget;
  // Ordinal in the append-only trigger history at configuration commit.
  occurrenceOffset: number;
  scheduleAnchor?: string | undefined;
  activatedAt?: string | undefined;
}
export interface ScoutDefinition {
  id: string; triggerId: string; organisationId: string; workspaceId: string; ownerId: string; principalId: string;
  generation: number; version: number; revision: number; createdAt: string; updatedAt: string;
}
export interface ScoutWindow { start: string; end: string }
export interface ScoutEvidence {
  target: ScoutTarget; window: ScoutWindow; metric: string; unit: string;
  observedAt: string; value: number | null; samples: number; complete: boolean; refs: string[];
}
export interface ScoutObservation {
  id: string; scoutId: string; version: number; occurrenceId: string; executionId: string;
  target: ScoutTarget; window: ScoutWindow; dueAt: string; completedAt: string; acceptedAt: string;
  metric: string; unit: string; observedAt: string | null; value: number | null; samples: number; complete: boolean; refs: string[];
}
export type ScoutAttemptEvidence = ScoutEvidence | null | "failed" | "cancelled";
export interface ScoutAssessment {
  observationId: string; ruleId: string; verdict: "normal" | "anomalous" | "indeterminate"; reason: typeof scoutReasons[number];
}
export interface ScoutReading { observation: ScoutObservation; assessment: ScoutAssessment }
export interface ScoutEpisode {
  id: string; scoutId: string; version: number; target: ScoutTarget; ruleId: string; state: "open" | "recovered";
  openingObservationId: string; firstDetectedAt: string; lastAnomalousObservationId: string; anomalousCount: number;
  recoveryObservationId: string | null; closedAt: string | null; openingIntentId: string;
}
export interface ScoutNotificationIntent {
  id: string; scoutId: string; episodeId: string; observationId: string; refs: string[]; recipientId: string;
  generation: number; transition: "opened"; status: "pending"; createdAt: string;
}
export interface ScoutInvestigationIntent {
  scoutId: string; version: number; episodeId: string; observationId: string; executionId: string;
  organisationId: string; workspaceId: string; principalId: string; generation: number;
  target: ScoutTarget; window: ScoutWindow; refs: string[];
}

function utcMilliseconds(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value)) return NaN;
  const ms = Date.parse(value);
  const canonical = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

export function scoutWindow(dueAt: string, minutes: number): ScoutWindow {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > scoutLimits.lookbackMinutes) throw new RangeError("Invalid Scout lookback");
  const end = new Date(utcMilliseconds(dueAt));
  return { start: new Date(end.getTime() - minutes * 60_000).toISOString(), end: end.toISOString() };
}

export function scoutObservationId(s: ScoutDefinition, v: ScoutVersion, occurrenceId: string, executionId: string, w: ScoutWindow) {
  const t = v.target;
  return sha256(JSON.stringify(["scout-observation-v1", s.organisationId, s.workspaceId, s.generation, s.id, v.version,
    s.triggerId, v.triggerVersion, occurrenceId, executionId, t.connectorId, t.resourceId, t.region, w.start, w.end]));
}

export function assessScout(v: ScoutVersion, origin: Pick<ScoutObservation, "id" | "scoutId" | "occurrenceId" | "executionId" |
    "window" | "dueAt" | "completedAt" | "acceptedAt">, evidence: ScoutAttemptEvidence): ScoutReading {
  const observation: ScoutObservation = { ...origin, version: v.version, target: v.target, metric: v.metric, unit: v.unit,
    value: null, samples: 0, complete: false, observedAt: null, refs: [] };
  const result = (reason: ScoutAssessment["reason"], verdict: ScoutAssessment["verdict"] = "indeterminate"): ScoutReading =>
    ({ observation, assessment: { observationId: origin.id, ruleId: v.rule.id, reason, verdict } });
  if (evidence === "failed") return result("EXECUTION_FAILED");
  if (evidence === "cancelled") return result("EXECUTION_CANCELLED");
  if (!evidence) return result("MISSING_EVIDENCE");
  const e = evidence, t = e.target;
  if (e.metric !== v.metric || e.unit !== v.unit || t.resourceId !== v.target.resourceId || t.region !== v.target.region ||
      t.connectorId !== v.target.connectorId || e.window.start !== origin.window.start || e.window.end !== origin.window.end) {
    return result("INCOMPATIBLE_EVIDENCE");
  }
  const at = utcMilliseconds(e.observedAt);
  if (!Number.isFinite(at) || at < Date.parse(origin.window.end) || at > Date.parse(origin.completedAt) ||
      !Number.isSafeInteger(e.samples) || e.samples < 0 || e.samples > scoutLimits.samples ||
      (e.value !== null && !Number.isFinite(e.value)) || e.refs.length > scoutLimits.references ||
      e.refs.some(ref => !/^[A-Za-z0-9_.:/-]{1,160}$/u.test(ref)) || new Set(e.refs).size !== e.refs.length) return result("INVALID_EVIDENCE");
  Object.assign(observation, { observedAt: e.observedAt, samples: e.samples, refs: [...e.refs] });
  if (!e.refs.length || !e.samples || e.value === null) return result("MISSING_EVIDENCE");
  observation.value = e.value;
  if (!e.complete || e.samples < v.minSamples) return result("INCOMPLETE_EVIDENCE");
  observation.complete = true;
  let score = e.value;
  if (v.rule.kind !== "threshold") {
    if (v.baseline === null) return result("MISSING_BASELINE");
    score = Math.abs(score - v.baseline);
    if (v.rule.kind === "percentage-deviation") {
      if (v.baseline === 0) return result("ZERO_BASELINE");
      score = score / Math.abs(v.baseline) * 100;
    }
  }
  if (!Number.isFinite(score)) return result("INVALID_COMPARISON");
  const limit = v.rule.threshold;
  const match = { gt: score > limit, gte: score >= limit, lt: score < limit, lte: score <= limit }[v.rule.comparator];
  return match ? result("RULE_MATCH", "anomalous") : result("RULE_CLEAR", "normal");
}
