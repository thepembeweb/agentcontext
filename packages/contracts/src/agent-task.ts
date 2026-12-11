import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { awsSetupRegions, taskLimits, taskMetrics, taskOperations, taskSources, taskStatuses, taskVerdicts, triggerLimits, triggerReasons,
  type AgentTaskConfiguration, type TaskBackgroundConsent } from "@agentcontext/domain";
import { CompositionSnapshotDto, RequestedExecutionLimitsDto, VersionedReferenceDto } from "./agent-composition";
import { ExecutionStatusDto, TaskExecutionInputDto } from "./execution";
import { TaskInstructionsDto } from "./investigation";
import { InvestigationTriggerInputDto, TriggerBindingDto, TriggerConsentDto, TriggerIdDto, TriggerRevisionDto } from "./trigger";
import { TaskConditionDto, TaskEvaluationDto, TaskNotificationPolicyDto, TaskStopRuleDto } from "./task-monitoring";

const instant = TimestampDto;
const positive = z.number().int().positive().safe();
export const AgentTaskConfigurationDto = z.object({
  name: z.string().trim().min(1).max(160),
  instructions: TaskInstructionsDto,
  trigger: InvestigationTriggerInputDto,
  condition: TaskConditionDto,
  notificationPolicy: TaskNotificationPolicyDto,
  stopRule: TaskStopRuleDto,
  requestedBudgets: RequestedExecutionLimitsDto
}).strict() satisfies z.ZodType<AgentTaskConfiguration>;
export const AgentTaskDto = TriggerRevisionDto.omit({ expectedRevision: true }).extend({
  id: TriggerIdDto, organisationId: TriggerIdDto, workspaceId: TriggerIdDto,
  ownerId: TriggerIdDto, executionPrincipalId: TriggerIdDto, triggerId: TriggerIdDto,
  currentVersionId: TriggerIdDto, revision: positive, status: z.enum(taskStatuses),
  reason: z.enum([...triggerReasons, "ONE_TIME_UNFULFILLED"]).nullable(),
  createdAt: instant, updatedAt: instant, nextRunAt: instant.nullable(), lastRunAt: instant.nullable()
});
const scope = z.object({ connectorId: TriggerIdDto, resource: z.string().min(1).max(256), region: z.enum(awsSetupRegions) }).strict();
export const TaskOptionsDto = z.object({ generation: positive, choices: z.array(
  TriggerBindingDto.merge(scope).extend({ name: AgentTaskConfigurationDto.shape.name })
).max(triggerLimits.definitions) }).strict();
const reviewedScope = { scope, effectiveBudgets: RequestedExecutionLimitsDto, privateSkill: VersionedReferenceDto.nullable() };
export const AgentTaskVersionDto = z.object({
  id: TriggerIdDto, taskId: TriggerIdDto, ordinal: positive, triggerId: TriggerIdDto, triggerVersion: positive,
  configuration: AgentTaskConfigurationDto, composition: CompositionSnapshotDto, createdBy: TriggerIdDto, createdAt: instant,
  ...reviewedScope
}).strict();
export const AgentTaskInspectionDto = AgentTaskDto.extend({ version: AgentTaskVersionDto.nullable(),
  actions: z.array(z.enum([...taskOperations, "run-now"])).max(taskOperations.length + 1),
  background: z.object({ status: z.enum(["required","active","expired","revoked","reauthorization-required"]),
    expiresAt: instant.nullable(),revision: positive.nullable() }).strict().optional() });
