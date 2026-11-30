import { LambdaMonitoringResultDto } from "@agentcontext/contracts/lambda-scout";
import { lambdaSignal } from "@agentcontext/domain";
import type { ScoutEvidence, ScoutVersion, ScoutWindow } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { ProtectedToolResult } from "@agentcontext/ports/execution";
import { PlatformNotFoundError } from "@agentcontext/application";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";

// Controlled integration fixture: count measured minutes in one verified series returned by the existing investigator.
export function scoutFixtureEvidence(raw: unknown, execution: ExecutionRecord, v: ScoutVersion, window: ScoutWindow,
  consumed: { invocationId: string; ref: string; result: ProtectedToolResult }[]): ScoutEvidence | null {
  const parsed = InvestigationReportDto.safeParse(raw);
  const unavailable = () => new PlatformNotFoundError("Scout source unavailable");
  if (!parsed.success || parsed.data.mode !== "simulated-graph" || parsed.data.executionId !== execution.id ||
      parsed.data.observedAt !== execution.createdAt) throw unavailable();
  const matched: ScoutEvidence[] = [];
  for (const link of parsed.data.evidence) {
    if (link.tool.id !== "lambda-metrics" || link.tool.version !== 2 || link.resource?.resourceId !== v.target.resourceId ||
        link.resource.region !== v.target.region || link.window?.start !== window.start || link.window.end !== window.end) continue;
    const entry = consumed.find(r => r.invocationId === link.invocationId && r.result.attemptId === link.attemptId && r.ref === link.resultRef);
    if (!entry || entry.result.connectorId !== v.target.connectorId || entry.result.resource?.id !== v.target.resourceId ||
        entry.result.resource.region !== v.target.region || entry.result.tool.id !== link.tool.id ||
        entry.result.tool.version !== link.tool.version) throw unavailable();
    const sample = LambdaMetricsV2OutputDto.safeParse(entry.result.value);
    if (!sample.success) throw unavailable();
    const m = sample.data;
    if (m.tool.id !== link.tool.id || m.tool.version !== link.tool.version || m.observedAt !== execution.createdAt ||
        m.resource.resourceId !== v.target.resourceId || m.resource.region !== v.target.region || m.window.start !== window.start ||
        m.window.end !== window.end) throw unavailable();
    if (m.metric === "Errors" && m.statistic === "Sum") {
      matched.push({ metric: "verified-minutes", unit: "Minutes", target: v.target, window: m.window, observedAt: m.observedAt,
        value: m.summary.observedMinutes, samples: m.datapoints.length, complete: m.summary.complete, refs: [entry.ref] });
    }
  }
  return matched.length === 1 ? matched[0]! : null;
}

type Consumed = { invocationId: string; ref: string; result: ProtectedToolResult };
export function lambdaScoutEvidence(raw: unknown, e: ExecutionRecord, entries: Consumed[]) {
  const artifact = LambdaMonitoringResultDto.safeParse(raw);
  if (!artifact.success || entries.length !== 1) return null;
  const { input, evidence, executionId } = artifact.data;
  const { result, ref, invocationId } = entries[0]!;
  if (executionId !== e.id || input.scoutId !== "scout-" + input.triggerId || e.trigger?.triggerId !== input.triggerId ||
      e.trigger.occurrenceId !== input.occurrenceId || e.trigger.version !== input.triggerVersion ||
      ref !== evidence.resultRef || ref !== "tool:" + evidence.attemptId || result.attemptId !== evidence.attemptId ||
      invocationId !== evidence.invocationId || result.connectorId !== input.target.connectorId ||
      result.resource?.id !== input.target.resourceId || result.resource.region !== input.target.region ||
      result.tool.id !== "lambda-metrics" || result.tool.version !== 2) return null;
  const parsed = LambdaMetricsV2OutputDto.safeParse(result.value);
  if (!parsed.success) return null;
  const m = parsed.data, signal = lambdaSignal(input.signal);
  if (m.tool.id !== result.tool.id || m.tool.version !== result.tool.version || m.resource.resourceId !== input.target.resourceId ||
      m.resource.region !== input.target.region || m.metric !== signal.metric || m.statistic !== signal.statistic ||
      m.periodSeconds !== input.periodSeconds || m.window.start !== input.window.start || m.window.end !== input.window.end ||
      m.observedAt !== e.createdAt || Date.parse(m.observedAt) < Date.parse(m.window.end)) return null;
  const value = input.signal === "ErrorRate" ? m.summary.errorRate : m.summary.value;
  const observation: ScoutEvidence = { target: input.target, window: m.window, observedAt: m.observedAt,
    metric: input.signal, unit: signal.unit, value, samples: m.datapoints.filter(p => p.observedMinutes > 0).length,
    complete: m.summary.complete && value !== null, refs: [ref] };
  return { input, observation };
}
