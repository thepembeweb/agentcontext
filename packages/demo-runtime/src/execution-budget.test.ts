import { describe, expect, it, vi } from "vitest";
import { ModelResultDto, ModelUsageDto } from "@agentcontext/contracts/model-gateway";
import type { ModelFailureCode, ModelResult, ModelUsage } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import type { PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import type { ExecutionHandler } from "@agentcontext/ports/execution";
import { createDemoRuntime, demoOrganisation } from "./index";

const timestamp = "2026-01-02T00:00:00.000Z";
const workspaceId = "workspace-platform";
const agentProfileId = "agent-lambda-investigator";
const actor = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "budget-test" };
const hasher: PasswordHasher = {
  hash: async (value) => value,
  verify: async (value, hash) => value === hash
};
const tokens: SessionTokenProvider = {
  issue: async () => { throw new Error("Budget tests do not create sessions"); },
  hash: hasher.hash, verify: hasher.verify
};

async function setup(execute: ExecutionHandler["execute"], grant?: { expiresAt?: string }) {
  let now = Date.parse(timestamp);
  const runtime = await createDemoRuntime({
    clock: { now: () => new Date(now) }, hasher, tokens, executionHandler: { execute },
    executionCeilings: { maxSteps: 5, maxToolInvocations: 5, maxDurationMs: 60_000, maxRetries: 2,
      maxTotalTokens: 10, maxCostUsdMicros: 10 }
  });
  const { executionService, executionWorker, executionRepository, resourceGrants } = runtime.state;
  const initiator = grant ? { ...actor, principalId: "user-jordan" } : actor;
  const accessGrant = grant ? await resourceGrants.add(actor, workspaceId, {
    resourceType: "agent", resourceId: agentProfileId, subjectType: "user", subjectId: initiator.principalId,
    actions: ["agent:execute"], effect: "allow", expiresAt: grant.expiresAt ?? null
  }) : undefined;
  const started = await executionService.create(initiator, workspaceId, { agentProfileId });
  return {
    initial: started,
    repository: executionRepository,
    advance: (milliseconds: number) => { now += milliseconds; },
    revoke: async () => {
      if (!accessGrant) throw new Error("Expected an explicit execution grant");
      await resourceGrants.remove(actor, workspaceId, accessGrant.id);
    },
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

describe("M3.3 budget reservation authorisation", () => {
  const allowance = { maxTotalTokens: 4, maxCostUsdMicros: 4 };
  const leaseMs = 100;
  const expiresAt = new Date(Date.parse(timestamp) + leaseMs).toISOString();

  it("admits a current grant, denies new reservations after revocation and settles incurred usage after completion", async () => {
    let settle: () => Promise<string> = async () => { throw new Error("Expected a model reservation"); };
    const lifecycle = await setup(async ({ budget, execution }) => {
      expect(execution).toMatchObject({ status: "running", principalId: "user-jordan", budget: { revision: 0 } });
      expect(await budget.reserve("incurred", allowance)).toBe("reserved");
      const before = await lifecycle.read();
      await lifecycle.revoke();
      expect(await budget.reserve("after-revocation", allowance)).toBe("authorisation_denied");
      expect((await lifecycle.read()).budget).toEqual(before.budget);
      settle = () => budget.reconcile("incurred", report(execution, "incurred", [usage(2, 1)]));
      return { status: "succeeded" };
    }, {});
    expect(await lifecycle.run()).toBe("processed");
    const { budget: before, ...terminal } = await lifecycle.read();
    expect(terminal).toMatchObject({ status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" } });
    expect(before.revision).toBe(1);
    expect(await settle()).toBe("reconciled");
    const { budget: after, ...latest } = await lifecycle.read();
    expect(latest).toEqual(terminal);
    expect(after).toMatchObject({ revision: 2, tokens: { reserved: 0, consumed: 2 } });
  });

  it("rejects a new reservation when its grant has already expired", async () => {
    const lifecycle = await setup(async ({ budget }) => {
      lifecycle.advance(leaseMs);
      expect(await budget.reserve("expired", allowance)).toBe("authorisation_denied");
      return { status: "succeeded" };
    }, { expiresAt });
    const reserve = vi.spyOn(lifecycle.repository, "reserveModelCall");
    expect(await lifecycle.run()).toBe("processed");
    expect(reserve).not.toHaveBeenCalled();
    expect(await lifecycle.read()).toMatchObject({
      status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" }, budget: lifecycle.initial.budget
    });
  });

  it.each(["revoked", "expired"] as const)("rejects a proof that is %s before the repository mutation", async (change) => {
    const lifecycle = await setup(async ({ budget }) => {
      expect(await budget.reserve("lost-proof", allowance)).toBe("stale_authorisation");
      return { status: "succeeded" };
    }, { expiresAt });
    const reserve = lifecycle.repository.reserveModelCall.bind(lifecycle.repository);
    const reservation = vi.spyOn(lifecycle.repository, "reserveModelCall").mockImplementationOnce(async (...args) => {
      if (change === "revoked") await lifecycle.revoke();
      else lifecycle.advance(leaseMs);
      return reserve(...args);
    });
    expect(await lifecycle.run()).toBe("processed");
    expect(reservation).toHaveBeenCalledOnce();
    expect(await lifecycle.read()).toMatchObject({
      status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" }, budget: lifecycle.initial.budget
    });
  });
});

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
      expect(await Promise.all([
        budget.reconcile("call-a", result),
        budget.reconcile("call-a", result),
        budget.reconcile("call-a", report(execution, "call-a", [usage(5, 3)]))
      ])).toEqual(["reconciled", "unchanged", "conflict"]);
      return { status: "failed" };
    });
    expect(await execution.run()).toBe("processed");
    expect(await execution.read()).toMatchObject({
      status: "failed", terminalOutcome: { code: "EXECUTION_FAILED" }, workerAttempts: 1, budget: {
        revision: 2,
        tokens: { reserved: 0, consumed: 4, available: 6, unknownUsage: false },
        costUsdMicros: { reserved: 0, consumed: 3, available: 7, unknownUsage: false }
      }
    });
  });

  it("advances the budget revision once per concurrent accounting change while leaving lifecycle fields unchanged", async () => {
    const allowance = { maxTotalTokens: 5, maxCostUsdMicros: 5 };
    const lifecycle = await setup(async ({ budget, execution }) => {
      const { budget: before, ...claimed } = await lifecycle.read();
      expect(before.revision).toBe(0);
      expect(await Promise.all([budget.reserve("first", allowance), budget.reserve("second", allowance)]))
        .toEqual(["reserved", "reserved"]);
      const { budget: reserved, ...running } = await lifecycle.read();
      expect(running).toEqual(claimed);
      expect(reserved.revision).toBe(2);
      expect(await Promise.all([
        budget.reconcile("first", report(execution, "first", [usage(1, 2)])),
        budget.reconcile("second", report(execution, "second", [usage(3, 4)]))
      ])).toEqual(["reconciled", "reconciled"]);
      const { budget: settled, ...stillRunning } = await lifecycle.read();
      expect(stillRunning).toEqual(claimed);
      expect(settled).toMatchObject({ revision: 4, tokens: { reserved: 0, consumed: 4 }, costUsdMicros: { reserved: 0, consumed: 6 } });
      return { status: "waiting-tool" };
    });
    expect(lifecycle.initial.budget.revision).toBe(0);
    expect(await lifecycle.run()).toBe("processed");
    expect(await lifecycle.read()).toMatchObject({ status: "waiting-tool", revision: 3, budget: { revision: 4 } });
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
      expect((await lifecycle.read()).budget).toMatchObject({ revision: 3, tokens: { consumed: max }, costUsdMicros: { consumed: max } });
      expect(await budget.reconcile("call-b", report(execution, "call-b", [usage(1, 1)]))).toBe("reconciled");
      expect(await budget.reserve("call-c", allowance)).toBe("insufficient");
      return { status: "failed" };
    });
    await lifecycle.run();
    expect(await lifecycle.read()).toMatchObject({
      terminalOutcome: { code: "EXECUTION_FAILED" }, budget: {
        revision: 4,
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
        revision: 2, usageOverflow: true, tokens: { consumed: 2, available: 0, overflow: false },
        costUsdMicros: { consumed: null, available: 0, overflow: true }
      }
    });
  });

  it("preserves reservations and settlements at the last representable accounting revision", async () => {
    const allowance = { maxTotalTokens: 2, maxCostUsdMicros: 2 };
    let verified = false;
    const lifecycle = await setup(async ({ budget, execution }) => {
      const completed = report(execution, "settled", [usage(1, 1)]);
      expect(await budget.reserve("settled", allowance)).toBe("reserved");
      expect(await budget.reserve("pending", allowance)).toBe("reserved");
      // A persisted counter one write from exhaustion cannot be reached by iterating in a test.
      const account = lifecycle.repository["accounting"].get(execution.id)!;
      account.revision = Number.MAX_SAFE_INTEGER - 1;
      expect(await budget.reconcile("settled", completed)).toBe("reconciled");
      const before = await lifecycle.read();
      expect(before.budget.revision).toBe(Number.MAX_SAFE_INTEGER);
      expect(await budget.reserve("new", allowance)).toBe("revision_exhausted");
      expect(await budget.reconcile("pending", report(execution, "pending", [usage(1, 1)]))).toBe("revision_exhausted");
      expect(await budget.reserve("pending", allowance)).toBe("unchanged");
      expect(await budget.reconcile("settled", completed)).toBe("unchanged");
      expect(await lifecycle.read()).toEqual(before);
      verified = true;
      return { status: "failed" };
    });
    expect(await lifecycle.run()).toBe("processed");
    expect(verified).toBe(true);
    expect((await lifecycle.read()).budget.revision).toBe(Number.MAX_SAFE_INTEGER);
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
    const { budget: before, ...terminal } = await execution.read();
    expect(terminal.status).toBe("cancelled");
    expect(before).toMatchObject({ revision: 1, tokens: { reserved: 8, unknownUsage: true } });
    expect(input.signal.aborted).toBe(true);
    expect(await input.budget.reserve("too-late", { maxTotalTokens: 1, maxCostUsdMicros: 1 })).toBe("unavailable");
    expect((await execution.read()).budget).toEqual(before);
    const result = report(input.execution, "call-a", [usage(3, 2)], "cancelled");
    expect(await input.budget.reconcile("call-a", result)).toBe("reconciled");
    const { budget: after, ...latest } = await execution.read();
    expect(latest).toEqual(terminal);
    expect(after).toMatchObject({ revision: 2, tokens: { reserved: 0, consumed: 3, available: 7 }, costUsdMicros: { reserved: 0, consumed: 2 } });
  });
});
