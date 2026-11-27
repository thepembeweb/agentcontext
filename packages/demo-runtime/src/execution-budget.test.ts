import { describe, expect, it } from "vitest";
import { ModelResultDto, ModelUsageDto } from "@agentcontext/contracts/model-gateway";
import type { ModelFailureCode, ModelResult, ModelUsage } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import type { ExecutionHandler } from "@agentcontext/ports/execution";
import { createDemoRuntime, demoOrganisation } from "./index";

const timestamp = "2026-01-02T00:00:00.000Z";
const workspaceId = "workspace-platform";
const actor = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "budget-test" };
const hasher: PasswordHasher = {
  hash: async (value) => value,
  verify: async (value, hash) => value === hash
};
const tokens: SessionTokenProvider = {
  issue: async () => { throw new Error("Budget tests do not create sessions"); },
  hash: hasher.hash, verify: hasher.verify
};

async function setup(execute: ExecutionHandler["execute"]) {
  const runtime = await createDemoRuntime({
    clock: { now: () => new Date(timestamp) }, hasher, tokens, executionHandler: { execute },
    executionCeilings: { maxSteps: 5, maxToolInvocations: 5, maxDurationMs: 60_000, maxRetries: 2,
      maxTotalTokens: 10, maxCostUsdMicros: 10 }
  });
  const { executionService, executionWorker } = runtime.state;
  const started = await executionService.create(actor, workspaceId, { agentProfileId: "agent-lambda-investigator" });
  return {
    run: () => executionWorker.processNext(),
    read: () => executionService.get(actor, workspaceId, started.id),
    cancel: () => executionService.cancel(actor, workspaceId, started.id)
  };
}

function usage(tokens: number, costUsdMicros?: number): ModelUsage {
  return ModelUsageDto.parse({ inputTokens: tokens, outputTokens: 0, totalTokens: tokens, costUsdMicros, provenance: "scripted" });
}

function report(execution: ExecutionRecord, modelCallId: string, values: readonly (ModelUsage | undefined)[],
  code: ModelFailureCode = "transient_provider_failure"): ModelResult {
  const { organisationId, workspaceId, agentProfileId, agentProfileVersionId, agentProfileVersion, modelConfiguration } = execution.compositionSnapshot;
  return ModelResultDto.parse({
    outcome: { kind: "failure", code },
    metadata: {
      modelCallId, executionId: execution.id, organisationId, workspaceId, agentProfileId, agentProfileVersionId, agentProfileVersion,
      providerId: modelConfiguration.providerId, modelId: modelConfiguration.modelId,
      startedAt: timestamp, completedAt: timestamp, latencyMs: 0
    },
    attempts: values.map((entry, index) => ({
      attempt: index + 1, startedAt: timestamp, completedAt: timestamp, latencyMs: 0,
      finishReason: "failure", errorCode: "transient_provider_failure", usage: entry
    })),
    usageComplete: values.every((entry) => entry !== undefined)
  });
}

