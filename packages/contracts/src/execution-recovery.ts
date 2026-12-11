import { TimestampDto } from "./timestamp";
import { z } from "zod";
import {
  executionCheckpointFormat, type ExecutionCheckpoint, type ExecutionCheckpointInput, type ExecutionLease
} from "@agentcontext/domain/execution";
import { credentialKey, guardrailLimits, inspectJson, type ModelJson } from "@agentcontext/domain";
import { VersionedReferenceDto } from "./agent-composition";

const id = z.string().min(1).max(128);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = TimestampDto;
export const CheckpointNamespaceDto = z.string().max(512);
const fence = { workerId: id, leaseId: id, fencingToken: positive };
const scope = { executionId: id, simulationGeneration: positive };

export const ExecutionLeaseDto = z.object({
  ...scope, ...fence, acquiredAt: time, renewedAt: time, expiresAt: time
}).strict().refine((lease) => Date.parse(lease.acquiredAt) <= Date.parse(lease.renewedAt) &&
  Date.parse(lease.renewedAt) < Date.parse(lease.expiresAt)) satisfies z.ZodType<ExecutionLease>;

const containsCredentialName = (key: string) => credentialKey(key) ||
  ["proto", "constructor", "prototype"].includes(key.replace(/[^a-z0-9]/giu, "").toLowerCase());
const isCheckpointJson = (value: unknown): value is ModelJson =>
  inspectJson(value, guardrailLimits.checkpointBytes, { credentialKeys: true }) === "allow";

export const CheckpointJsonDto = z.custom<ModelJson>(isCheckpointJson, "Expected bounded JSON data without credential fields");
export const ToolInvocationIdDto = z.string().regex(/^[a-f0-9]{64}$/u);
export const ToolAttemptIdDto = z.string().regex(/^[a-f0-9]{64}:a[1-9]\d{0,15}$/u);
export const ToolInvocationResultLinkDto = z.object({ invocationId: ToolInvocationIdDto, attemptId: ToolAttemptIdDto }).strict();
const checkpointInput = {
  id, namespace: CheckpointNamespaceDto, parentId: id.nullable(),
  formatVersion: z.literal(executionCheckpointFormat), graph: VersionedReferenceDto, state: CheckpointJsonDto,
  // The repository decides whether a parent has successes that require links.
  invocationResults: z.array(ToolInvocationResultLinkDto).max(256).optional(),
  pendingWrites: z.array(z.object({
    taskId: id, index: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    channel: z.string().min(1).max(256).refine((name) => !containsCredentialName(name)), value: CheckpointJsonDto
  }).strict()).max(256)
};

function validCheckpoint(input: ExecutionCheckpointInput): boolean {
  const links = input.invocationResults ?? [];
  return new Set(links.map(({ invocationId }) => invocationId)).size === links.length &&
    isCheckpointJson([input.state, input.pendingWrites, links]) &&
    new Set(input.pendingWrites.map(({ taskId, index }) => JSON.stringify([taskId, index]))).size === input.pendingWrites.length;
}

export const ExecutionCheckpointInputDto = z.object(checkpointInput).strict()
  .refine(validCheckpoint) satisfies z.ZodType<ExecutionCheckpointInput>;
export const ExecutionCheckpointDto = z.object({
  ...checkpointInput, ...scope, ...fence, organisationId: id, workspaceId: id, threadId: id,
  sequence: positive, createdAt: time
}).strict().refine(validCheckpoint) satisfies z.ZodType<ExecutionCheckpoint>;
