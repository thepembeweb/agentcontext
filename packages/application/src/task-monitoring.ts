import { investigationObjective, investigationWindows, sha256, taskConditionMetrics, type AgentTaskConfiguration, type NotificationIntent,
  type TaskCondition, type TaskConditionState, type TaskEvaluation, type TaskEvidenceReference, type TaskMetricObservation,
  taskVersionId, type TaskPredicate, type TaskRunReservation, type TriggerVersion } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { TriggerState } from "@agentcontext/ports";
import { ExecutionNotFoundError, ExecutionProfileUnavailableError, type ExecutionService } from "./execution-service";
import type { TriggerAuthority } from "./trigger-authority";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import { PlatformInvalidInputError, PlatformNotFoundError } from "./workspaces";

export interface MonitoringEvidence { observations: TaskMetricObservation[]; report: TaskEvidenceReference[] }
const unavailable: MonitoringEvidence = { observations: [], report: [] };
export const monitors = (config: AgentTaskConfiguration) => config.condition.kind !== "unconditional" || config.notificationPolicy.kind !== "none";

export function validateTaskMonitoring(config: AgentTaskConfiguration, pin: TriggerVersion, now: number) {
  if (!monitors(config) && config.stopRule.kind === "schedule") return;
  const metrics = [...new Set(taskConditionMetrics(config.condition))];
  const policy = config.notificationPolicy;
  if ((policy.kind === "recurring_report" && (metrics.length > 0 || !["interval", "calendar"].includes(config.trigger.schedule.kind))) ||
      (policy.kind !== "none" && policy.kind !== "recurring_report" && !metrics.length) ||
      (config.stopRule.kind === "after_match" && (!metrics.length || policy.kind === "none" || config.trigger.schedule.kind === "once")) ||
      config.trigger.schedule.kind === "webhook") throw new PlatformInvalidInputError("Incompatible task condition, schedule, delivery or stop rule");
  const { question } = pin.input.investigation!;
  const objective = investigationObjective(question);
  if (metrics.length && (!pin.bindings.some(b => b.capability === "cloudwatch:metrics") ||
      !pin.composition.tools.some(t => t.tool.id === "lambda-metrics" && t.tool.version === 2) ||
      metrics.some(metric => metric === "lambda.duration.p95" ? objective !== "duration" : !["duration", "errors"].includes(objective)) ||
      !investigationWindows({ question }, new Date(now).toISOString(), objective === "duration").valid)) {
    throw new PlatformInvalidInputError("Task question and authorised tools must support the selected metric window");
  }
  if (policy.kind === "recurring_report" && ["knowledge", "unsupported"].includes(objective))
    throw new PlatformInvalidInputError("Recurring reports require a supported Lambda investigation question");
}

export function monitoringAccessUnavailable(error: unknown) {
  return error instanceof ExecutionNotFoundError || error instanceof ExecutionProfileUnavailableError || error instanceof PlatformNotFoundError ||
    error instanceof AuthorisationDeniedError || error instanceof AuthorisationStateChangedError;
}

function compare(operator: Extract<TaskPredicate, { kind: "threshold" }>["operator"], left: number, right: number) {
  switch (operator) {
    case "gt": return left > right;
    case "gte": return left >= right;
    case "lt": return left < right;
    case "lte": return left <= right;
    case "eq": return left === right;
  }
}

export function evaluateTaskCondition(condition: TaskCondition, evidence: MonitoringEvidence, evaluatedAt: string,
  failure?: TaskEvaluation["reason"]): TaskEvaluation {
  const evaluation: TaskEvaluation = { verdict: "indeterminate", reason: failure ?? "EVIDENCE_INCOMPLETE", evaluatedAt,
    predicates: [], evidence: [], transition: "unchanged", episodeId: null, notificationId: null };
  if (failure) return evaluation;
  function evaluate(p: TaskPredicate): TaskEvaluation["verdict"] {
    if (p.kind === "threshold") {
      const values = evidence.observations.filter(value => value.metric === p.metric);
      const value = values.length === 1 && Number.isFinite(values[0]!.value) ? values[0]! : undefined;
      const verdict = !value ? "indeterminate" : compare(p.operator, value.value, p.value) ? "match" : "no-match";
      if (value && !evaluation.evidence.some(e => e.ref === value.evidence.ref)) evaluation.evidence.push(value.evidence);
      evaluation.predicates.push({ metric: p.metric, observed: value?.value ?? null, verdict });
      return verdict;
    }
    const verdicts = p.predicates.map(evaluate);
    const decisive = p.kind === "all" ? "no-match" : "match";
    return verdicts.includes(decisive) ? decisive : verdicts.includes("indeterminate") ? "indeterminate" : p.kind === "all" ? "match" : "no-match";
  }
  if (condition.kind === "unconditional") {
    if (evidence.report.length) return { ...evaluation, verdict: "match", reason: "REPORT_OBSERVED", evidence: evidence.report };
    return evaluation;
  }
  evaluation.verdict = evaluate(condition);
  if (evaluation.verdict !== "indeterminate") evaluation.reason = evaluation.verdict === "match" ? "PREDICATE_MATCH" : "PREDICATE_NO_MATCH";
  return evaluation;
}

type Current = () => boolean;
export class TaskMonitoring {
  constructor(private readonly executions: ExecutionService, private readonly auth: TriggerAuthority,
    private readonly evidence: (raw: unknown, e: ExecutionRecord, pin: TriggerVersion) => MonitoringEvidence) {}