export const TaskRunDto = z.object({
  id: TriggerIdDto, taskId: TriggerIdDto, taskVersionId: TriggerIdDto, organisationId: TriggerIdDto, workspaceId: TriggerIdDto,
  generation: positive, triggerId: TriggerIdDto, triggerVersion: positive, occurrenceId: TriggerIdDto,
  source: z.enum(taskSources), dueAt: instant, createdAt: instant, startedAt: instant.nullable(), completedAt: instant.nullable(),
  status: z.union([ExecutionStatusDto, z.enum(["preparing", "skipped", "blocked"])]),
  reason: z.enum(triggerReasons).nullable(), executionId: TriggerIdDto.nullable(), conditionVerdict: z.enum(taskVerdicts).nullable(),
  conditionEvaluation: TaskEvaluationDto.optional()
}).strict();
export const TaskReviewDto = z.object({ generation: positive, configuration: AgentTaskConfigurationDto }).strict();
export const TaskReviewReceiptDto = z.object({
  nextRunAt: instant.nullable(), composition: CompositionSnapshotDto, executionInput: TaskExecutionInputDto, ...reviewedScope,
  monitoring: z.object({ metrics: z.array(z.enum(taskMetrics)), destination: z.enum(["collection", "conversation"]).nullable() }).strict().optional()
}).strict();
export const TaskCreateDto = TaskReviewDto.extend({ confirmed: z.literal(true), operationId: TriggerIdDto, activate: z.boolean() });
export const TaskCommandDto = TriggerRevisionDto.extend({ expectedVersionId: TriggerIdDto });
export const TaskVersionDto = TaskCommandDto.extend({ confirmed: z.literal(true), configuration: AgentTaskConfigurationDto });
const backgroundDigest = z.string().regex(/^[a-f0-9]{64}$/u);
/** Ed25519 raw public verification key, encoded as canonical unpadded base64url. */
export const TaskWebhookPublicKeyDto = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
export const TaskBackgroundConsentDto = z.object({
  principalId: TriggerIdDto, taskVersionId: TriggerIdDto, revision: positive, authorizationRevision: positive,
  reviewedDigest: backgroundDigest, connectorAuthority: backgroundDigest,
  issuedAt: instant, expiresAt: instant, revokedAt: instant.nullable(),
  webhookPublicKey: TaskWebhookPublicKeyDto.optional()
}).strict().refine(value => Date.parse(value.issuedAt) < Date.parse(value.expiresAt) &&
  (value.revokedAt === null || Date.parse(value.revokedAt) >= Date.parse(value.issuedAt))) satisfies z.ZodType<TaskBackgroundConsent>;
export const ReviewTaskBackgroundDto = TaskCommandDto.extend({
  expiresAt: instant, webhookPublicKey: TaskWebhookPublicKeyDto.optional()
});
export const ConfirmTaskBackgroundDto = ReviewTaskBackgroundDto.extend({
  confirmed: z.literal(true), reviewedDigest: backgroundDigest
});
export const TaskBackgroundReviewReceiptDto = ReviewTaskBackgroundDto.extend({
  configuration: AgentTaskConfigurationDto, composition: CompositionSnapshotDto,
  scope: z.array(TriggerConsentDto).min(1).max(triggerLimits.bindings), effectiveBudgets: RequestedExecutionLimitsDto,
  reviewedDigest: backgroundDigest
});
export const TaskBackgroundConsentReceiptDto = z.object({ principalId: TriggerIdDto, revision: positive,
  expiresAt: instant, webhookEndpointId: backgroundDigest.optional() }).strict();
export const SignedTaskEventDto = z.object({ eventId: TriggerIdDto, issuedAt: instant }).strict();
export const TaskWebhookAddressDto = AgentTaskDto.pick({ organisationId: true, workspaceId: true, triggerId: true })
  .extend({ endpointId: backgroundDigest }).strict();
export const BackgroundTaskAdmissionDto = z.discriminatedUnion("status", [
  z.object({ status: z.literal("obsolete") }).strict(),
  z.object({ status: z.enum(["admitted", "duplicate", "skipped"]), occurrenceId: TriggerIdDto, taskRunId: TriggerIdDto,
    taskVersionId: TriggerIdDto }).strict()
]);

export const TaskLifecycleDto = TaskCommandDto.extend({ action: z.enum(["pause", "resume", "cancel"]) });
export const TaskRunNowDto = TaskCommandDto.extend({ operationId: TriggerIdDto });
export const TaskWebhookDto = TaskCommandDto.extend({ triggerId: TriggerIdDto, triggerVersion: positive, eventId: TriggerIdDto });
export const TaskCreationReceiptDto = z.object({ task: AgentTaskDto, versionId: TriggerIdDto }).strict();
export const TaskInspectionListDto = z.array(AgentTaskInspectionDto).max(taskLimits.perOwner);
