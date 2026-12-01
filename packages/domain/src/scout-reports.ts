import { nextTriggerDue, type TriggerOccurrence, type TriggerSchedule, type TriggerSchedulePhase } from "./trigger";
import type { ScoutDefinition, ScoutEpisode, ScoutReading, ScoutVersion } from "./scout";

const day = 86400000;
const iso = (t: number) => new Date(t).toISOString();
type Follow = { episodeId: string; executionId: string | null };
type Context = { scout: ScoutDefinition; version: ScoutVersion; schedule: TriggerSchedule; now: number;
  history?: { phases: TriggerSchedulePhase[]; knownFrom: string } | undefined;
  readings: ScoutReading[]; episodes: ScoutEpisode[]; occurrences: TriggerOccurrence[]; follow: Follow[] };

/** Receipts and live projections share UTC period identities. */
export function lambdaReportPeriods(now: number) {
  const midnight = Math.floor(now / day) * day;
  const monday = midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * day;
  return [["daily", midnight, day], ["weekly", monday, 7 * day]] as const;
}
export function lambdaReportId(scoutId: string, version: number, cadence: "daily" | "weekly", start: number) {
  return [scoutId, version, cadence, iso(start)].join(":");
}
export function nextLambdaReport(cadence: "daily" | "weekly", now: number) {
  return nextTriggerDue({kind:"calendar", timeZone:"UTC", localTime:"00:00", ...(cadence === "weekly" && {weekday:1})}, now)!;
}
export function lambdaReports(context: Context) {
  return lambdaReportPeriods(context.now).flatMap(([cadence, start, length]) =>
    [start, start - length].map(from => lambdaReport(context, cadence, from, from + length)));
}

function scheduledOpportunities(c: Context, actual: TriggerOccurrence[], start: number, cutoff: number) {
  const opportunities = new Set(actual.map(o => Date.parse(o.dueAt)));
  const activation = Date.parse(c.version.activatedAt ?? "");
  const knownFrom = Date.parse(c.history?.knownFrom ?? "");
  const scheduleHistoryComplete = Number.isFinite(activation) && knownFrom <= Math.max(start, activation);
  for (const phase of c.history?.phases ?? []) {
    if (phase.version !== c.version.triggerVersion || !Number.isFinite(activation)) continue;
    const first = Date.parse(phase.firstDue);
    const last = Math.min(cutoff, phase.closedAt ? Date.parse(phase.closedAt) - 1 : Infinity);
    const afterActivation = c.version.scheduleAnchor === c.version.activatedAt ? activation - 1 : activation;
    const after = Math.max(start, first - 1, afterActivation, knownFrom - 1);
    if (after >= last) continue;
    for (let due = nextTriggerDue(c.schedule, after, first); due && Date.parse(due) <= last;
         due = nextTriggerDue(c.schedule, Date.parse(due), first)) opportunities.add(Date.parse(due));
  }
  return { opportunities, scheduleHistoryComplete };
}

function measurements(rows: ScoutReading[], start: number, cutoff: number) {
  // Equal windows describe one measurement. A disagreement between complete values cannot establish its value.
  const windows = new Map<string, ScoutReading[]>();
  for (const r of rows) {
    const w = r.observation.window;
    if (Date.parse(w.end) <= start || Date.parse(w.start) >= cutoff) continue;
    const key = w.start + "/" + w.end;
    const group = windows.get(key);
    if (group) group.push(r);
    else windows.set(key, [r]);
  }
  const values: number[] = [];
  let eligible = 0, indeterminate = 0;
  let covered = 0, previousEnd = start, additive = true;
  for (const [, group] of [...windows].sort(([a], [b]) => a.localeCompare(b))) {
    const w = group[0]!.observation.window;
    const belongs = Date.parse(w.end) <= cutoff;
    if (belongs) eligible++;
    const valid = group.filter(r => r.observation.complete && r.observation.value !== null);
    const value = valid[0]?.observation.value;
    if (value == null || valid.some(r => r.observation.value !== value)) {
      if (belongs) indeterminate++;
      continue;
    }
    if (belongs) {
      values.push(value);
      if (valid.every(r => r.assessment.verdict === "indeterminate")) indeterminate++;
    }
    const from = Date.parse(w.start), to = Math.min(cutoff, Date.parse(w.end));
    if (from < previousEnd || !belongs) additive = false;
    covered += Math.max(0, to - Math.max(from, previousEnd));
    previousEnd = Math.max(to, previousEnd);
  }
  return { eligible, values, covered, additive, indeterminate };
}

