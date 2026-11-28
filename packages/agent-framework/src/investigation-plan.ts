import {
  type LambdaWindow, type ModelJson, type ModelMessage, type ModelToolCall, type RequestedExecutionLimits, type VersionedReference
} from "@agentcontext/domain";
import { InvestigationInputDto, PublishedSearchInputDto, type InvestigationInput, type InvestigationReport } from "@agentcontext/contracts/investigation";
import { LambdaConfigInputDto, LambdaListInputDto, LambdaListOutputDto, LambdaLogsInputDto, LambdaMetricsV2InputDto } from "@agentcontext/contracts/lambda-tools";
import { GraphExecutionError } from "@agentcontext/domain/execution";
import { investigationWindows } from "./investigation-window";

export function investigationMessages(input: InvestigationInput, observedAt: string, limits: RequestedExecutionLimits): { role: "system" | "user"; text: string }[] {
  const { question, ...scope } = input;
  const objective = interpret(question);
  const observation = investigationWindows(input, observedAt, objective === "duration");
  return [{ role: "system", text: JSON.stringify({ scope, observedAt, objective, observation,
    maxTools: limits.maxToolInvocations, maxSteps: limits.maxSteps }) },
  { role: "user", text: question }];
}
function interpret(question: string): InvestigationReport["objective"] {
  if (/runbook|published|knowledge/i.test(question)) return "knowledge";
  if (/last modifi(?:ed|cation)|(?:current|configured) reserved concurrency/i.test(question) && !/throttl/i.test(question)) return "configuration";
  if (/throttl|concurren/i.test(question)) return "throttling";
  if (/error|fail|application timeout/i.test(question)) return "errors";
  if (/duration|slower|latency|initializ|cold start/i.test(question)) return "duration";
  if (/config|memory|runtime/i.test(question)) return "configuration";
  if (/telemetry|sufficien|additional evidence|overview/i.test(question)) return "telemetry";
  return "unsupported";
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
function initialContext(messages: readonly ModelMessage[]) {
  const question = messages.find(m => m.role === "user");
  const frame = [...messages].reverse().find(m => m.role === "system");
  if (question?.role !== "user" || frame?.role !== "system") throw new GraphExecutionError("INVALID_GRAPH_STATE");
  const { scope, observedAt, maxTools, maxSteps } = JSON.parse(frame.text) as {
    scope: Omit<InvestigationInput, "question">; observedAt: string; maxTools: number; maxSteps: number
  };
  const input = InvestigationInputDto.parse({ ...scope, question: question.text });
  const objective = interpret(input.question);
  const window = investigationWindows(input, observedAt, objective === "duration");
  return { input, observedAt, maxTools, maxSteps, objective, ...window, ...assessTarget(input, null),
    evidenceIds: new Map<string, string>(), values: new Map<string, ModelJson>() };
}
type Context = ReturnType<typeof initialContext>;
const reject = (): never => { throw new GraphExecutionError("INVALID_TOOL_RESPONSE"); };

function sameWindow(left: unknown, right: LambdaWindow) {
  return typeof left === "object" && left !== null && "start" in left && left.start === right.start &&
    "end" in left && left.end === right.end;
}

// Roles describe one piece of evidence for one resolved member. Caller-selected proposal IDs are opaque.
function evidenceRole(c: Context, call: ModelToolCall): string {
  if (!c.valid || c.objective === "unsupported") return reject();
  const args = call.arguments;
  if (call.tool.id === "lambda-list" && call.tool.version === 2) {
    const parsed = LambdaListInputDto.safeParse(args);
    if (!parsed.success || parsed.data.region !== c.input.region) return reject();
    return "inventory";
  }
  if (!c.resolved) return reject();
  if (call.tool.id === "search-published" && call.tool.version === 2) {
    const parsed = PublishedSearchInputDto.safeParse(args);
    if (!parsed.success || !["knowledge", "duration", "errors", "throttling", "telemetry"].includes(c.objective) ||
        !c.targets.some(r => hasWord(parsed.data.query, r.name))) return reject();
    const topics: Partial<Record<Context["objective"], RegExp>> = {
      duration: /duration|latency|initialization|cold[- ]start|performance/i,
      errors: /error|failure|timeout/i, throttling: /throttl|concurrency|capacity/i,
      telemetry: /metric|telemetry|monitor|logs?/i, knowledge: /architecture|lambda|duration|operat|published/i
    };
    if (!/runbook|troubleshoot|guidance/i.test(parsed.data.query) &&
        !topics[c.objective]?.test(parsed.data.query)) return reject();
    return "knowledge";
  }
  const i = c.targets.findIndex(r => r.resourceId === args.resourceId && r.region === args.region);
  if (i < 0) return reject();
  switch (call.tool.id + "@" + call.tool.version) {
    case "lambda-config@2":
      if (!LambdaConfigInputDto.safeParse(args).success || c.objective === "knowledge") return reject();
      return "config" + i;
    case "lambda-logs@1": {
      const parsed = LambdaLogsInputDto.safeParse(args);
      if (!parsed.success || !sameWindow(parsed.data.window, c.incident)) return reject();
      const allowed: readonly string[] = { duration: ["report", "initialization"], errors: ["report", "application-timeout", "application-error"],
        throttling: ["report", "throttle"], telemetry: ["report", "application-timeout", "application-error", "initialization", "throttle"],
        configuration: [], knowledge: [] }[c.objective];
      const category = parsed.data.category;
      if (category ? !allowed.includes(category) : !["errors", "telemetry"].includes(c.objective)) return reject();
      return "logs" + i;
    }
    case "lambda-metrics@2": {
      const parsed = LambdaMetricsV2InputDto.safeParse(args);
      if (!parsed.success || parsed.data.periodSeconds !== c.periodSeconds) return reject();
      const { metric, statistic, window } = parsed.data;
      if (metric === "Duration" && statistic === "p95" && c.objective === "duration" && sameWindow(window, c.baseline)) return "baseline" + i;
      if (!sameWindow(window, c.incident)) return reject();
      if ((c.objective === "duration" && metric === "Duration" && statistic === "p95") ||
          (c.objective === "errors" && metric === "Errors") || (c.objective === "throttling" && metric === "Throttles") ||
          (c.objective === "telemetry" && metric === "Invocations")) return "incident" + i;
      if (metric === "Invocations" && ["duration", "errors", "throttling"].includes(c.objective)) return "denominator" + i;
      if (metric === "Errors" && c.objective === "duration") return "errors" + i;
      if (metric === "ConcurrentExecutions" && c.objective === "throttling") return "concurrency" + i;
      return reject();
    }
    default: return reject();
  }
}

function classifyBatch(c: Context, calls: readonly ModelToolCall[], turn: number, steps: number) {
  if (!calls.length || turn >= 4 || steps + 3 > c.maxSteps || c.evidenceIds.size + calls.length > c.maxTools) return reject();
  const ids = new Set(c.evidenceIds.keys()), roles = new Set(c.evidenceIds.values());
  return calls.map(call => {
    if (call.modelCallId !== "turn-" + turn || ids.has(call.id)) return reject();
    const role = evidenceRole(c, call);
    if (roles.has(role)) return reject();
    ids.add(call.id);
    roles.add(role);
    return role;
  });
}

export function validateInvestigationCalls(c: Context, calls: readonly ModelToolCall[], declarations: readonly VersionedReference[],
  turn: number, steps: number) {
  for (const { tool } of calls) {
    if (!declarations.some(t => t.id === tool.id && t.version === tool.version)) return reject();
  }
  classifyBatch(c, calls, turn, steps);
}

/** Rebuild semantic roles from correlated declarations and results in checkpoint order. */
export function investigationContext(messages: readonly ModelMessage[]) {
  const c = initialContext(messages);
  const pending = new Map<string, string>();
  let batches = 0;
  for (const message of messages) {
    if (message.role === "assistant" && "toolCalls" in message) {
      if (pending.size) return reject();
      batches++;
      const roles = classifyBatch(c, message.toolCalls, batches, 2 * batches);
      for (const [i, call] of message.toolCalls.entries()) {
        pending.set(call.id, roles[i]!);
        c.evidenceIds.set(call.id, roles[i]!);
      }
    } else if (message.role === "tool") {
      const role = pending.get(message.toolCallId);
      if (!role) return reject();
      pending.delete(message.toolCallId);
      c.values.set(role, message.value);
      if (role === "inventory") Object.assign(c, assessTarget(c.input, LambdaListOutputDto.parse(message.value)));
    }
  }
  if (pending.size) return reject();
  return c;
}
