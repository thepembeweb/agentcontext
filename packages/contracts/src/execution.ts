import { TimestampDto } from "./timestamp";
import { JiraTaskRequestDto } from "./jira-write";
import { KnowledgeQuestionDto } from "./knowledge-assistant";
import { InvestigationInputDto, TaskInvestigationInputDto } from "./investigation";
import { z } from "zod";
import { taskOccurrenceRunId, taskTriggerId, taskVersionId } from "@agentcontext/domain";
import { ApprovalSuspensionDto } from "./approval";
import { ExecutionFailureCodes, ExecutionStatuses } from "@agentcontext/domain/execution";
import type { BackgroundTaskExecution, ExecutionBudgetSnapshot, ExecutionRecord } from "@agentcontext/domain/execution";
import { VersionedReferenceDto, CompositionSnapshotDto, RequestedExecutionLimitsDto } from "./agent-composition";
import { ModelLimitsDto } from "./model-gateway";
export * from "./execution-recovery";
export * from "./tool-invocation";

const identifier = z.string().min(1).max(128);
const timestamp = TimestampDto;
const uint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const budgetDimension = z.object({
  limit: uint.nullable(), reserved: uint.nullable(), consumed: uint.nullable(), available: uint.nullable(),
  unknownUsage: z.boolean(), overflow: z.boolean()
}).strict();
export const ExecutionBudgetDto = z.object({
  revision: uint, tokens: budgetDimension, costUsdMicros: budgetDimension, usageOverflow: z.boolean()
}).strict() satisfies z.ZodType<ExecutionBudgetSnapshot>;
export const ModelCallAllowanceDto = ModelLimitsDto.pick({ maxTotalTokens: true, maxCostUsdMicros: true });
export const ExecutionHandlerResultDto = z.discriminatedUnion("status", [
  z.object({ status: z.literal("succeeded"), summary: z.string().optional() }).strict(),
  z.object({ status: z.literal("failed"), code: z.enum(ExecutionFailureCodes).optional() }).strict(),
  z.object({ status: z.literal("cancelled") }).strict(),
  z.object({ status: z.literal("waiting-human"), suspension: ApprovalSuspensionDto.optional() }).strict(),
  z.object({ status: z.literal("waiting-tool") }).strict()
]);

export const ExecutionStatusDto = z.enum(ExecutionStatuses);
export const ExecutionFailureCodeDto = z.enum(ExecutionFailureCodes);
export const ExecutionTerminalOutcomeDto = z.discriminatedUnion("status", [
  z.object({ status: z.literal("succeeded"), summary: z.string().max(500) }).strict(),
  z.object({
    status: z.literal("failed"),
    code: ExecutionFailureCodeDto,
    message: z.string().min(1).max(256)
  }).strict(),
  z.object({ status: z.literal("cancelled") }).strict()
]);

export const BackgroundTaskExecutionDto = z.object({
  principalId: identifier,
  taskId: identifier,
  taskVersionId: identifier,
  taskRunId: identifier,
  consentRevision: uint.positive()
}).strict() satisfies z.ZodType<BackgroundTaskExecution>;

