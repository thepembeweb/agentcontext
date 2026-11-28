import {
  anchoredLambdaWindow, type LambdaMetric, type LambdaResource, type LambdaWindow, type ModelJsonObject, type ModelMessage,
  type ModelRequest, type ModelToolCall, type ProviderModelOutcome, type RequestedExecutionLimits
} from "@agentcontext/domain";
import { InvestigationInputDto, type InvestigationInput, type InvestigationReport } from "@agentcontext/contracts/investigation";
import { LambdaListOutputDto, LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";

export function investigationMessages(input: InvestigationInput, observedAt: string, limits: RequestedExecutionLimits): { role: "system" | "user"; text: string }[] {
  const { question, ...scope } = input;
  // This graph pins the scripted adapter. Its declared exposure is 8 input tokens and
  // 5 base microdollars + 2 per output token. Each scripted turn uses 6 + 4 tokens and 9 microdollars.
  const turns = Math.min(4, 1 + Math.floor(((limits.maxTotalTokens ?? Infinity) - 12) / 10),
    1 + Math.floor(((limits.maxCostUsdMicros ?? Infinity) - 13) / 9));
  return [{ role: "system", text: JSON.stringify({ scope, observedAt, turns, maxTools: limits.maxToolInvocations, maxSteps: limits.maxSteps }) },
  { role: "user", text: question }];
}
function interpret(question: string): InvestigationReport["objective"] {
  if (/runbook|published|knowledge/i.test(question)) return "knowledge";
  if (/throttl|concurren/i.test(question)) return "throttling";
  if (/error|fail|application timeout/i.test(question)) return "errors";
  if (/duration|slower|latency|initializ|cold start/i.test(question)) return "duration";
  if (/config|memory|runtime/i.test(question)) return "configuration";
  if (/telemetry|sufficien|additional evidence|overview/i.test(question)) return "telemetry";
  return "unsupported";
}
function windows(input: InvestigationInput, anchor: string) {
  const incident = input.incident ?? anchoredLambdaWindow({ minutes: 15 }, anchor, 300);
  const span = Date.parse(incident.end) - Date.parse(incident.start);
  const baseline = input.baseline ?? { start: new Date(Date.parse(incident.start) - span).toISOString(), end: incident.start };
  const periodSeconds = ([60, 300, 900] as const).find(seconds => span / (seconds * 1000) <= 24 &&
    span % (seconds * 1000) === 0 && Date.parse(incident.start) % (seconds * 1000) === 0 &&
    Date.parse(baseline.start) % (seconds * 1000) === 0);
  const comparable = Date.parse(baseline.end) <= Date.parse(incident.start) && Date.parse(baseline.end) - Date.parse(baseline.start) === span;
  return { incident, baseline, periodSeconds, comparable };
}
const hasWord = (sentence: string, word: string) => sentence.toLowerCase().split(/[^a-z0-9_-]+/u).includes(word.toLowerCase());
export function assessTarget(input: InvestigationInput, inventory: ReturnType<typeof LambdaListOutputDto.parse> | null) {
  const arns = input.question.match(/arn:[^\s,?!]+/gu) ?? [];
  const regions = [...new Set([...(input.question.match(/\b[a-z]{2}(?:-[a-z]+)+-\d\b/gu) ?? []), ...(input.region ? [input.region] : [])])];
  const visible = inventory?.functions.map(row => row.resource).filter(r =>
    regions.every(region => region === r.region) && arns.every(arn => arn === r.resourceId)) ?? [];
  const fleet = !input.resource && /\b(which|all|across)\b/i.test(input.question) && /functions|lambdas/i.test(input.question);
  const targets = visible.filter(r => input.resource ? [r.resourceId, r.name].includes(input.resource) :
    fleet || hasWord(input.question, r.name) || input.question.includes(r.resourceId));
  return { targets, fleet, resolved: fleet ? targets.length > 0 : targets.length === 1 };
}
export function investigationContext(messages: readonly ModelMessage[]) {
  const question = messages.find(m => m.role === "user");
  const frame = [...messages].reverse().find(m => m.role === "system");
  if (question?.role !== "user" || frame?.role !== "system") throw new Error("Missing investigation input");
  const { scope, observedAt, maxTools, maxSteps, turns } = JSON.parse(frame.text) as {
    scope: Omit<InvestigationInput, "question">; observedAt: string; maxTools: number; maxSteps: number; turns: number
  };
  const input = InvestigationInputDto.parse({ ...scope, question: question.text });
  const objective = interpret(input.question);
  const values = new Map(messages.flatMap(m => m.role === "tool" ? [[m.toolCallId, m.value] as const] : []));
  const inventory = LambdaListOutputDto.safeParse(values.get("inventory"));
  const selection = assessTarget(input, inventory.success ? inventory.data : null);
  const window = windows(input, observedAt);
  const valid = !!window.periodSeconds && Date.parse(window.incident.end) <= Date.parse(observedAt) &&
    (!(objective === "duration" || input.baseline) || window.comparable);
  return { input, observedAt, turns, maxTools, maxSteps, objective, values, ...selection, ...window, valid };
}

const versions: Record<string, number> = { "lambda-list": 2, "lambda-config": 2, "lambda-metrics": 2, "lambda-logs": 1, "search-published": 2 };
type Proposal = Omit<ModelToolCall, "modelCallId">;
/** Offline decisions are functions of the user input, authorised declarations and observed evidence. */
export function investigationDecision(request: Pick<ModelRequest, "messages" | "tools" | "modelCallId">): ProviderModelOutcome {
  const c = investigationContext(request.messages);
  const next: Proposal[] = [];
  const turn = Number(request.modelCallId.slice(5));
  const finish = { kind: "structured", value: { action: "synthesize" } } as const;
  // Inventory, primary observations, one supporting-evidence replan, then synthesis.
  if (turn >= c.turns || turn * 2 + 3 > c.maxSteps || !c.valid || c.objective === "unsupported") return finish;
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
        periodSeconds: c.periodSeconds!, window: { ...window }
      });
      const config = () => propose("config" + i, "lambda-config", target);
      const logs = (category?: string) => propose("logs" + i, "lambda-logs", { ...target, window: { ...c.incident }, limit: 6, ...(category && { category }) });
      const primary = LambdaMetricsV2OutputDto.safeParse(c.values.get("incident" + i));
      const value = primary.success ? primary.data.summary.value : null;
      switch (c.objective) {
        case "duration": {
          metric("incident", "Duration", c.incident);
          metric("baseline", "Duration", c.baseline);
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
    if (c.objective === "knowledge" || (c.objective === "duration" && c.values.has("incident0"))) {
      propose("knowledge", "search-published", { query: c.targets.map(r => r.name).join(" ") + " duration runbook" });
    }
  }
  return next.length ? { kind: "tool-calls", calls: next } : finish;
}