function lambdaReport(c: Context, cadence: "daily" | "weekly", start: number, end: number) {
  const cutoff = Math.min(c.now, end);
  const inPeriod = (utc: string) => Date.parse(utc) > start && Date.parse(utc) <= cutoff;
  const eventInPeriod = (utc: string) => Date.parse(utc) >= start && Date.parse(utc) < end && Date.parse(utc) <= cutoff;
  const occurrences = c.occurrences.filter(o => o.triggerId === c.scout.triggerId && o.version === c.version.triggerVersion);
  const dispatched = new Map(occurrences.filter(o => o.status === "dispatched").map(o => [o.id, o]));
  const rows = c.readings.filter(({ observation: o }) => {
    const origin = dispatched.get(o.occurrenceId);
    return o.scoutId === c.scout.id && o.version === c.version.version && origin?.executionId === o.executionId &&
      origin.dueAt === o.dueAt && o.window.end === o.dueAt && Date.parse(o.acceptedAt) <= c.now;
  });
  const actual = occurrences.filter(o => inPeriod(o.dueAt));
  const { opportunities, scheduleHistoryComplete } = scheduledOpportunities(c, actual, start, cutoff);
  const retained = rows.filter(r => inPeriod(r.observation.dueAt));
  const observed = new Set(retained.map(r => Date.parse(r.observation.dueAt)));
  const observedOccurrences = new Set(retained.map(r => r.observation.occurrenceId));
  const missing = [...opportunities].filter(at => !observed.has(at)).length;
  const skipped = actual.filter(o => o.status === "skipped").length;
  const { eligible, values, covered, additive, indeterminate } = measurements(rows, start, cutoff);
  const opened = c.episodes.filter(ep => eventInPeriod(ep.firstDetectedAt));
  const recovered = c.episodes.filter(ep => ep.closedAt && eventInPeriod(ep.closedAt));
  const asOf = cutoff === end ? end - 1 : cutoff;
  const ongoing = c.episodes.filter(ep => Date.parse(ep.firstDetectedAt) <= asOf && (!ep.closedAt || Date.parse(ep.closedAt) > asOf));
  const relevant = new Set([...opened, ...recovered, ...ongoing].map(e => e.id));
  const complete = scheduleHistoryComplete && Date.parse(c.version.activatedAt!) <= start && cutoff === end &&
    covered === end - start && !missing && !indeterminate && actual.every(o => observedOccurrences.has(o.id));
  return { id: lambdaReportId(c.scout.id, c.version.version, cadence, start), cadence, interval: { start: iso(start), end: iso(end) },
    target: c.version.target, metric: c.version.metric, unit: c.version.unit, eligible, completeObservations: values.length,
    retainedObservations: retained.length, actualOccurrences: actual.length, scheduleHistoryComplete,
    incompleteObservations: eligible - values.length, indeterminate, coveredMinutes: covered / 60000, periodMinutes: (end - start) / 60000,
    minimum: values.length ? Math.min(...values) : null, maximum: values.length ? Math.max(...values) : null,
    total: complete && additive && c.version.unit === "Count" ? values.reduce((a,b) => a + b, 0) : null,
    opened: opened.length, recovered: recovered.length, ongoing: ongoing.length, expected: opportunities.size, missing, skipped, complete,
    investigations: c.follow.flatMap(h => h.executionId && relevant.has(h.episodeId) ? [h.executionId] : []) };
}
