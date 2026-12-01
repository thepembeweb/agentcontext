import { lambdaStatisticAllowed } from "@agentcontext/domain";
import type { ArtifactExact } from "./artifact";
import { InvestigationReportDto, type InvestigationReport } from "./investigation";

// Local presentation values only. Persisted report DTOs remain authoritative.
export type ReportCell = string | number | null;
export interface ReportTable { title: string; columns: string[]; rows: ReportCell[][] }
export interface ReportChart {
  kind: "line" | "bar"; title: string; horizontal: string; vertical: string; unit: string;
  points: { label: string; value: number | null; observedMinutes?: number }[];
  description: string; coverage: string; evidence: string[];
}
export interface ReportView {
  title: string; window: { start: string; end: string } | null;
  sections: { heading: string; items: string[] }[]; tables: ReportTable[]; charts: ReportChart[];
}
const chartDto = InvestigationReportDto.shape.charts.element;
export function investigationChart(input: unknown): ReportChart | null {
  const parsed = chartDto.safeParse(input);
  if (!parsed.success) return null;
  const c = parsed.data, start = Date.parse(c.window.start), step = c.periodSeconds * 1000;
  const periodMinutes = c.periodSeconds / 60;
  const points = [...c.points].sort((a, b) => a.start.localeCompare(b.start));
  if (c.title.length > 200 || c.unit !== (c.metric === "Duration" ? "Milliseconds" : "Count") ||
      !lambdaStatisticAllowed(c.metric, c.statistic) || start % step !== 0 ||
      Date.parse(c.window.end) - start !== points.length * step ||
      c.coverage.expectedMinutes !== points.length * periodMinutes ||
      c.coverage.observedMinutes !== points.reduce((n, p) => n + p.observedMinutes, 0) ||
      c.coverage.complete !== (c.coverage.expectedMinutes === c.coverage.observedMinutes) ||
      points.some((p, i) => Date.parse(p.start) !== start + i * step || p.observedMinutes > periodMinutes ||
        (p.observedMinutes === 0 && p.value !== null) ||
        (c.unit === "Count" && p.value !== null && !Number.isSafeInteger(p.value)))) return null;
  return { kind: "line", title: c.title, horizontal: "UTC bucket", vertical: c.statistic, unit: c.unit,
    points: points.map(p => ({ label: p.start, value: p.value, observedMinutes: p.observedMinutes })),
    description: [c.resource.name, c.resource.region, c.metric, c.periodSeconds + "s buckets"].join(" · "),
    coverage: c.window.start + " – " + c.window.end + " UTC · " + (c.coverage.complete ? "Complete" : "Partial") +
      " coverage (" + c.coverage.observedMinutes + "/" + c.coverage.expectedMinutes + " minutes)", evidence: c.evidence };
}
export function chartTable(c: ReportChart): ReportTable {
  return { title: c.title, columns: [c.horizontal, c.vertical + " (" + c.unit + ")", ...(c.kind === "line" ? ["Observed minutes"] : [])],
    rows: c.points.map(p => [p.label, p.value, ...(p.observedMinutes === undefined ? [] : [p.observedMinutes])]) };
}
function investigationView(r: InvestigationReport): ReportView {
  const findings = (items: InvestigationReport["observations"]) => items.map(f => f.text + " (" + f.evidence.join(", ") + ")");
  const charts = r.charts.flatMap(c => {
    if (r.charts.some(other => other !== c && other.id === c.id)) return [];
    const chart = investigationChart(c);
    if (!chart) return [];
    const matches = (w: InvestigationReport["incident"]) => w?.start === c.window.start && w.end === c.window.end;
    const period = matches(r.incident) ? "Incident" : matches(r.baseline) ? "Baseline" : c.window.start;
    return [{ ...chart, title: period + " · " + chart.title }];
  });
  const periods = [r.incident && "Incident · " + r.incident.start + " – " + r.incident.end,
    r.baseline && "Baseline · " + r.baseline.start + " – " + r.baseline.end].filter(p => p !== null);
  return { title: "Lambda Insights investigation", window: r.incident, charts, sections: [
    { heading: "Investigation summary", items: [r.question, r.summary] },
    { heading: "Scope", items: [...r.resources.map(t => t.name + " · " + t.accountId + " · " + t.region + " · " + t.resourceId),
      ...periods, "Observed at " + r.observedAt] },
    { heading: "Confirmed observations", items: findings(r.observations) },
    { heading: "Hypotheses", items: findings(r.hypotheses) },
    { heading: "Recommendations", items: r.recommendations },
    { heading: "Evidence gaps", items: [...r.evidenceGaps, ...(charts.length < r.charts.length ? ["Chart data unavailable."] : [])] },
    { heading: "Evidence references", items: r.evidence.map(e => [e.id, e.tool.id + " v" + e.tool.version, e.dataset, e.invocationId,
      e.resource?.resourceId, e.window && e.window.start + " – " + e.window.end].filter(Boolean).join(" · ")) },
    { heading: "Knowledge citations", items: r.citations.map(({ evidence, citation: c }) =>
      [evidence, c.headingPath.join(" / "), c.excerpt, c.workspaceId, c.collectionId, c.documentId, c.revisionId, c.chunkId].join(" · ")) }
  ], tables: r.comparisons.length ? [{ title: "Duration comparison", columns: ["Statistic", "Unit", "Baseline", "Incident", "Change", "Change (%)", "Evidence"],
    rows: r.comparisons.map(c => [c.statistic, c.unit, c.baseline, c.incident, c.change, c.percentChange, c.evidence.join(", ")]) }] : [] };
}
export function projectReport(exact: ArtifactExact): ReportView {
  if (exact.kind === "lambda-investigation") return investigationView(exact.content);
  const r = exact.content;
  const counts = [{ label: "Opened", value: r.opened }, { label: "Recovered", value: r.recovered }, { label: "Ongoing", value: r.ongoing }];
  return { title: "Lambda Scout " + r.cadence + " summary", window: r.interval,
    sections: [
      { heading: "Operational summary", items: [r.metric + " (" + r.unit + ") · Observations " + r.retainedObservations + " · " +
        r.coveredMinutes + " minutes covered", r.target.resourceId + " · " + r.target.region, r.interval.start + " – " + r.interval.end + " UTC",
        r.scheduled ? "Scheduling receipt recorded" : "No scheduling receipt recorded"] },
      { heading: "Coverage", items: [r.coveredMinutes + " of " + r.periodMinutes + " minutes covered",
        r.scheduleHistoryComplete ? "Scheduling history complete" : "Partial scheduling history. Expected opportunities are a lower bound."] },
      { heading: "Investigation references", items: r.investigations }
    ], tables: [
      { title: "Monitoring coverage", columns: ["Measure", "Count"], rows: [
        ["Expected opportunities", r.expected], ["Actual occurrences", r.actualOccurrences], ["Retained observations", r.retainedObservations],
        ["Missing observations", r.missing], ["Skipped occurrences", r.skipped], ["Distinct windows", r.eligible],
        ["Complete observations", r.completeObservations], ["Incomplete observations", r.incompleteObservations], ["Indeterminate assessments", r.indeterminate]] },
      { title: "Window measurements", columns: ["Measure", r.metric + " (" + r.unit + ")"],
        rows: [["Minimum", r.minimum], ["Maximum", r.maximum], ["Period total", r.total]] }
    ], charts: [{ kind: "bar", title: "Anomaly episodes", horizontal: "Episode state", vertical: "Episodes", unit: "Count",
      points: counts, description: "Transitions during the reporting period and ongoing episodes at cutoff.",
      coverage: r.complete ? "Complete report" : "Partial report", evidence: [] }] };
}
