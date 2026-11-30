import { nextTriggerDue, type TriggerOccurrence, type TriggerSchedule } from "./trigger";
import type { ScoutDefinition, ScoutEpisode, ScoutReading, ScoutVersion } from "./scout";

const day = 86400000;
const iso = (t: number) => new Date(t).toISOString();
type Follow = { episodeId: string; executionId: string | null };
type Context = { scout: ScoutDefinition; version: ScoutVersion; schedule: TriggerSchedule; anchor: number; now: number;
  readings: ScoutReading[]; episodes: ScoutEpisode[]; occurrences: TriggerOccurrence[]; follow: Follow[] };

/** UTC calendar rollovers define report identities. A replay materialises the same period from eligible retained rows. */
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

function lambdaReport(c: Context, cadence: "daily" | "weekly", start: number, end: number) {
  const cutoff = Math.min(c.now, end);
  const inPeriod = (utc: string) => Date.parse(utc) > start && Date.parse(utc) <= cutoff;
  const eventInPeriod = (utc: string) => Date.parse(utc) >= start && Date.parse(utc) < end && Date.parse(utc) <= cutoff;
  const rows = c.readings.filter(r => inPeriod(r.observation.window.end));
  const measured = rows.map(r => r.observation).filter(o => o.complete && o.value !== null);
  const values = measured.map(o => o.value!);
  const due = new Set(rows.map(r => Date.parse(r.observation.window.end)));
  let missing = 0, expected = 0;
  for (let at = nextTriggerDue(c.schedule, Math.max(start, c.anchor - 1), c.anchor); at && Date.parse(at) <= cutoff;
       at = nextTriggerDue(c.schedule, Date.parse(at), c.anchor)) {
    expected++;
    if (!due.has(Date.parse(at))) missing++;
  }
  const skipped = c.occurrences.filter(o => o.version === c.version.triggerVersion && o.status === "skipped" && inPeriod(o.dueAt)).length;
  let covered = 0, previousEnd = start, additive = true;
  for (const o of [...measured].sort((a,b) => a.window.start.localeCompare(b.window.start))) {
    const from = Date.parse(o.window.start), to = Date.parse(o.window.end);
    if (from < previousEnd) additive = false;
    covered += Math.max(0, to - Math.max(from, previousEnd));
    previousEnd = Math.max(to, previousEnd);
  }
  const opened = c.episodes.filter(ep => eventInPeriod(ep.firstDetectedAt));
  const recovered = c.episodes.filter(ep => ep.closedAt && eventInPeriod(ep.closedAt));
  const asOf = cutoff === end ? end - 1 : cutoff;
  const ongoing = c.episodes.filter(ep => Date.parse(ep.firstDetectedAt) <= asOf && (!ep.closedAt || Date.parse(ep.closedAt) > asOf));
  const relevant = new Set([...opened, ...recovered, ...ongoing].map(e => e.id));
  const indeterminate = rows.filter(r => r.assessment.verdict === "indeterminate").length;
  const complete = cutoff === end && covered === end - start && !missing && !skipped && !indeterminate;
  return { id: lambdaReportId(c.scout.id, c.version.version, cadence, start), cadence, interval: { start: iso(start), end: iso(end) },
    target: c.version.target, metric: c.version.metric, unit: c.version.unit, eligible: rows.length, completeObservations: measured.length,
    incompleteObservations: rows.length - measured.length, indeterminate, coveredMinutes: covered / 60000, periodMinutes: (end - start) / 60000,
    minimum: values.length ? Math.min(...values) : null, maximum: values.length ? Math.max(...values) : null,
    total: complete && additive && c.version.unit === "Count" ? values.reduce((a,b) => a + b, 0) : null,
    opened: opened.length, recovered: recovered.length, ongoing: ongoing.length, expected, missing, skipped, complete,
    investigations: c.follow.flatMap(h => h.executionId && relevant.has(h.episodeId) ? [h.executionId] : []) };
}