export const ExecutionRecordFields = z.strictObject({
  background: BackgroundTaskExecutionDto.optional(),
  trigger: z.object({ triggerId: identifier, version: uint.positive(), occurrenceId: identifier }).strict().optional(),
  id: identifier,
  organisationId: identifier,
  workspaceId: identifier,
  principalId: identifier,
  agentProfileId: identifier,
  compositionSnapshot: CompositionSnapshotDto,
  status: ExecutionStatusDto,
  createdAt: timestamp,
  queuedAt: timestamp,
  startedAt: timestamp.nullable(),
  updatedAt: timestamp,
  completedAt: timestamp.nullable(),
  cancellationRequestedAt: timestamp.nullable(),
  effectiveLimits: RequestedExecutionLimitsDto,
  budget: ExecutionBudgetDto,
  workerAttempts: uint,
  correlationId: identifier,
  simulationGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  terminalOutcome: ExecutionTerminalOutcomeDto.nullable(),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
});
export const ExecutionRecordDto = ExecutionRecordFields.superRefine((record, ctx) => {
  const { background, trigger } = record;
  if (background && (!trigger || background.principalId === record.principalId ||
      trigger.triggerId !== taskTriggerId(background.taskId) || background.taskVersionId !== taskVersionId(background.taskId,trigger.version) ||
      background.taskRunId !== taskOccurrenceRunId(trigger.occurrenceId))) {
    ctx.addIssue({ code: "custom", path: ["background"], message: "A background principal requires exact task trigger attribution" });
  }
  const terminal = record.status === "succeeded" || record.status === "failed" || record.status === "cancelled";
  const created = Date.parse(record.createdAt);
  const updated = Date.parse(record.updatedAt);
  for (const field of ["queuedAt", "startedAt", "completedAt", "cancellationRequestedAt"] as const) {
    const value = record[field];
    if (value !== null && (Date.parse(value) < created || Date.parse(value) > updated)) {
      ctx.addIssue({ code: "custom", path: [field], message: "Timestamp is outside the execution lifecycle" });
    }
  }
  if (record.completedAt !== null && record.completedAt !== record.updatedAt) {
    ctx.addIssue({ code: "custom", path: ["updatedAt"], message: "Terminal lifecycle timestamp must equal completion" });
  }
  if ((record.startedAt === null) !== (record.workerAttempts === 0) ||
      (record.status === "running" && record.workerAttempts === 0)) {
    ctx.addIssue({ code: "custom", path: ["workerAttempts"], message: "Worker attempts must agree with the start timestamp" });
  }
  if (record.compositionSnapshot.organisationId !== record.organisationId ||
      record.compositionSnapshot.workspaceId !== record.workspaceId ||
      record.compositionSnapshot.agentProfileId !== record.agentProfileId) {
    ctx.addIssue({ code: "custom", path: ["compositionSnapshot"], message: "Pinned composition does not match execution scope" });
  }
  if (terminal !== (record.completedAt !== null)) {
    ctx.addIssue({ code: "custom", path: ["completedAt"], message: "Completion timestamp must match terminal state" });
  }
  if ((record.status === "succeeded" && record.terminalOutcome?.status !== "succeeded") ||
      (record.status === "failed" && record.terminalOutcome?.status !== "failed") ||
      (record.status === "cancelled" && record.terminalOutcome?.status !== "cancelled") ||
      (!terminal && record.terminalOutcome !== null)) {
    ctx.addIssue({ code: "custom", path: ["terminalOutcome"], message: "Terminal outcome must match execution state" });
  }
  if (record.status === "cancelled" && record.cancellationRequestedAt === null) {
    ctx.addIssue({ code: "custom", path: ["cancellationRequestedAt"], message: "Cancelled executions require a cancellation timestamp" });
  }
}) satisfies z.ZodType<ExecutionRecord>;

export const ExecutionQueueMessageDto = z.object({
  executionId: identifier,
  simulationGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
}).strict();

export const QueueNotificationDto = ExecutionQueueMessageDto.extend({ schemaVersion: z.literal(1) }).readonly();
export const LogicalDeliveryIdDto = z.string().regex(/^[a-f0-9]{64}$/u);

export const CreateExecutionInputDto = z.object({
  agentProfileId: identifier, expectedProfileVersionId: identifier.optional(), expectedPersonalSkill: VersionedReferenceDto.optional(), expectedGeneration: uint.positive().optional(), idempotencyKey: identifier.optional(),
  repositoryQuestion: KnowledgeQuestionDto.optional(), jiraTask: JiraTaskRequestDto.optional(), knowledgeQuestion: KnowledgeQuestionDto.optional(), investigation: InvestigationInputDto.optional()
}).strict();
export const TaskExecutionInputDto = CreateExecutionInputDto.pick({ agentProfileId: true }).extend({
  investigation: TaskInvestigationInputDto
});
export type ExecutionRecordDtoType = z.infer<typeof ExecutionRecordDto>;
export type ExecutionStatusDtoType = z.infer<typeof ExecutionStatusDto>;
