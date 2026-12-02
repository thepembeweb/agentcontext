import { z } from "zod";
import { awsRegions, taskLimits, taskMetrics, taskOperations, taskSources, taskStatuses, taskVerdicts, triggerLimits, triggerReasons,
  type AgentTaskConfiguration } from "@agentcontext/domain";
import { CompositionSnapshotDto, RequestedExecutionLimitsDto, VersionedReferenceDto } from "./agent-composition";
import { ExecutionStatusDto, TaskExecutionInputDto } from "./execution";
import { TaskInstructionsDto } from "./investigation";
import { InvestigationTriggerInputDto, TriggerBindingDto, TriggerIdDto, TriggerRevisionDto } from "./trigger";
import { TaskConditionDto, TaskEvaluationDto, TaskNotificationPolicyDto, TaskStopRuleDto } from "./task-monitoring";

const instant = z.string().datetime();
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
const scope = z.object({ connectorId: TriggerIdDto, resource: z.string().min(1).max(256), region: z.enum(awsRegions) }).strict();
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
  actions: z.array(z.enum([...taskOperations, "run-now"])).max(taskOperations.length + 1) });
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
export const TaskLifecycleDto = TaskCommandDto.extend({ action: z.enum(["pause", "resume", "cancel"]) });
export const TaskRunNowDto = TaskCommandDto.extend({ operationId: TriggerIdDto });
export const TaskWebhookDto = TaskCommandDto.extend({ triggerId: TriggerIdDto, triggerVersion: positive, eventId: TriggerIdDto });
export const TaskCreationReceiptDto = z.object({ task: AgentTaskDto, versionId: TriggerIdDto }).strict();
export const TaskInspectionListDto = z.array(AgentTaskInspectionDto).max(taskLimits.perOwner);
