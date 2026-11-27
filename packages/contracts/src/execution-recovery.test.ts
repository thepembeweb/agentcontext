import { describe, expect, it } from "vitest";
import { nextFencingToken } from "@agentcontext/domain/execution";
import { ExecutionCheckpointDto, ExecutionCheckpointInputDto, ExecutionLeaseDto } from "./execution";

const start = "2026-01-01T00:00:00.000Z";
const checkpoint = {
  id: "checkpoint-a", namespace: "", parentId: null, formatVersion: 1,
  graph: { id: "graph", version: 2 }, state: { steps: ["a"], count: 1 },
  pendingWrites: [{ taskId: "task", index: 0, channel: "results", value: [true, null] }]
};
const lease = {
  workerId: "worker", leaseId: "lease", fencingToken: 1, executionId: "execution", simulationGeneration: 1,
  acquiredAt: start, renewedAt: start, expiresAt: "2026-01-01T00:00:01.000Z"
};

describe("checkpoint and lease contracts", () => {
  it("round trips scoped JSON checkpoint data and validates lease time bounds", () => {
    const saved = {
      ...checkpoint, workerId: lease.workerId, leaseId: lease.leaseId, fencingToken: lease.fencingToken,
      executionId: lease.executionId, simulationGeneration: 1, organisationId: "org", workspaceId: "workspace",
      threadId: lease.executionId, sequence: 1, createdAt: start
    };
    expect(ExecutionCheckpointDto.parse(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(ExecutionLeaseDto.parse(lease)).toEqual(lease);
    expect(ExecutionLeaseDto.safeParse({ ...lease, expiresAt: start }).success).toBe(false);
    expect(ExecutionLeaseDto.safeParse({ ...lease, fencingToken: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
  });

  it("rejects executable objects, cycles, credential fields and incompatible formats", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const getter = { get credential() { throw new Error("Checkpoint decoding must not run this getter"); } };
    for (const state of [cycle, getter, { action: () => null }, new Date(), new AbortController().signal,
      { options: { access_token: "synthetic" } }, [Infinity], { value: undefined }, new Map()]) {
      expect(ExecutionCheckpointInputDto.safeParse({ ...checkpoint, state }).success).toBe(false);
    }
    expect(ExecutionCheckpointInputDto.safeParse({ ...checkpoint, formatVersion: 2 }).success).toBe(false);
    expect(ExecutionCheckpointInputDto.safeParse({ ...checkpoint, pendingWrites: [
      { taskId: "task", index: 0, channel: "password", value: "synthetic" }
    ] }).success).toBe(false);
    expect(ExecutionCheckpointInputDto.safeParse({ ...checkpoint, pendingWrites: [
      ...checkpoint.pendingWrites, ...checkpoint.pendingWrites
    ] }).success).toBe(false);
  });

  it("exhausts safe fencing tokens without recycling them", () => {
    expect(nextFencingToken(0)).toBe(1);
    expect(nextFencingToken(Number.MAX_SAFE_INTEGER - 1)).toBe(Number.MAX_SAFE_INTEGER);
    expect(nextFencingToken(Number.MAX_SAFE_INTEGER)).toBeNull();
    expect(nextFencingToken(-1)).toBeNull();
  });
});
