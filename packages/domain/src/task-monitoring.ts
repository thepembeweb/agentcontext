import type { LambdaWindow } from "./lambda-tools";
import type { awsSetupRegions } from "./aws-connector";

export const taskMetrics = ["lambda.duration.p95", "lambda.errorRate"] as const;
export type TaskMetric = typeof taskMetrics[number];
export const taskMetricUnits = { "lambda.duration.p95": "ms", "lambda.errorRate": "ratio" } as const;
export const taskConditionOperators = ["gt", "gte", "lt", "lte", "eq"] as const;
export const taskVerdicts = ["match", "no-match", "indeterminate"] as const;
export const taskConditionTransitions = ["entered_match", "left_match", "initial_no_match", "unchanged"] as const;
export const taskEvaluationReasons = ["PREDICATE_MATCH", "PREDICATE_NO_MATCH", "EVIDENCE_INCOMPLETE", "EVIDENCE_UNAVAILABLE",
  "EXECUTION_FAILED", "EXECUTION_CANCELLED", "SETTLEMENT_FENCED", "REPORT_OBSERVED"] as const;
export const taskMonitoringLimits = { depth: 3, predicates: 8, conditionBytes: 2048, evidence: 8,
  attempts: 4, batch: 16, retryMs: 1000, maxRetryMs: 8000, page: 32, conversations: 128, content: 160 } as const;

export type TaskCondition = { kind: "unconditional" } | TaskPredicate;
export type TaskPredicate = { kind: "threshold"; metric: TaskMetric; unit: "ms" | "ratio";
  operator: typeof taskConditionOperators[number]; value: number } | { kind: "all" | "any"; predicates: TaskPredicate[] };
export type TaskStopRule = { kind: "schedule" } | { kind: "after_match" };
export type NotificationDestination = { kind: "collection" } | { kind: "conversation"; conversationId: string };
export interface QuietHours { timeZone: string; start: string; end: string }
export type TaskNotificationPolicy = { kind: "none" } | ({ destination: NotificationDestination; quietHours?: QuietHours | undefined } & (
  { kind: "first_match" } | { kind: "on_transition" } | { kind: "on_match"; cooldownMinutes: number } | { kind: "recurring_report" }
));
export interface TaskEvidenceReference {
  source: "tool" | "browser-replay";
  ref: string;
  invocationId: string | null;
  resourceId: string;
  region: typeof awsSetupRegions[number];
  window: LambdaWindow | null;
  observedAt: string;
}
export interface TaskMetricObservation { metric: TaskMetric; value: number; evidence: TaskEvidenceReference }
export interface TaskEvaluation {
  verdict: typeof taskVerdicts[number];
  reason: typeof taskEvaluationReasons[number];
  evaluatedAt: string;
  predicates: { metric: TaskMetric; observed: number | null; verdict: typeof taskVerdicts[number] }[];
  evidence: TaskEvidenceReference[];
  transition: typeof taskConditionTransitions[number];
  episodeId: string | null;
  notificationId: string | null;
}
export interface TaskConditionState {
  taskVersionId: string;
  previous: Partial<Record<TaskMetric, TaskMetricObservation>>;
  definitive: "match" | "no-match" | null;
  episodeId: string | null;
  firstMatchAt: string | null;
  lastEvaluationAt: string;
  lastIntentAt: string | null;
  lastNotificationId: string | null;
}
export interface NotificationIntent {
  id: string;
  generation: number;
  organisationId: string;
  workspaceId: string;
  recipientId: string;
  agentProfileId: string;
  taskId: string;
  taskVersionId: string;
  taskRunId: string;
  occurrenceId: string;
  executionId: string;
  destination: NotificationDestination;
  evidence: TaskEvidenceReference[];
  verdict: "match";
  content: string;
  createdAt: string;
}
export const deliveryStatuses = ["pending", "deferred", "delivering", "retry_scheduled", "delivered", "blocked", "failed"] as const;
export const deliveryReasons = ["AUTHORITY_UNAVAILABLE", "DESTINATION_UNAVAILABLE", "DELIVERY_UNAVAILABLE", "DELIVERY_EXPIRED"] as const;
export interface NotificationDelivery {
  id: string;
  notificationId: string;
  status: typeof deliveryStatuses[number];
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  reason: typeof deliveryReasons[number] | null;
  reference: string | null;
  history: { at: string; status: typeof deliveryStatuses[number]; reason: typeof deliveryReasons[number] | null }[];
}
export interface TaskNotification extends NotificationIntent {
  delivery: NotificationDelivery;
  readAt: string | null;
}
export interface TaskInteractionOrigin {
  agentProfileId: string;
  generation: number;
}
export interface NotificationConversation {
  origin?: TaskInteractionOrigin;
  id: string;
  workspaceId: string;
  organisationId: string;
  ownerId: string;
  createdAt: string;
}
export interface ConversationNotificationMessage {
  id: string;
  kind: "task_notification";
  conversationId: string;
  notificationId: string;
  createdAt: string;
}

export function taskConditionMetrics(condition: TaskCondition): TaskMetric[] {
  switch (condition.kind) {
    case "unconditional": return [];
    case "threshold": return [condition.metric];
    default: return condition.predicates.flatMap(taskConditionMetrics);
  }
}

/** Local wall-clock minutes, inclusive at start and exclusive at end. */
export function quietHoursEnd(hours: QuietHours, now: number): number | null {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: hours.timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
  const quiet = (instant: number) => {
    const local = format.format(instant);
    return hours.start < hours.end ? local >= hours.start && local < hours.end : local >= hours.start || local < hours.end;
  };
  if (!quiet(now)) return null;
  // Inspect real instants so skipped/repeated wall minutes have an unambiguous boundary.
  for (let i = 1; i <= 26 * 60; i++) {
    const candidate = (Math.floor(now / 60_000) + i) * 60_000;
    if (!quiet(candidate)) return candidate;
  }
  return now + 26 * 3_600_000;
}
