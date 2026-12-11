import { InvestigationReportDto } from "./investigation";
import { LambdaConfigOutputDto, LambdaMetricsV2OutputDto } from "./lambda-tools";
import { investigationObjective, investigationWindows, lambdaResource, taskMonitoringLimits,
  type ModelJson, type TaskEvidenceReference, type TaskMetricObservation, type TriggerVersion, type VersionedReference } from "@agentcontext/domain";
import type { ExecutionRecord, ToolInvocationResource } from "@agentcontext/domain/execution";

export type ConsumedTaskEvidence = { invocationId: string; ref: string; result: {
  attemptId: string; connectorId: string | null; tool: VersionedReference;
  resource?: ToolInvocationResource | undefined; value: ModelJson;
} };

const sameWindow = (a: { start: string; end: string } | null, b: { start: string; end: string }) => a?.start === b.start && a.end === b.end;

export function nativeTaskMonitoringEvidence(raw: unknown, execution: ExecutionRecord, pin: TriggerVersion, consumed: readonly ConsumedTaskEvidence[]) {
  const observations: TaskMetricObservation[] = [], report: TaskEvidenceReference[] = [];
  const empty = { observations, report };
  const parsed = InvestigationReportDto.safeParse(raw);
  const target = pin.bindings[0], question = pin.input.investigation?.question;
  const resource = target?.region && lambdaResource(target.providerResourceId, target.region);
  if (!parsed.success || !target || !resource || !question || execution.status !== "succeeded" ||
      execution.trigger?.version !== pin.version || parsed.data.executionId !== execution.id ||
      parsed.data.question !== question || parsed.data.observedAt !== execution.createdAt || parsed.data.mode !== "simulated-graph") return empty;
  const sameResource = (r: { resourceId: string; region: string } | null) => r?.resourceId === target.providerResourceId && r.region === target.region;
  const objective = investigationObjective(question);
  const window = investigationWindows({ question }, execution.createdAt, objective === "duration");
  const base = { resourceId: target.providerResourceId, region: resource.region, observedAt: execution.createdAt };
  if (parsed.data.objective !== objective || !["observed", "partial"].includes(parsed.data.status)) return empty;
  for (const link of parsed.data.evidence) {
    if (!sameResource(link.resource)) continue;
    const entries = consumed.filter(entry => entry.invocationId === link.invocationId && entry.result.attemptId === link.attemptId && entry.ref === link.resultRef);
    const entry = entries.length === 1 ? entries[0] : undefined;
    if (!entry || entry.ref !== "tool:" + entry.result.attemptId || entry.result.connectorId !== target.connectorId ||
        entry.result.resource?.id !== target.providerResourceId || entry.result.resource.region !== target.region ||
        entry.result.tool.id !== link.tool.id || entry.result.tool.version !== link.tool.version) continue;
    const evidence: TaskEvidenceReference = { ...base, source: "tool", ref: entry.ref, invocationId: entry.invocationId, window: link.window };
    if (link.tool.id === "lambda-config" && link.tool.version === 2 && !link.window &&
        pin.bindings.some(b => b.capability === "lambda:configuration")) {
      const config = LambdaConfigOutputDto.safeParse(entry.result.value);
      if (config.success && sameResource(config.data.resource) && config.data.observedAt === execution.createdAt &&
          config.data.tool.id === link.tool.id && config.data.tool.version === link.tool.version) report.push(evidence);
    }
    if (link.tool.id !== "lambda-metrics" || link.tool.version !== 2 || !window.valid || !sameWindow(link.window, window.incident) ||
        !pin.bindings.some(b => b.capability === "cloudwatch:metrics")) continue;
    const metric = LambdaMetricsV2OutputDto.safeParse(entry.result.value);
    if (!metric.success) continue;
    const m = metric.data;
    if (!sameResource(m.resource) || m.observedAt !== execution.createdAt || m.tool.id !== link.tool.id || m.tool.version !== link.tool.version ||
        !sameWindow(m.window, window.incident) || m.periodSeconds !== window.periodSeconds || !m.summary.complete) continue;
    report.push(evidence);
    const duration = m.metric === "Duration" && m.statistic === "p95" && objective === "duration";
    if (duration && m.summary.value !== null)
      observations.push({ metric: "lambda.duration.p95", value: m.summary.value, evidence });
    if ((duration || (objective === "errors" && m.metric === "Errors" && m.statistic === "Sum")) && m.summary.errorRate !== null)
      observations.push({ metric: "lambda.errorRate", value: m.summary.errorRate, evidence });
  }
  return { observations, report: [...new Map(report.map(e => [e.ref, e])).values()].slice(0, taskMonitoringLimits.evidence) };
}
