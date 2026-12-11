import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { deliveryReasons, deliveryStatuses, taskConditionMetrics, taskConditionOperators, taskConditionTransitions, taskEvaluationReasons,
  taskMetrics, taskMetricUnits, taskMonitoringLimits, taskVerdicts, type TaskPredicate } from "@agentcontext/domain";
import { LambdaWindowDto } from "./lambda-tools";
import { awsSetupRegions, lambdaResourcePattern } from "@agentcontext/domain";
import { IanaTimeZoneDto, LocalMinuteDto, TriggerIdDto } from "./trigger";

export { deliveryStatuses, taskConditionMetrics, taskMetricUnits, taskMonitoringLimits } from "@agentcontext/domain";

const instant = TimestampDto;
const metric = z.enum(taskMetrics);
const verdict = z.enum(taskVerdicts);
const threshold = z.object({ kind: z.literal("threshold"), metric, unit: z.enum(["ms", "ratio"]),
  operator: z.enum(taskConditionOperators), value: z.number().finite().nonnegative() }).strict().refine(
  p => p.unit === taskMetricUnits[p.metric] && (p.unit !== "ratio" || p.value <= 1), "Invalid threshold unit or value");

function predicate(depth: number): z.ZodType<TaskPredicate> {
  if (depth === 1) return threshold;
  return z.union([threshold, z.object({ kind: z.enum(["all", "any"]),
    predicates: z.array(predicate(depth - 1)).min(2).max(taskMonitoringLimits.predicates) }).strict()]);
}

export const TaskConditionDto = z.union([z.object({ kind: z.literal("unconditional") }).strict(), predicate(taskMonitoringLimits.depth)])
  .refine(condition => taskConditionMetrics(condition).length <= taskMonitoringLimits.predicates &&
    new TextEncoder().encode(JSON.stringify(condition)).length <= taskMonitoringLimits.conditionBytes, "Condition exceeds limits");
export const TaskStopRuleDto = z.object({ kind: z.enum(["schedule", "after_match"]) }).strict();
export const NotificationDestinationDto = z.discriminatedUnion("kind", [z.object({ kind: z.literal("collection") }).strict(),
  z.object({ kind: z.literal("conversation"), conversationId: TriggerIdDto }).strict()]);
export const QuietHoursDto = z.object({ timeZone: IanaTimeZoneDto, start: LocalMinuteDto, end: LocalMinuteDto }).strict()
  .refine(hours => hours.start !== hours.end, "Quiet hours must have distinct boundaries");
const deliveryPolicy = z.object({ destination: NotificationDestinationDto, quietHours: QuietHoursDto.optional() }).strict();
export const TaskNotificationPolicyDto = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  deliveryPolicy.extend({ kind: z.literal("first_match") }),
  deliveryPolicy.extend({ kind: z.literal("on_transition") }),
  deliveryPolicy.extend({ kind: z.literal("on_match"), cooldownMinutes: z.number().int().min(1).max(7 * 1440) }),
  deliveryPolicy.extend({ kind: z.literal("recurring_report") })
]);
const evidence = z.array(z.object({ source: z.enum(["tool", "browser-replay"]), ref: z.string().min(1).max(160),
  invocationId: z.string().regex(/^[a-f0-9]{64}$/u).nullable(), resourceId: z.string().regex(lambdaResourcePattern),
  region: z.enum(awsSetupRegions), window: LambdaWindowDto.nullable(), observedAt: instant }).strict()).max(taskMonitoringLimits.evidence);
export const TaskEvaluationDto = z.object({ verdict, reason: z.enum(taskEvaluationReasons), evaluatedAt: instant,
  predicates: z.array(z.object({ metric, observed: z.number().finite().nullable(), verdict }).strict()).max(taskMonitoringLimits.predicates),
  evidence, transition: z.enum(taskConditionTransitions), episodeId: TriggerIdDto.nullable(), notificationId: TriggerIdDto.nullable() }).strict();
const deliveryStatus = z.enum(deliveryStatuses), deliveryReason = z.enum(deliveryReasons).nullable();
export const NotificationDeliveryDto = z.object({ id: TriggerIdDto, notificationId: TriggerIdDto, status: deliveryStatus,
  attempts: z.number().int().min(0).max(taskMonitoringLimits.attempts), nextAttemptAt: instant.nullable(), lastAttemptAt: instant.nullable(),
  reason: deliveryReason, reference: TriggerIdDto.nullable(), history: z.array(z.object({ at: instant, status: deliveryStatus,
    reason: deliveryReason }).strict()).max(taskMonitoringLimits.attempts * 2 + 2) }).strict();
export const TaskNotificationDto = z.object({ id: TriggerIdDto, generation: z.number().int().positive().safe(), organisationId: TriggerIdDto,
  workspaceId: TriggerIdDto, recipientId: TriggerIdDto, agentProfileId: TriggerIdDto, taskId: TriggerIdDto, taskVersionId: TriggerIdDto,
  taskRunId: TriggerIdDto, occurrenceId: TriggerIdDto, executionId: TriggerIdDto, destination: NotificationDestinationDto,
  evidence, verdict: z.literal("match"), content: z.string().min(1).max(taskMonitoringLimits.content), createdAt: instant,
  delivery: NotificationDeliveryDto, readAt: instant.nullable() }).strict();
export const TaskInteractionOriginDto = z.object({ agentProfileId: TriggerIdDto, generation: z.number().int().positive().safe() }).strict();
export const NotificationConversationDto = z.object({ id: TriggerIdDto, workspaceId: TriggerIdDto, organisationId: TriggerIdDto,
  ownerId: TriggerIdDto, createdAt: instant, origin: TaskInteractionOriginDto.optional() }).strict();
export const ConversationNotificationMessageDto = z.object({ id: TriggerIdDto, kind: z.literal("task_notification"),
  conversationId: TriggerIdDto, notificationId: TriggerIdDto, createdAt: instant, notification: TaskNotificationDto }).strict();
export const NotificationListQueryDto = z.object({ after: TriggerIdDto.optional(), taskId: TriggerIdDto.optional(),
  status: deliveryStatus.optional(), unread: z.enum(["true", "false"]).optional() }).strict();
export const NotificationPageDto = z.object({ items: z.array(TaskNotificationDto).max(taskMonitoringLimits.page),
  next: TriggerIdDto.nullable(), unread: z.number().int().nonnegative() }).strict();
export const ConversationNotificationPageDto = z.object({ origin: TaskInteractionOriginDto.optional(), items: z.array(ConversationNotificationMessageDto).max(taskMonitoringLimits.page),
  next: TriggerIdDto.nullable() }).strict();
