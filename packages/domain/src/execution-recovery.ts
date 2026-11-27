import type { VersionedReference } from "./agent-composition";
import type { ModelJson } from "./model-gateway";
import type { ToolInvocationResultLink } from "./tool-invocation";

export interface ExecutionScope {
  readonly executionId: string;
  readonly simulationGeneration: number;
}

export interface CheckpointScope extends ExecutionScope {
  readonly organisationId: string;
  readonly workspaceId: string;
}

export interface ExecutionFence extends ExecutionScope {
  readonly leaseId: string;
  readonly workerId: string;
  readonly fencingToken: number;
}

export interface ExecutionLease extends ExecutionFence {
  readonly acquiredAt: string;
  readonly renewedAt: string;
  readonly expiresAt: string;
}

export const executionCheckpointFormat = 1;
export const maxExecutionLeaseMs = 60_000;

export interface ExecutionCheckpointInput {
  readonly id: string;
  readonly namespace: string;
  readonly parentId: string | null;
  readonly formatVersion: typeof executionCheckpointFormat;
  readonly graph: VersionedReference;
  readonly state: ModelJson;
  /** Successful invocation attempts anchored to this checkpoint's direct parent in the same namespace. */
  readonly invocationResults?: readonly ToolInvocationResultLink[] | undefined;
  readonly pendingWrites: readonly {
    readonly taskId: string;
    readonly index: number;
    readonly channel: string;
    readonly value: ModelJson;
  }[];
}

export interface ExecutionCheckpoint extends CheckpointScope, ExecutionCheckpointInput {
  readonly threadId: string;
  readonly sequence: number;
  readonly createdAt: string;
  readonly workerId: string;
  readonly leaseId: string;
  readonly fencingToken: number;
}

export function nextFencingToken(last: number): number | null {
  return Number.isSafeInteger(last) && last >= 0 && last < Number.MAX_SAFE_INTEGER ? last + 1 : null;
}
