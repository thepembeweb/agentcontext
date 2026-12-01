import { investigationContext } from "@agentcontext/agent-framework";
import type { LambdaMetric, LambdaResource, LambdaWindow, ModelJsonObject, ModelRequest, ModelToolCall, ProviderModelOutcome } from "@agentcontext/domain";
import { LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";

const versions: Record<string, number> = { "lambda-list": 2, "lambda-config": 2, "lambda-metrics": 2, "lambda-logs": 1, "search-published": 2 };
type Proposal = Omit<ModelToolCall, "modelCallId">;
/** Offline decisions are functions of the user input, authorised declarations and observed evidence. */
export function investigationDecision(request: Pick<ModelRequest, "messages" | "tools" | "modelCallId">, canFundNextTurn = true): ProviderModelOutcome {
  const c = investigationContext(request.messages);
  const next: Proposal[] = [];
  const turn = Number(request.modelCallId.slice(5));
  const finish = { kind: "structured", value: { action: "synthesize" } } as const;
  // Inventory, primary observations, one supporting-evidence replan, then synthesis.
  if (!canFundNextTurn || turn >= 4 || turn * 2 + 3 > c.maxSteps || !c.valid || c.objective === "unsupported") return finish;
  function propose(id: string, name: string, args: ModelJsonObject) {
    const tool = request.tools.find(t => t.id === name && t.version === versions[name]);
    if (tool && !c.values.has(id) && c.values.size + next.length < c.maxTools) next.push({ id, tool, arguments: args });
  }
  if (!c.values.has("inventory")) propose("inventory", "lambda-list", c.input.region ? { region: c.input.region } : {});
  else if (c.resolved) {
    c.targets.forEach((resource: LambdaResource, i) => {
      const target = { resourceId: resource.resourceId, region: resource.region };
      const metric = (label: string, name: LambdaMetric, window: LambdaWindow) => propose(label + i, "lambda-metrics", {
        ...target,
        metric: name, statistic: name === "Duration" ? "p95" : name === "ConcurrentExecutions" ? "Maximum" : "Sum",
        periodSeconds: c.periodSeconds, window: { ...window }
      });
      const config = () => propose("config" + i, "lambda-config", target);
      const logs = (category?: string) => propose("logs" + i, "lambda-logs", { ...target, window: { ...c.incident }, limit: 6, ...(category && { category }) });
      const primary = LambdaMetricsV2OutputDto.safeParse(c.values.get("incident" + i));
      const value = primary.success ? primary.data.summary.value : null;
      switch (c.objective) {
        case "duration": {
          metric("incident", "Duration", c.incident);
          if (!c.incidentOnly) metric("baseline", "Duration", c.baseline);
          config();
          const baseline = LambdaMetricsV2OutputDto.safeParse(c.values.get("baseline" + i));
          if (primary.success && (value === null || (baseline.success && baseline.data.summary.value !== null && value > baseline.data.summary.value))) logs("initialization");
          break;
        }
        case "errors":
          metric("incident", "Errors", c.incident);
          metric("denominator", "Invocations", c.incident);
          if (primary.success && !c.fleet && (value === null || value > 0)) logs(/timeout/i.test(c.input.question) ? "application-timeout" : undefined);
          break;
        case "throttling":
          metric("incident", "Throttles", c.incident);
          if (primary.success && value !== 0) { metric("concurrency", "ConcurrentExecutions", c.incident); config(); }
          break;
        case "telemetry": metric("incident", "Invocations", c.incident); if (primary.success) logs(); break;
        case "configuration": config(); break;
      }
    });
    if (!c.incidentOnly && (c.objective === "knowledge" || (c.objective === "duration" && c.values.has("incident0")))) {
      propose("knowledge", "search-published", { query: c.targets.map(r => r.name).join(" ") + " duration runbook" });
    }
  }
  return next.length ? { kind: "tool-calls", calls: next } : finish;
}