describe("M3.3 execution budget accounting", () => {
  it("acquires each logical reservation once and rejects concurrent over-reservation", async () => {
    const allowance = { maxTotalTokens: 6, maxCostUsdMicros: 6 };
    const execution = await setup(async ({ budget, execution }) => {
      const results = await Promise.all([
        budget.reserve("call-a", allowance),
        budget.reserve("call-a", allowance),
        budget.reserve("call-b", allowance)
      ]);
      expect(results).toEqual(["reserved", "unchanged", "insufficient"]);
      expect(await budget.reserve("call-a", { ...allowance, maxTotalTokens: 5 })).toBe("conflict");
      expect(await budget.reserve("invalid", { ...allowance, maxTotalTokens: Number.MAX_SAFE_INTEGER + 1 })).toBe("invalid");
      expect(await budget.reserve("missing-cost", { maxTotalTokens: 1 })).toBe("insufficient");
      const result = report(execution, "call-a", [usage(4, 3)]);
      expect(await budget.reconcile("call-b", result)).toBe("invalid");
      expect(await budget.reconcile("call-a", result)).toBe("reconciled");
      expect(await budget.reconcile("call-a", result)).toBe("unchanged");
      expect(await budget.reconcile("call-a", report(execution, "call-a", [usage(5, 3)]))).toBe("conflict");
      return { status: "failed" };
    });
    expect(await execution.run()).toBe("processed");
    expect(await execution.read()).toMatchObject({
      status: "failed", terminalOutcome: { code: "EXECUTION_FAILED" }, workerAttempts: 1, budget: {
        tokens: { reserved: 0, consumed: 4, available: 6, unknownUsage: false },
        costUsdMicros: { reserved: 0, consumed: 3, available: 7, unknownUsage: false }
      }
    });
  });

  it("holds unverified exposure by dimension and preserves known failed-attempt usage", async () => {
    const execution = await setup(async ({ budget, execution }) => {
      expect(await budget.reserve("call-a", { maxTotalTokens: 8, maxCostUsdMicros: 7 })).toBe("reserved");
      const result = report(execution, "call-a", [usage(3), undefined]);
      expect(await budget.reconcile("call-a", result)).toBe("reconciled");
      expect(await budget.reserve("call-b", { maxTotalTokens: 3, maxCostUsdMicros: 4 })).toBe("insufficient");
      return { status: "failed" };
    });
    await execution.run();
    expect(await execution.read()).toMatchObject({
      terminalOutcome: { code: "EXECUTION_FAILED" }, budget: {
        tokens: { reserved: 5, consumed: 3, available: 2, unknownUsage: true },
        costUsdMicros: { reserved: 7, consumed: 0, available: 3, unknownUsage: true }
      }
    });
  });

  it("keeps safe-integer totals and blocks further calls after token and cost overflow", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const lifecycle = await setup(async ({ budget, execution }) => {
      const allowance = { maxTotalTokens: 1, maxCostUsdMicros: 1 };
      expect(await budget.reserve("call-a", allowance)).toBe("reserved");
      expect(await budget.reserve("call-b", allowance)).toBe("reserved");
      expect(await budget.reconcile("call-a", report(execution, "call-a", [usage(max, max)]))).toBe("reconciled");
      expect((await lifecycle.read()).budget).toMatchObject({ tokens: { consumed: max }, costUsdMicros: { consumed: max } });
      expect(await budget.reconcile("call-b", report(execution, "call-b", [usage(1, 1)]))).toBe("reconciled");
      expect(await budget.reserve("call-c", allowance)).toBe("insufficient");
      return { status: "failed" };
    });
    await lifecycle.run();
    expect(await lifecycle.read()).toMatchObject({
      terminalOutcome: { code: "EXECUTION_FAILED" }, budget: {
        tokens: { consumed: null, available: 0, overflow: true },
        costUsdMicros: { consumed: null, available: 0, overflow: true }
      }
    });
  });

  it("retains the accepted Model Gateway usage_overflow failure and its attempt evidence", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const execution = await setup(async ({ budget, execution }) => {
      const allowance = { maxTotalTokens: 4, maxCostUsdMicros: 4 };
      expect(await budget.reserve("call-a", allowance)).toBe("reserved");
      const maxCost = report(execution, "call-a", [usage(1, max), usage(1, 1)], "usage_overflow");
      expect(await budget.reconcile("call-a", maxCost)).toBe("reconciled");
      expect(await budget.reserve("call-b", allowance)).toBe("insufficient");
      return { status: "failed" };
    });
    await execution.run();
    expect(await execution.read()).toMatchObject({
      terminalOutcome: { code: "EXECUTION_FAILED" }, budget: {
        usageOverflow: true, tokens: { consumed: 2, available: 0, overflow: false },
        costUsdMicros: { consumed: null, available: 0, overflow: true }
      }
    });
  });

  it("settles previously reserved usage after cancellation without changing terminal lifecycle state", async () => {
    let onStarted: (input: Parameters<ExecutionHandler["execute"]>[0]) => void = () => {};
    const started = new Promise<Parameters<ExecutionHandler["execute"]>[0]>((resolve) => { onStarted = resolve; });
    const execution = await setup(async (input) => {
      expect(await input.budget.reserve("call-a", { maxTotalTokens: 8, maxCostUsdMicros: 8 })).toBe("reserved");
      onStarted(input);
      return new Promise(() => {});
    });
    const running = execution.run();
    const input = await started;
    expect((await execution.cancel()).status).toBe("running");
    expect(await running).toBe("processed");
    const before = await execution.read();
    expect(before).toMatchObject({ status: "cancelled", budget: { tokens: { reserved: 8, unknownUsage: true } } });
    expect(input.signal.aborted).toBe(true);
    expect(await input.budget.reserve("too-late", { maxTotalTokens: 1, maxCostUsdMicros: 1 })).toBe("unavailable");
    const result = report(input.execution, "call-a", [usage(3, 2)], "cancelled");
    expect(await input.budget.reconcile("call-a", result)).toBe("reconciled");
    const after = await execution.read();
    expect(after).toMatchObject({ status: before.status, completedAt: before.completedAt, revision: before.revision,
      budget: { tokens: { reserved: 0, consumed: 3, available: 7 }, costUsdMicros: { reserved: 0, consumed: 2 } } });
  });
});