  async settle(row: TriggerState, run: TaskRunReservation, e: ExecutionRecord, now: string, eligible: boolean, current: Current) {
    const task = row.task!, t = row.definition;
    const ordinal = e.trigger!.version;
    const config = task.versions[ordinal - 1]!.configuration;
    if (!monitors(config)) return null;
    let failure: TaskEvaluation["reason"] | undefined;
    let evidence = unavailable;
    let authorised = () => true;
    if (e.status !== "succeeded") failure = e.status === "cancelled" ? "EXECUTION_CANCELLED" : "EXECUTION_FAILED";
    else if (!eligible) failure = "SETTLEMENT_FENCED";
    else {
      const actor = { organisationId: t.organisationId, principalId: t.ownerId, requestId: run.occurrenceId };
      const pin = row.versions[ordinal - 1]!;
      try {
        const proof = await this.auth.prepare(actor, t.workspaceId, pin.input, ordinal);
        const result = await this.executions.resultDisclosure(actor, t.workspaceId, e.id, "investigation", current);
        const samePin = JSON.stringify(proof.version) === JSON.stringify(pin) &&
          JSON.stringify(e.compositionSnapshot) === JSON.stringify(pin.composition);
        const valid = () => samePin && proof.current() && result.current();
        if (valid()) { evidence = this.evidence(result.data, e, pin); authorised = valid; }
        else failure = "EVIDENCE_UNAVAILABLE";
      } catch (error) {
        if (!monitoringAccessUnavailable(error)) throw error;
        failure = "EVIDENCE_UNAVAILABLE";
      }
    }
    return { ...await settleTaskCondition(row,run,e.id,now,evidence,failure),authorised };
  }
}

/** Apply the shared condition, episode and notification transition to the caller's fenced task aggregate. */
export async function settleTaskCondition(row: TriggerState, run: TaskRunReservation, executionId: string, now: string,
  evidence: MonitoringEvidence = unavailable, failure?: TaskEvaluation["reason"]) {
  const task = row.task!, t = row.definition;
  const config = task.versions.find((_version,index) => taskVersionId(task.id,index+1) === run.taskVersionId)?.configuration;
  if (!config) throw new PlatformNotFoundError("Task version unavailable");
  const evaluation = evaluateTaskCondition(config.condition, evidence, now, failure);
  const stored = task.monitoring ??= { states: {}, evaluations: {}, intents: [] };
  const previous = stored.states[run.taskVersionId];
  const state: TaskConditionState = previous ?? { taskVersionId: run.taskVersionId, previous: {}, definitive: null, episodeId: null,
    firstMatchAt: null, lastEvaluationAt: now, lastIntentAt: null, lastNotificationId: null };
  const transition = evaluation.verdict === "match" && state.definitive !== "match";
  const firstMatch = state.firstMatchAt === null;
  state.lastEvaluationAt = now;
  for (const metric of new Set(taskConditionMetrics(config.condition))) {
    const samples = evidence.observations.filter(sample => sample.metric === metric);
    if (samples.length === 1) state.previous[metric] = samples[0]!;
  }
  if (evaluation.verdict === "match") {
    state.firstMatchAt ??= now;
    if (transition) {
      state.episodeId = run.occurrenceId;
      evaluation.transition = "entered_match";
    }
    state.definitive = "match";
  } else if (evaluation.verdict === "no-match") {
    if (state.definitive !== "no-match") evaluation.transition = state.definitive === "match" ? "left_match" : "initial_no_match";
    state.definitive = "no-match";
    state.episodeId = null;
  }
  evaluation.episodeId = state.episodeId;
  const policy = config.notificationPolicy;
  let intent: NotificationIntent | undefined;
  if (evaluation.verdict === "match" && policy.kind !== "none") {
    const key = policy.kind === "first_match" ? (firstMatch ? "first" : null) :
      policy.kind === "on_transition" ? (transition ? state.episodeId : null) :
      policy.kind === "recurring_report" ? (run.source === "schedule" ? run.occurrenceId : null) :
      (!state.lastIntentAt || Date.parse(now) - Date.parse(state.lastIntentAt) >= policy.cooldownMinutes * 60_000 ? run.occurrenceId : null);
    if (key) {
      const id = "notice-" + await sha256(JSON.stringify([t.organisationId, t.workspaceId, t.generation, run.taskVersionId, policy.kind, key]));
      intent = { id, generation: t.generation, organisationId: t.organisationId, workspaceId: t.workspaceId, recipientId: t.ownerId,
        agentProfileId: config.trigger.agentProfileId, taskId: task.id, taskVersionId: run.taskVersionId, taskRunId: run.id,
        occurrenceId: run.occurrenceId, executionId, destination: policy.destination, evidence: evaluation.evidence, verdict: "match",
        content: policy.kind === "recurring_report" ? "The scheduled Lambda report is ready." : "The task's monitoring condition matched.", createdAt: now };
      stored.intents.push(intent);
      state.lastIntentAt = now;
      state.lastNotificationId = id;
      evaluation.notificationId = id;
    }
  }
  stored.states[run.taskVersionId] = state;
  stored.evaluations[run.id] = evaluation;
  return { evaluation, intent, complete: config.stopRule.kind === "after_match" && !!intent };
}
