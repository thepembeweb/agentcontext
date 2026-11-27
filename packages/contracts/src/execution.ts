import { z } from "zod";
import { ExecutionFailureCodes, ExecutionStatuses } from "@agentcontext/domain/execution";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { CompositionSnapshotDto } from "./agent-composition";
import { RequestedExecutionLimitsDto } from "./agent-composition";

const identifier = z.string().min(1).max(128);
const timestamp = z.string().datetime();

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

export const ExecutionRecordDto = z.object({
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
  completedAt: timestamp.nullable(),
  cancellationRequestedAt: timestamp.nullable(),
  effectiveLimits: RequestedExecutionLimitsDto,
  correlationId: identifier,
  simulationGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  terminalOutcome: ExecutionTerminalOutcomeDto.nullable(),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
}).strict().superRefine((record, ctx) => {
  const terminal = record.status === "succeeded" || record.status === "failed" || record.status === "cancelled";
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

export const CreateExecutionInputDto = z.object({ agentProfileId: identifier }).strict();
export type ExecutionRecordDtoType = z.infer<typeof ExecutionRecordDto>;
export type ExecutionStatusDtoType = z.infer<typeof ExecutionStatusDto>;
