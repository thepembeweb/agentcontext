import { describe, expect, it, vi } from "vitest";
import { AuthorisationDeniedError, InvalidCompositionError, PlatformInvalidInputError } from "@agentcontext/application";
import {
  ExecutionCancellationRegistry, ExecutionConflictError, ExecutionDispatchError, ExecutionNotFoundError,
  ExecutionProfileUnavailableError, ExecutionService, ExecutionWorker
} from "@agentcontext/application/execution";
import { ScriptedExecutionHandler, type ScriptedExecutionPlan } from "@agentcontext/adapters-mock/execution";
import type { AgentReader, Clock, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import type { ExecutionHandler, ExecutionQueue } from "@agentcontext/ports/execution";
import { createDemoRuntime } from "./index";
import { demoOrganisation } from "./fixtures";
import { executionCodecs, systemExecutionScheduler } from "./execution-runtime";

const workspaceId = "workspace-platform";
const profileId = "agent-lambda-investigator";
const startTime = "2026-01-02T00:00:00.000Z";
const hasher: PasswordHasher = {
  hash: async (value) => `synthetic:${value}`,
  verify: async (value, hash) => hash === `synthetic:${value}`
};
const tokens: SessionTokenProvider = {
  issue: async () => { throw new Error("Execution tests do not create sessions"); },
  hash: hasher.hash,
  verify: async () => false
};

function mutableClock(initial = startTime): { clock: Clock; advance: (milliseconds: number) => void } {
  let current = new Date(initial);
  return {
    clock: { now: () => new Date(current) },
    advance(milliseconds) { current = new Date(current.getTime() + milliseconds); }
  };
}

function actor(principalId = "user-daniel") {
  return { principalId, organisationId: demoOrganisation.id, requestId: `execution-test-${principalId}` };
}

async function setup(options: {
  handler?: ExecutionHandler;
  executionCeilings?: Parameters<typeof createDemoRuntime>[0]["executionCeilings"];
} = {}) {
  const time = mutableClock();
  const runtime = await createDemoRuntime({
    clock: time.clock, hasher, tokens,
    ...(options.handler ? { executionHandler: options.handler } : {}),
    ...(options.executionCeilings ? { executionCeilings: options.executionCeilings } : {})
  });
  return { runtime, time };
}

async function createExecution(runtime: Awaited<ReturnType<typeof createDemoRuntime>>, principalId = "user-daniel") {
  return runtime.state.executionService.create(actor(principalId), workspaceId, { agentProfileId: profileId });
}

async function grant(
  runtime: Awaited<ReturnType<typeof createDemoRuntime>>,
  input: { principalId: string; permission: "agent:execute" | "agent:read"; expiresAt?: string | null }
): Promise<void> {
  const grantId = `grant-${input.principalId}-${input.permission.replace(":", "-")}`;
  const timestamp = startTime;
  const result = await runtime.state.identity.addGrant({
    id: grantId,
    workspaceId,
    resourceType: "agent",
    resourceId: profileId,
    subjectType: "user",
    subjectId: input.principalId,
    actions: [input.permission],
    effect: "allow",
    createdBy: "user-daniel",
    createdAt: timestamp,
    expiresAt: input.expiresAt ?? null
  }, {
    id: `audit-${grantId}`,
    organisationId: demoOrganisation.id,
    workspaceId,
    actorId: "user-daniel",
    action: "resource-grant:add",
    resourceType: "resource-grant",
    resourceId: grantId,
    outcome: "success",
    requestId: "execution-test-grant",
    timestamp,
    metadata: {}
  }, null);
  expect(result).toBe("created");
}

describe("M3.3 execution creation and IAM", () => {
  it("rejects spoofed identity, permissions and composition at the application boundary", async () => {
    const { runtime } = await setup();
    for (const body of [{ principalId: "user-olivia" }, { organisationId: demoOrganisation.id },
      { permissions: ["agent:execute"] }, { compositionSnapshot: {} }]) {
      await expect(runtime.state.executionService.create(actor(), workspaceId, { agentProfileId: profileId, ...body }))
        .rejects.toBeInstanceOf(PlatformInvalidInputError);
    }
    expect(await runtime.state.executionRepository.listByWorkspace(workspaceId)).toEqual([]);
  });

  it("makes a concurrent keyed execution start idempotent across queue publication", async () => {
    const { runtime } = await setup();
    const { executionService, executionWorker, executionHandler } = runtime.state;
    const request = { agentProfileId: profileId, idempotencyKey: "logical-start" };
    const [first, replay] = await Promise.all([
      executionService.create(actor(), workspaceId, request), executionService.create(actor(), workspaceId, request)
    ]);
    expect(replay.id).toBe(first.id);
    expect(await executionWorker.processNext()).toBe("processed");
    expect(await executionWorker.processNext()).toBe("ignored");
    expect((await executionService.create(actor(), workspaceId, request)).status).toBe("succeeded");
    if (!(executionHandler instanceof ScriptedExecutionHandler)) throw new Error("Expected scripted execution handler");
    expect(executionHandler.invocationCount(first.id)).toBe(1);
  });

  it("fences authorisation expiry at persistence and claim", async () => {
    const leaseMs = 100;
    const expiresAt = new Date(Date.parse(startTime) + leaseMs).toISOString();
    const { runtime, time } = await setup();
    await grant(runtime, { principalId: "user-jordan", permission: "agent:execute", expiresAt });
    const repository = runtime.state.executionRepository;
    const create = repository.create.bind(repository);
    vi.spyOn(repository, "create").mockImplementationOnce((value, authorise, key) => {
      time.advance(leaseMs);
      return create(value, authorise, key);
    });
    await expect(createExecution(runtime, "user-jordan")).rejects.toBeInstanceOf(ExecutionConflictError);
    expect(await repository.listByWorkspace(workspaceId)).toEqual([]);
    expect(runtime.state.executionQueue.pendingCount()).toBe(0);

    const queuedRuntime = await setup();
    const state = queuedRuntime.runtime.state;
    await grant(queuedRuntime.runtime, { principalId: "user-jordan", permission: "agent:execute", expiresAt });
    const execution = await createExecution(queuedRuntime.runtime, "user-jordan");
    const transition = state.executionRepository.transition.bind(state.executionRepository);
    vi.spyOn(state.executionRepository, "transition").mockImplementationOnce((command) => {
      queuedRuntime.time.advance(leaseMs);
      return transition(command);
    });
    await expect(state.executionWorker.processNext()).rejects.toThrow(/Access state changed/u);
    expect(await state.executionRepository.findById(execution.id)).toMatchObject({ status: "queued", workerAttempts: 0 });
    expect(state.executionQueue.pendingCount()).toBe(1);
    expect(await state.executionWorker.processNext()).toBe("processed");
    expect(await state.executionRepository.findById(execution.id)).toMatchObject({
      status: "failed", workerAttempts: 0, terminalOutcome: { code: "AUTHORIZATION_REVOKED" }
    });
  });

  it("authorises before pinning and stores the exact immutable profile version", async () => {
    const { runtime } = await setup();
    const execution = await createExecution(runtime, "user-alex");
    expect(execution.status).toBe("queued");
    expect(execution.principalId).toBe("user-alex");
    expect(execution.compositionSnapshot.agentProfileVersionId).toBe(`${profileId}-v1`);
    expect(execution.compositionSnapshot.agentProfileVersion).toBe(1);
    expect(execution.correlationId).toMatch(/^correlation-/u);
    expect(execution.effectiveLimits).toEqual({
      ...execution.compositionSnapshot.executionLimits, maxCostUsdMicros: 10_000_000
    });

    const original = await runtime.state.compositionRepository.findProfileVersion(profileId, `${profileId}-v1`);
    if (!original) throw new Error("Profile version fixture is missing");
    const nextVersion = {
      ...original, id: `${profileId}-v2`, version: 2, createdAt: "2026-01-03T00:00:00.000Z"
    };
    expect(await runtime.state.compositionRepository.appendVersion(nextVersion, original.id)).toBe("updated");
    const newerExecution = await createExecution(runtime, "user-alex");
    expect(newerExecution.compositionSnapshot.agentProfileVersionId).toBe(`${profileId}-v2`);
    expect((await runtime.state.executionRepository.findById(execution.id))?.compositionSnapshot.agentProfileVersionId)
      .toBe(`${profileId}-v1`);

    Reflect.set(execution.compositionSnapshot.modelConfiguration, "modelId", "mutated");
    expect((await runtime.state.executionRepository.findById(execution.id))?.compositionSnapshot.modelConfiguration.modelId)
      .toBe("composition-demo");
  });

  it("rejects unauthorised, cross-workspace, disabled and invalid composition requests", async () => {
    const { runtime, time } = await setup();
    const pin = vi.spyOn(runtime.state.compositionValidator, "pin");
    await expect(createExecution(runtime, "user-jordan")).rejects.toBeInstanceOf(AuthorisationDeniedError);
    expect(pin).not.toHaveBeenCalled();

    const created = await createExecution(runtime);
    await expect(runtime.state.executionService.get(actor(), "workspace-cloud", created.id))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
    await expect(runtime.state.executionService.create(actor(), "workspace-cloud", { agentProfileId: profileId }))
      .rejects.toBeInstanceOf(ExecutionProfileUnavailableError);

    const state = runtime.state;
    const activeReader: AgentReader = state.agents;
    const disabledReader: AgentReader = {
      listByWorkspace: async (id) => (await activeReader.listByWorkspace(id)).map((item) =>
        item.id === profileId ? { ...item, status: "disabled" as const } : item)
    };
    const service = new ExecutionService({
      connectorGovernance: state.connectorGovernance,
      protectedContentCurrent: () => false, trustedModelText: () => null, safeCheckpointModelContent: () => false,
      repository: state.executionRepository, queue: state.executionQueue, compositions: state.compositionRepository,
      validator: state.compositionValidator, agents: disabledReader, authorisation: state.authorisation, clock: time.clock,
      authorisationCurrent: (proof) => state.identity.isAuthorisationProofCurrent(proof, time.clock), codecs: executionCodecs,
      ids: state.ids, audit: state.audit,
      executionCeilings: { maxSteps: 100, maxToolInvocations: 100, maxDurationMs: 60_000, maxRetries: 3 },
      simulationGeneration: () => runtime.state.simulationGeneration, cancellations: new ExecutionCancellationRegistry()
    });
    await expect(service.create(actor(), workspaceId, { agentProfileId: profileId })).rejects.toBeInstanceOf(ExecutionProfileUnavailableError);

    const invalidCompositionService = new ExecutionService({
      connectorGovernance: state.connectorGovernance,
      protectedContentCurrent: () => false, trustedModelText: () => null, safeCheckpointModelContent: () => false,
      repository: state.executionRepository, queue: state.executionQueue, compositions: state.compositionRepository,
      validator: { pin: async () => { throw new InvalidCompositionError([]); } },
      agents: activeReader, authorisation: state.authorisation, clock: time.clock, ids: state.ids, audit: state.audit,
      authorisationCurrent: (proof) => state.identity.isAuthorisationProofCurrent(proof, time.clock), codecs: executionCodecs,
      executionCeilings: { maxSteps: 100, maxToolInvocations: 100, maxDurationMs: 60_000, maxRetries: 3 },
      simulationGeneration: () => runtime.state.simulationGeneration, cancellations: new ExecutionCancellationRegistry()
    });
    await expect(invalidCompositionService.create(actor(), workspaceId, { agentProfileId: profileId })).rejects.toBeInstanceOf(InvalidCompositionError);
  });

  it("caps profile limits at trusted effective ceilings", async () => {
    const { runtime } = await setup({
      executionCeilings: {
        maxSteps: 5, maxToolInvocations: 4, maxDurationMs: 10_000, maxRetries: 0,
        maxTotalTokens: 1_000, maxCostUsdMicros: 500
      }
    });
    expect((await createExecution(runtime)).effectiveLimits).toEqual({
      maxSteps: 5, maxToolInvocations: 4, maxDurationMs: 10_000, maxRetries: 0,
      maxTotalTokens: 1_000, maxCostUsdMicros: 500
    });
  });

  it("uses a current access check before exposing historical execution records", async () => {
    const { runtime } = await setup();
    const execution = await createExecution(runtime, "user-alex");
    const deny = {
      id: "deny-agent-read", workspaceId, resourceType: "agent" as const, resourceId: profileId,
      subjectType: "user" as const, subjectId: "user-alex", actions: ["agent:read" as const],
      effect: "deny" as const, createdBy: "user-daniel", createdAt: startTime, expiresAt: null
    };
    const result = await runtime.state.identity.addGrant(deny, {
      id: "audit-deny-agent-read", organisationId: demoOrganisation.id, workspaceId, actorId: "user-daniel",
      action: "resource-grant:add", resourceType: "resource-grant", resourceId: deny.id, outcome: "success",
      requestId: "execution-test-deny", timestamp: startTime, metadata: {}
    }, null);
    expect(result).toBe("created");
    await expect(runtime.state.executionService.get(actor("user-alex"), workspaceId, execution.id))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
    expect(await runtime.state.executionService.list(actor("user-alex"), workspaceId)).toEqual([]);
  });

  it("does not expose historical execution metadata after its read grant expires", async () => {
    const { runtime, time } = await setup();
    const execution = await createExecution(runtime, "user-alex");
    const authorisation = runtime.state.authorisation;
    const evaluate = authorisation.evaluateWithValidity.bind(authorisation);
    let readChecks = 0;
    vi.spyOn(authorisation, "evaluateWithValidity").mockImplementation(async (request) => {
      const result = await evaluate(request);
      if (request.action !== "agent:read") return result;
      readChecks += 1;
      if (readChecks === 1) time.advance(10);
      return { ...result, validUntil: Date.parse(startTime) + 10 };
    });

    await expect(runtime.state.executionService.get(actor("user-alex"), workspaceId, execution.id))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
    expect(readChecks).toBe(2);
  });
});

describe("M3.3 queue and worker", () => {
  it("runs a queued execution once despite duplicate delivery and acknowledges after persistence", async () => {
    const { runtime, time } = await setup();
    const execution = await createExecution(runtime);
    const message = { executionId: execution.id, simulationGeneration: execution.simulationGeneration };
    await runtime.state.executionQueue.simulateDuplicate(message);

    const underlying = runtime.state.executionQueue;
    const queue: ExecutionQueue = {
      enqueue: (item) => underlying.enqueue(item),
      receive: () => underlying.receive(),
      retry: (id) => underlying.retry(id),
      acknowledge: async (id) => {
        expect((await runtime.state.executionRepository.findById(execution.id))?.status).toBe("succeeded");
        await underlying.acknowledge(id);
      }
    };
    const worker = new ExecutionWorker({
      workerId: "test-worker", leaseDurationMs: 30_000,
      repository: runtime.state.executionRepository, queue, handler: runtime.state.executionHandler,
      authorisation: runtime.state.authorisation, agents: runtime.state.agents,
      authorisationCurrent: (proof) => runtime.state.identity.isAuthorisationProofCurrent(proof, time.clock),
      scheduler: systemExecutionScheduler, codecs: executionCodecs,
      compositions: runtime.state.compositionRepository, clock: time.clock,
      audit: runtime.state.audit, cancellations: runtime.state.cancellations,
      simulationGeneration: () => runtime.state.simulationGeneration
    });

    expect(await worker.processNext()).toBe("processed");
    expect((await runtime.state.executionRepository.findById(execution.id))?.status).toBe("succeeded");
    expect(await worker.processNext()).toBe("ignored");
    if (!(runtime.state.executionHandler instanceof ScriptedExecutionHandler)) throw new Error("Expected scripted handler");
    expect(runtime.state.executionHandler.invocationCount(execution.id)).toBe(1);
    expect((await runtime.state.identity.audit.listByOrganisation(demoOrganisation.id))
      .filter((entry) => entry.resourceId === execution.id && entry.resourceType === "execution").length).toBeGreaterThanOrEqual(3);
  });

  it("does not start a second handler for concurrent duplicate deliveries", async () => {
    let markStarted!: () => void;
    let complete!: (result: { status: "succeeded"; summary: string }) => void;
    let invocations = 0;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const handler: ExecutionHandler = {
      execute: async () => {
        invocations += 1;
        markStarted();
        return new Promise((resolve) => { complete = resolve; });
      }
    };
    const { runtime } = await setup({ handler });
    const execution = await createExecution(runtime);
    await runtime.state.executionQueue.simulateDuplicate({
      executionId: execution.id, simulationGeneration: execution.simulationGeneration
    });
    const first = runtime.state.executionWorker.processNext();
    await started;
    await expect(runtime.state.executionWorker.processNext()).resolves.toBe("ignored");
    complete({ status: "succeeded", summary: "Complete." });
    await expect(first).resolves.toBe("processed");
    expect(invocations).toBe(1);
  });

  it("records scripted and thrown handler failures without exposing raw failure text", async () => {
    const plans = new Map<string, ScriptedExecutionPlan>();
    const handler = new ScriptedExecutionHandler(plans);
    const { runtime } = await setup({ handler });
    const scripted = await createExecution(runtime);
    plans.set(scripted.id, { status: "failed" });
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(scripted.id))?.terminalOutcome)
      .toEqual({ status: "failed", code: "EXECUTION_FAILED", message: "The simulated execution failed." });

    const throwingHandler: ExecutionHandler = {
      execute: async () => { throw new Error("sensitive provider payload"); }
    };
    const throwingRuntime = await setup({ handler: throwingHandler });
    const thrown = await createExecution(throwingRuntime.runtime);
    await throwingRuntime.runtime.state.executionWorker.processNext();
    const outcome = (await throwingRuntime.runtime.state.executionRepository.findById(thrown.id))?.terminalOutcome;
    expect(outcome).toEqual({ status: "failed", code: "HANDLER_FAILED", message: "Execution failed unexpectedly." });
    expect(JSON.stringify(outcome)).not.toContain("sensitive provider payload");

    const summaryRuntime = await setup({
      handler: { execute: async () => ({ status: "succeeded", summary: "safe\u0000 summary\ncontinued" }) }
    });
    const summarized = await createExecution(summaryRuntime.runtime);
    await summaryRuntime.runtime.state.executionWorker.processNext();
    expect((await summaryRuntime.runtime.state.executionRepository.findById(summarized.id))?.terminalOutcome)
      .toEqual({ status: "succeeded", summary: "safe  summary continued" });
  });

  it("does not invoke the handler after execution access is revoked or its grant expires", async () => {
    const plans = new Map<string, ScriptedExecutionPlan>();
    const handler = new ScriptedExecutionHandler(plans);
    const { runtime, time } = await setup({ handler });
    const execution = await createExecution(runtime, "user-alex");
    await grant(runtime, { principalId: "user-alex", permission: "agent:execute" });
    const deny = {
      id: "deny-execution", workspaceId, resourceType: "agent" as const, resourceId: profileId,
      subjectType: "user" as const, subjectId: "user-alex", actions: ["agent:execute" as const],
      effect: "deny" as const, createdBy: "user-daniel", createdAt: startTime, expiresAt: null
    };
    await runtime.state.identity.addGrant(deny, {
      id: "audit-deny-execution", organisationId: demoOrganisation.id, workspaceId, actorId: "user-daniel",
      action: "resource-grant:add", resourceType: "resource-grant", resourceId: deny.id, outcome: "success",
      requestId: "execution-test-deny", timestamp: startTime, metadata: {}
    }, null);
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(execution.id))?.terminalOutcome)
      .toMatchObject({ status: "failed", code: "AUTHORIZATION_REVOKED" });
    expect(handler.invocationCount(execution.id)).toBe(0);

    const expiry = new Date(time.clock.now().getTime() + 1_000).toISOString();
    await grant(runtime, { principalId: "user-jordan", permission: "agent:execute", expiresAt: expiry });
    const expiring = await createExecution(runtime, "user-jordan");
    time.advance(1_001);
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(expiring.id))?.terminalOutcome)
      .toMatchObject({ status: "failed", code: "AUTHORIZATION_REVOKED" });
    expect(handler.invocationCount(expiring.id)).toBe(0);
  });

  it("keeps a queue-publication failure recoverable without losing the queued record", async () => {
    const { runtime } = await setup();
    runtime.state.executionQueue.failNextEnqueue();
    await expect(createExecution(runtime)).rejects.toBeInstanceOf(ExecutionDispatchError);
    const [queued] = await runtime.state.executionRepository.listByWorkspace(workspaceId);
    expect(queued?.status).toBe("queued");
    expect(await runtime.state.executionService.recoverQueued()).toBe(1);
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(queued!.id))?.status).toBe("succeeded");
  });

  it("supports waiting states and cancellation before or while work is running", async () => {
    const plans = new Map<string, ScriptedExecutionPlan>();
    const handler = new ScriptedExecutionHandler(plans);
    const { runtime } = await setup({ handler });

    const beforeStart = await createExecution(runtime);
    const cancelledBeforeStart = await runtime.state.executionService.cancel(actor(), workspaceId, beforeStart.id);
    expect(cancelledBeforeStart.status).toBe("cancelled");
    expect(await runtime.state.executionService.cancel(actor(), workspaceId, beforeStart.id)).toEqual(cancelledBeforeStart);
    await runtime.state.executionWorker.processNext();
    expect(handler.invocationCount(beforeStart.id)).toBe(0);

    const waitingHuman = await createExecution(runtime);
    plans.set(waitingHuman.id, { status: "waiting-human" });
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(waitingHuman.id))?.status).toBe("waiting-human");
    expect((await runtime.state.executionService.cancel(actor(), workspaceId, waitingHuman.id)).status).toBe("cancelled");

    const waitingTool = await createExecution(runtime);
    plans.set(waitingTool.id, { status: "waiting-tool" });
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(waitingTool.id))?.status).toBe("waiting-tool");
    expect((await runtime.state.executionService.cancel(actor(), workspaceId, waitingTool.id)).status).toBe("cancelled");

    const resumed = await createExecution(runtime);
    plans.set(resumed.id, async ({ execution, persistCheckpoint }) => {
      expect(await persistCheckpoint({
        id: "waiting", namespace: "", parentId: null, graph: execution.compositionSnapshot.graph,
        formatVersion: 1, state: { step: "waiting-human" }, pendingWrites: []
      })).toBe("persisted");
      return { status: "waiting-human" };
    });
    await runtime.state.executionWorker.processNext();
    const waitingRecord = await runtime.state.executionRepository.findById(resumed.id);
    if (!waitingRecord) throw new Error("Waiting execution was not persisted");
    expect((await runtime.state.executionRepository.transition({
      executionId: resumed.id, simulationGeneration: resumed.simulationGeneration,
      expectedRevision: waitingRecord.revision, status: "queued", occurredAt: startTime, terminalOutcome: null
    })).status).toBe("updated");
    plans.set(resumed.id, { status: "succeeded", summary: "Resumed." });
    await runtime.state.executionQueue.enqueue({
      executionId: resumed.id, simulationGeneration: resumed.simulationGeneration
    });
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionRepository.findById(resumed.id))?.status).toBe("succeeded");

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const nonCooperative: ExecutionHandler = {
      execute: async () => {
        markStarted();
        return new Promise(() => {});
      }
    };
    const runningRuntime = await setup({ handler: nonCooperative });
    const running = await createExecution(runningRuntime.runtime);
    const processing = runningRuntime.runtime.state.executionWorker.processNext();
    await started;
    const cancellation = await runningRuntime.runtime.state.executionService.cancel(actor(), workspaceId, running.id);
    expect(cancellation.status).toBe("running");
    expect(cancellation.cancellationRequestedAt).not.toBeNull();
    await expect(processing).resolves.toBe("processed");
    expect((await runningRuntime.runtime.state.executionRepository.findById(running.id))?.status).toBe("cancelled");
  });

  it("wins the cancellation/completion race and ignores a late successful handler result", async () => {
    let markStarted!: () => void;
    let complete!: (result: { status: "succeeded"; summary: string }) => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const handler: ExecutionHandler = {
      execute: async () => {
        markStarted();
        return new Promise((resolve) => { complete = resolve; });
      }
    };
    const { runtime } = await setup({ handler });
    const execution = await createExecution(runtime);
    const processing = runtime.state.executionWorker.processNext();
    await started;
    await runtime.state.executionService.cancel(actor(), workspaceId, execution.id);
    await expect(processing).resolves.toBe("processed");
    complete({ status: "succeeded", summary: "late success" });
    await Promise.resolve();
    expect((await runtime.state.executionRepository.findById(execution.id))?.terminalOutcome)
      .toEqual({ status: "cancelled" });
  });

  it("bounds non-cooperative handlers by the effective duration limit", async () => {
    vi.useFakeTimers();
    try {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      const nonCooperative: ExecutionHandler = {
        execute: async () => {
          markStarted();
          return new Promise(() => {});
        }
      };
      const { runtime } = await setup({ handler: nonCooperative });
      const execution = await createExecution(runtime);
      const processing = runtime.state.executionWorker.processNext();
      await started;
      await vi.advanceTimersByTimeAsync(execution.effectiveLimits.maxDurationMs);
      await expect(processing).resolves.toBe("processed");
      expect((await runtime.state.executionRepository.findById(execution.id))?.terminalOutcome)
        .toMatchObject({ status: "failed", code: "EXECUTION_TIMEOUT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fences stale handler completion after simulated reset", async () => {
    let markStarted!: () => void;
    let complete!: (result: { status: "succeeded"; summary: string }) => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const handler: ExecutionHandler = {
      execute: async () => {
        markStarted();
        return new Promise((resolve) => { complete = resolve; });
      }
    };
    const { runtime } = await setup({ handler });
    const oldState = runtime.state;
    const execution = await createExecution(runtime);
    const processing = oldState.executionWorker.processNext();
    await started;
    await runtime.reset();
    complete({ status: "succeeded", summary: "late result" });
    await expect(processing).resolves.toBe("ignored");
    expect(await runtime.state.executionRepository.findById(execution.id)).toBeNull();
    expect((await oldState.executionRepository.findById(execution.id))?.status).toBe("running");
  });

  it("rejects cancellation after a different terminal outcome and exposes no cross-workspace record", async () => {
    const { runtime } = await setup();
    const execution = await createExecution(runtime);
    await runtime.state.executionWorker.processNext();
    expect((await runtime.state.executionService.cancel(actor(), workspaceId, execution.id)).status).toBe("succeeded");
    await expect(runtime.state.executionService.get(actor(), "workspace-cloud", execution.id))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
    await expect(runtime.state.executionService.create(actor(), workspaceId, { agentProfileId: "missing-agent" }))
      .rejects.toBeInstanceOf(ExecutionProfileUnavailableError);
    await expect(runtime.state.executionService.cancel(actor(), workspaceId, "missing-execution"))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
  });
});
