import { z } from "zod";
import {
  executionCheckpointFormat, type ExecutionCheckpoint, type ExecutionCheckpointInput, type ExecutionLease
} from "@agentcontext/domain/execution";
import type { ModelJson } from "@agentcontext/domain";
import { VersionedReferenceDto } from "./agent-composition";

const id = z.string().min(1).max(128);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.string().datetime();
export const CheckpointNamespaceDto = z.string().max(512);
const fence = { workerId: id, leaseId: id, fencingToken: positive };
const scope = { executionId: id, simulationGeneration: positive };

export const ExecutionLeaseDto = z.object({
  ...scope, ...fence, acquiredAt: time, renewedAt: time, expiresAt: time
}).strict().refine((lease) => Date.parse(lease.acquiredAt) <= Date.parse(lease.renewedAt) &&
  Date.parse(lease.renewedAt) < Date.parse(lease.expiresAt)) satisfies z.ZodType<ExecutionLease>;

const reservedKeys = new Set([
  "authorization", "cookie", "credentials", "password", "passwd", "accesstoken", "refreshtoken",
  "sessiontoken", "idtoken", "token", "apikey", "privatekey", "secretaccesskey", "clientsecret",
  "secret", "proto", "constructor", "prototype"
]);
const containsCredentialName = (key: string) => reservedKeys.has(key.replaceAll(/[^a-z0-9]/giu, "").toLowerCase());

// Inspect data descriptors so a runtime object cannot execute an accessor during decoding.
function isCheckpointJson(input: unknown): input is ModelJson {
  let size = 0;
  const visiting = new Set<object>();
  function visit(value: unknown, depth: number): boolean {
    size += typeof value === "string" ? value.length + 1 : 1;
    if (size > 256_000 || depth > 32) return false;
    if (value === null || typeof value === "boolean" || typeof value === "string") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || visiting.has(value)) return false;
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) return false;
    visiting.add(value);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || (array && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length)) ||
          (!array && containsCredentialName(key))) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      size += key.length;
      if (!descriptor?.enumerable || !("value" in descriptor) || !visit(descriptor.value, depth + 1)) return false;
    }
    visiting.delete(value);
    return true;
  }
  try {
    return visit(input, 0);
  } catch {
    return false;
  }
}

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
    new Set(input.pendingWrites.map(({ taskId, index }) => JSON.stringify([taskId, index]))).size === input.pendingWrites.length &&
    JSON.stringify([input.state, input.pendingWrites, links]).length <= 256_000;
}

export const ExecutionCheckpointInputDto = z.object(checkpointInput).strict()
  .refine(validCheckpoint) satisfies z.ZodType<ExecutionCheckpointInput>;
export const ExecutionCheckpointDto = z.object({
  ...checkpointInput, ...scope, ...fence, organisationId: id, workspaceId: id, threadId: id,
  sequence: positive, createdAt: time
}).strict().refine(validCheckpoint) satisfies z.ZodType<ExecutionCheckpoint>;
