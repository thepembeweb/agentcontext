import { nativeTaskMonitoringEvidence } from "@agentcontext/contracts";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { LambdaMetricsPayloadDto } from "@agentcontext/contracts/lambda-tools";
import { syntheticLambdaMetrics } from "@agentcontext/adapters-mock/execution";
import { investigationObjective, investigationResourceVisible, investigationWindows, lambdaResource, type TaskEvidenceReference,
  type TaskMetricObservation, type TriggerVersion } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { ProtectedToolResult } from "@agentcontext/ports/execution";

type Consumed = { invocationId: string; ref: string; result: ProtectedToolResult };
export function taskMonitoringEvidence(raw: unknown, execution: ExecutionRecord, pin: TriggerVersion, consumed: Consumed[], replay: boolean) {
  if (!replay) return nativeTaskMonitoringEvidence(raw,execution,pin,consumed);
  const observations: TaskMetricObservation[] = [], report: TaskEvidenceReference[] = [];
  const empty = { observations, report };
  const parsed = InvestigationReportDto.safeParse(raw);
  const target = pin.bindings[0], question = pin.input.investigation?.question;
  const resource = target?.region && lambdaResource(target.providerResourceId, target.region);
  if (!parsed.success || !target || !resource || resource.region === "af-south-1" || !question || execution.status !== "succeeded" ||
    execution.trigger?.version !== pin.version || parsed.data.executionId !== execution.id ||
    parsed.data.question !== question || parsed.data.observedAt !== execution.createdAt ||
    parsed.data.mode !== "browser-replay") return empty;
  const objective = investigationObjective(question);
  const window = investigationWindows({ question }, execution.createdAt, objective === "duration");
  const base = { resourceId: target.providerResourceId, region: resource.region, observedAt: execution.createdAt };
  // Browser-only fixture on the exact consented checkout resource. It has no provider invocation or native tool reference.
  if (consumed.length || !/\bcheckout\b/iu.test(question) || !target.providerResourceId.endsWith(":checkout") || !investigationResourceVisible(question, base) ||
      !window.valid || objective === "knowledge" || objective === "unsupported") return empty;
  const ref: TaskEvidenceReference = { ...base, source: "browser-replay", ref: parsed.data.id,
    invocationId: null, window: objective === "configuration" ? null : window.incident };
  if (objective === "configuration" && pin.bindings.some(b => b.capability === "lambda:configuration")) report.push(ref);
  if (!pin.bindings.some(b => b.capability === "cloudwatch:metrics")) return empty;
  const statistic = objective === "duration" ? "p95" : "Sum";
  const metric = { configuration: undefined, duration: "Duration", errors: "Errors", throttling: "Throttles", telemetry: "Invocations" } as const;
  if (objective !== "configuration") {
    const replay = LambdaMetricsPayloadDto.safeParse(syntheticLambdaMetrics(resource, "checkout",
      { metric: metric[objective], statistic, periodSeconds: window.periodSeconds, window: window.incident }));
    if (replay.success && replay.data.summary.complete) {
      const { value, errorRate } = replay.data.summary;
      report.push(ref);
      if (objective === "duration" && value !== null) observations.push({ metric: "lambda.duration.p95", value, evidence: ref });
      if (["duration", "errors"].includes(objective) && errorRate !== null) observations.push({ metric: "lambda.errorRate", value: errorRate, evidence: ref });
    }
  }
  return empty;
}
