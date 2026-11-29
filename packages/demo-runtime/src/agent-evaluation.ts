import type { TaskProjection } from "@agentcontext/domain";
import { KnowledgeAnswerDto } from "@agentcontext/contracts/knowledge-assistant";
import { InvestigationReportDto, PublishedSearchOutputDto } from "@agentcontext/contracts/investigation";
import { LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";
import type { InMemoryToolResults } from "@agentcontext/adapters-mock/execution";
import { JiraTaskResultDto } from "@agentcontext/contracts/jira-write";

/** Only allowlisted semantic facts leave the protected publication boundary. */
export function projectEvaluationTask(raw: unknown, executionId: string, consumed: ReturnType<InMemoryToolResults["consumed"]>): TaskProjection | null {
  const answer = KnowledgeAnswerDto.safeParse(raw);
  if (answer.success && answer.data.executionId === executionId) {
    const a = answer.data;
    return { mode: a.mode, outcome: a.status, revisions: a.evidence.map(e => e.citation.revisionId), charts: [],
      excerpts: a.evidence.map(e => e.citation.excerpt), answer: a.claims.map(c => c.text).join(" ") || a.evidenceGaps.join(" ") || null };
  }
  const report = InvestigationReportDto.safeParse(raw);
  if (report.success && report.data.executionId === executionId) {
    const r = report.data;
    const evidence = new Map(r.evidence.map(e => [e.id, consumed.find(v => v.invocationId === e.invocationId && v.ref === e.resultRef &&
      v.result.attemptId === e.attemptId && v.result.tool.id === e.tool.id && v.result.tool.version === e.tool.version)?.result]));
    if ([...evidence.values()].some(v => !v)) return null;
    for (const link of r.citations) {
      const result = evidence.get(link.evidence);
      const parsed = PublishedSearchOutputDto.safeParse(result?.value);
      if (result?.tool.id !== "search-published" || !parsed.success ||
          !parsed.data.citations.some(c => JSON.stringify(c) === JSON.stringify(link.citation))) return null;
    }
    const charts = [];
    for (const chart of r.charts) {
      const result = chart.evidence.length === 1 && evidence.get(chart.evidence[0]!);
      if (!result || result.tool.id !== "lambda-metrics" || result.tool.version !== 2) return null;
      const metric = LambdaMetricsV2OutputDto.safeParse(result.value);
      if (!metric.success) return null;
      const m = metric.data;
      if (JSON.stringify(chart.resource) !== JSON.stringify(m.resource) || JSON.stringify(chart.window) !== JSON.stringify(m.window) ||
          chart.statistic !== m.statistic || chart.metric !== m.metric || chart.unit !== m.unit || chart.periodSeconds !== m.periodSeconds ||
          JSON.stringify(chart.points) !== JSON.stringify(m.datapoints)) return null;
      if (m.datapoints.some(p => p.value !== null)) charts.push(chart);
    }
    return { mode: r.mode, outcome: r.status, revisions: r.citations.map(e => e.citation.revisionId),
      charts: charts.map(c => ({ resourceId: c.resource.resourceId, metric: c.metric })), excerpts: r.citations.map(c => c.citation.excerpt), answer: r.summary };
  }
  const issue = JiraTaskResultDto.safeParse(raw);
  return issue.success && issue.data.executionId === executionId ? { mode: "simulated-graph", outcome: "issue-published", revisions: [], charts: [], excerpts: [], answer: null } : null;
}
