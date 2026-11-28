import { z } from "zod";
import { ToolSideEffects } from "@agentcontext/domain";
import {
  ToolInvocationStatuses, toolArgumentsHashAlgorithm, maxInventoryScope, toolResourceKey, type ToolAttemptOutcome, type ToolAttemptReceipt,
  type ToolInvocationBudget, type ToolInvocationInput, type ToolInvocationIntent, type ToolInvocationRecord,
  type ToolOutcomeEvidence
} from "@agentcontext/domain/execution";
import { VersionedReferenceDto } from "./agent-composition";
import { CheckpointJsonDto, CheckpointNamespaceDto, ToolAttemptIdDto, ToolInvocationIdDto } from "./execution-recovery";
import { ModelCallIdDto, ModelJsonObjectDto } from "./model-gateway";

const id = z.string().min(1).max(128);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = count.min(1);
const timestamp = z.string().datetime();
const reference = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/u);
const occurrence = z.object({ namespace: CheckpointNamespaceDto, nodeId: id, occurrence: id, ordinal: count }).strict();
const resourceTuple = z.object({ id: z.string().min(1).max(1024), region: id.optional() }).strict();
const members = z.array(resourceTuple).max(maxInventoryScope).refine(rows => rows.every((row, index) =>
  index === 0 || toolResourceKey(rows[index - 1]!) < toolResourceKey(row)));
const inputFields = {
  occurrence, checkpointId: id, tool: VersionedReferenceDto,
  proposal: z.object({ modelCallId: ModelCallIdDto, proposalId: ModelCallIdDto }).strict().optional(),
  resource: resourceTuple.extend({ members: members.optional() }).optional()
};
export const ToolArgumentsDto = ModelJsonObjectDto.refine((value) =>
  CheckpointJsonDto.safeParse(value).success && JSON.stringify(value).length <= 65_536);
export const ToolInvocationInputDto = z.object({
  ...inputFields,
  arguments: ToolArgumentsDto
}).strict() satisfies z.ZodType<ToolInvocationInput>;

const externalRef = reference.optional();
const knownNoEffect = z.object({
  effect: z.literal("not-executed"), code: z.enum(["not-dispatched", "transient", "rejected"]), externalRef
}).strict();
const knownFailure = z.object({
  effect: z.literal("completed-failure"), code: z.enum(["transient", "rejected"]), externalRef
}).strict();
const unknown = z.object({ effect: z.literal("unknown"), code: z.enum(["timeout", "cancelled", "unobserved"]), externalRef }).strict();
const completed = z.object({ effect: z.literal("completed"), externalRef }).strict();

export const ToolOutcomeEvidenceDto = z.discriminatedUnion("effect", [completed, knownNoEffect, knownFailure, unknown]) satisfies z.ZodType<ToolOutcomeEvidence>;
export const ToolAttemptOutcomeDto = z.discriminatedUnion("effect", [
  completed.extend({ resultRef: reference }).strict(), knownNoEffect, knownFailure, unknown
]) satisfies z.ZodType<ToolAttemptOutcome>;

const fence = z.object({
  executionId: id, simulationGeneration: positive, leaseId: id, workerId: id, fencingToken: positive
}).strict();
export const ToolAttemptReceiptDto = z.object({
  invocationId: ToolInvocationIdDto, attemptId: ToolAttemptIdDto, ordinal: positive, fence
}).strict() satisfies z.ZodType<ToolAttemptReceipt>;

export const ToolInvocationIntentDto = z.object({
  ...inputFields, invocationId: ToolInvocationIdDto, idempotencyKey: ToolInvocationIdDto,
  argumentsHash: ToolInvocationIdDto, argumentHashAlgorithm: z.literal(toolArgumentsHashAlgorithm),
  connectorId: id.nullable(), effect: z.enum(ToolSideEffects), maxAttempts: positive
}).strict() satisfies z.ZodType<ToolInvocationIntent>;

export const ToolInvocationRecordDto = ToolInvocationIntentDto.extend({
  executionId: id, organisationId: id, workspaceId: id, principalId: id, simulationGeneration: positive,
  graph: VersionedReferenceDto, intentFence: fence,
  status: z.enum(ToolInvocationStatuses), revision: positive,
  attempts: z.array(ToolAttemptReceiptDto.extend({
    admittedAt: timestamp, completedAt: timestamp.nullable(), evidence: ToolOutcomeEvidenceDto.nullable()
  }).strict()),
  createdAt: timestamp, updatedAt: timestamp
}).strict() satisfies z.ZodType<ToolInvocationRecord>;

export const ToolInvocationBudgetDto = z.object({
  logicalLimit: positive, retryLimit: count, logicalInvocations: count, dispatchAttempts: count, retries: count
}).strict() satisfies z.ZodType<ToolInvocationBudget>;
