import { describe, expect, it, vi } from "vitest";
import { ExecutionNotFoundError, ExecutionWorker } from "@agentcontext/application/execution";
import { ModelResultDto } from "@agentcontext/contracts/model-gateway";
import type { ExecutionCheckpointInput, ExecutionLease, ExecutionRecord } from "@agentcontext/domain/execution";
import type { ExecutionHandler } from "@agentcontext/ports/execution";
import type { ModelScheduler, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { createDemoRuntime, demoOrganisation } from "./index";
import { executionCodecs } from "./execution-runtime";

type RunnerInput = Parameters<ExecutionHandler["execute"]>[0];

const timeOrigin = Date.parse("2026-01-02T00:00:00.000Z");
const leaseMs = 100;
const workspaceId = "workspace-platform";
const agentProfileId = "agent-lambda-investigator";
const owner = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "recovery-test" };
const restricted = { ...owner, principalId: "user-jordan" };
const allowance = { maxTotalTokens: 3, maxCostUsdMicros: 3 };
const hasher: PasswordHasher = { hash: async (s) => s, verify: async (s, hash) => s === hash };
const tokens: SessionTokenProvider = {
  hash: hasher.hash, verify: hasher.verify,
  issue: async () => { throw new Error("Recovery tests do not create sessions"); }
};

function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

async function harness(execute: ExecutionHandler["execute"], duration = 1_000) {
  let now = timeOrigin;
  const tasks = new Map<() => void, number>();
  const clock = { now: () => new Date(now) };
  const scheduler: ModelScheduler = {
    schedule(delay, callback) {
      tasks.set(callback, now + delay);
      return () => { tasks.delete(callback); };
    }
  };
  const runtime = await createDemoRuntime({
    clock, hasher, tokens, executionHandler: { execute }, executionScheduler: scheduler, executionLeaseDurationMs: leaseMs,
    executionCeilings: { maxSteps: 10, maxToolInvocations: 3, maxDurationMs: duration, maxRetries: 1,
      maxTotalTokens: 10, maxCostUsdMicros: 10 }
  });
  const state = runtime.state;
  return {
    runtime, state, repo: state.executionRepository, queue: state.executionQueue, clock,
    start: (actor = owner) => runtime.state.executionService.create(actor, workspaceId, { agentProfileId }),
    grant: (expiresAt: string | null = null) => state.resourceGrants.add(owner, workspaceId, {
      resourceId: agentProfileId, resourceType: "agent", subjectType: "user", subjectId: restricted.principalId,
      effect: "allow", actions: ["agent:execute"], expiresAt
    }),
    worker: (workerId: string) => new ExecutionWorker({
      workerId, leaseDurationMs: leaseMs, repository: state.executionRepository, queue: state.executionQueue,
      handler: { execute }, authorisation: state.authorisation,
      authorisationCurrent: (proof, commitTime) =>
        state.identity.isAuthorisationProofCurrent(proof, commitTime === undefined ? clock : { now: () => new Date(commitTime) }),
      agents: state.agents, compositions: state.compositionRepository, clock, scheduler, audit: state.audit,
      cancellations: state.cancellations, simulationGeneration: () => runtime.state.simulationGeneration, codecs: executionCodecs
    }),
    advance: (milliseconds: number) => { now += milliseconds; },
    fire() {
      for (const [callback, at] of tasks) {
        if (at <= now) {
          tasks.delete(callback);
          callback();
        }
      }
    },
    timerCount: () => tasks.size
  };
}

function scopeOf(execution: ExecutionRecord) {
  return {
    executionId: execution.id, simulationGeneration: execution.simulationGeneration,
    organisationId: execution.organisationId, workspaceId: execution.workspaceId
  };
}

function messageFor(execution: ExecutionRecord) {
  return { executionId: execution.id, simulationGeneration: execution.simulationGeneration };
}

function checkpointOf(execution: ExecutionRecord, id = "step-a", parentId: string | null = null): ExecutionCheckpointInput {
  return {
    id, parentId, formatVersion: 1, graph: execution.compositionSnapshot.graph, namespace: "",
    state: { step: id, synthetic: true }, pendingWrites: [{ taskId: id, index: 0, channel: "state", value: id }]
  };
}

function report(execution: ExecutionRecord, modelCallId: string) {
  const pinned = execution.compositionSnapshot;
  const at = new Date(timeOrigin).toISOString();
  return ModelResultDto.parse({
    outcome: { kind: "failure", code: "cancelled" },
    metadata: {
      executionId: execution.id, workspaceId: execution.workspaceId, organisationId: execution.organisationId,
      modelCallId, agentProfileId: pinned.agentProfileId, agentProfileVersionId: pinned.agentProfileVersionId,
      agentProfileVersion: pinned.agentProfileVersion, providerId: pinned.modelConfiguration.providerId,
      modelId: pinned.modelConfiguration.modelId, startedAt: at, completedAt: at, latencyMs: 0
    },
    attempts: [{
      attempt: 1, startedAt: at, completedAt: at, latencyMs: 0, finishReason: "failure", errorCode: "cancelled",
      usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2, costUsdMicros: 1, provenance: "scripted" }
    }], usageComplete: true
  });
}

async function claim(env: Awaited<ReturnType<typeof harness>>, execution: ExecutionRecord, lease: ExecutionLease) {
  return env.repo.transition({
    ...scopeOf(execution), expectedRevision: execution.revision, status: "running",
    occurredAt: env.clock.now().toISOString(), terminalOutcome: null, fence: lease, authorise: () => true
  });
}

describe("M3.4 leases and checkpoint mutations", () => {
  it("fails acquisition at fencing-token exhaustion without partially changing the owner or execution", async () => {
    const env = await harness(async () => ({ status: "succeeded" }));
    const execution = await env.start();
    const scope = scopeOf(execution);
    // Seed the practically unreachable boundary in this adapter instance only.
    const leases = Reflect.get(env.repo, "leases") as Map<string, { lastToken: number; current: ExecutionLease | null; claimed: boolean }>;
    leases.set(execution.id, { lastToken: Number.MAX_SAFE_INTEGER - 1, current: null, claimed: false });
    const final = await env.repo.acquireLease(scope, "worker-a", leaseMs, () => true);
    if (final.status !== "acquired") throw new Error("Last safe fencing token was not issued");
    expect(final.lease.fencingToken).toBe(Number.MAX_SAFE_INTEGER);
    expect(await env.repo.releaseLease(final.lease)).toBe(true);
    const snapshot = leases.get(execution.id);
    expect(await env.repo.acquireLease(scope, "worker-b", leaseMs, () => true)).toEqual({ status: "fence_exhausted" });
    expect(leases.get(execution.id)).toBe(snapshot);
    expect(await env.repo.findById(execution.id)).toEqual(execution);
    expect(await env.repo.isLeaseCurrent(final.lease)).toBe(false);
  });

  it("assigns one lease, renews before the exclusive boundary and fences stale and released holders", async () => {
    const env = await harness(async () => ({ status: "succeeded" }));
    const execution = await env.start();
    const scope = scopeOf(execution);
    const [first, duplicate] = await Promise.all([
      env.repo.acquireLease(scope, "worker-a", leaseMs, () => true),
      env.repo.acquireLease(scope, "worker-b", leaseMs, () => true)
    ]);
    expect(duplicate.status).toBe("busy");
    if (first.status !== "acquired") throw new Error("First worker did not acquire");
    expect(first.lease.fencingToken).toBe(1);
    expect(await claim(env, execution, first.lease)).toMatchObject({ status: "updated" });
    env.advance(50);
    expect(await env.repo.renewLease(first.lease, leaseMs)).toMatchObject({
      fencingToken: 1, expiresAt: new Date(timeOrigin + 150).toISOString()
    });
    env.advance(99);
    expect(await env.repo.isLeaseCurrent(first.lease)).toBe(true);
    env.advance(1);
    expect(await env.repo.isLeaseCurrent(first.lease)).toBe(false);
    expect(await env.repo.renewLease(first.lease, leaseMs)).toBeNull();
    env.advance(-1);
    expect(await env.repo.isLeaseCurrent(first.lease)).toBe(false);
    env.advance(1);
    const replacement = await env.repo.acquireLease(scope, "worker-b", leaseMs, () => true);
    if (replacement.status !== "acquired") throw new Error("Replacement worker did not acquire");
    expect(replacement.lease.fencingToken).toBe(2);
    expect(await env.repo.renewLease(first.lease, leaseMs)).toBeNull();
    expect(await env.repo.releaseLease(first.lease)).toBe(false);
    expect(await env.repo.isLeaseCurrent(replacement.lease)).toBe(true);
    expect(await env.repo.releaseLease(replacement.lease)).toBe(true);
    expect(await env.repo.isLeaseCurrent(replacement.lease)).toBe(false);
    expect(await env.repo.persistCheckpoint(scope, checkpointOf(execution), replacement.lease, () => true)).toBe("stale_lease");
    expect(await env.repo.acquireLease(scope, "worker-c", leaseMs, () => true))
      .toMatchObject({ status: "acquired", lease: { fencingToken: 3 } });
  });

  it("retains a constrained, detached and ordered checkpoint chain per execution and namespace", async () => {
    const env = await harness(async (input) => {
      const first = checkpointOf(input.execution);
      expect(await input.persistCheckpoint(first)).toBe("persisted");
      expect(await input.persistCheckpoint({ ...first, state: { synthetic: true, step: "step-a" } })).toBe("unchanged");
      expect(await input.persistCheckpoint({ ...first, state: "conflicting content" })).toBe("conflict");
      expect(await input.persistCheckpoint({ ...checkpointOf(input.execution, "step-b"), parentId: "unrelated" })).toBe("conflict");
      expect(await input.persistCheckpoint({ ...first, id: "bad-graph", graph: { ...first.graph, version: first.graph.version + 1 } }))
        .toBe("incompatible");
      expect(await input.persistCheckpoint(checkpointOf(input.execution, "step-b", first.id))).toBe("persisted");
      expect(await input.persistCheckpoint({ ...first, namespace: "subgraph:task" })).toBe("persisted");
      return { status: "waiting-tool" };
    });
    const execution = await env.start();
    const other = await env.start();
    expect(await env.state.executionWorker.processNext()).toBe("processed");
    const scope = scopeOf(execution);
    const history = await env.state.executionService.listCheckpoints(owner, workspaceId, execution.id);
    expect(history.map(({ id, sequence, parentId }) => [id, sequence, parentId])).toEqual([
      ["step-a", 1, null], ["step-b", 2, "step-a"]
    ]);
    expect(await env.repo.latestCheckpoint(scope, "")).toMatchObject({ id: "step-b", sequence: 2 });
    expect(await env.repo.latestCheckpoint(scope, "subgraph:task")).toMatchObject({ id: "step-a", sequence: 1 });
    const detached = await env.repo.findCheckpoint(scope, "", "step-a");
    if (!detached) throw new Error("Checkpoint was not stored");
    Reflect.set(detached, "state", { changed: true });
    expect((await env.repo.findCheckpoint(scope, "", "step-a"))?.state).toEqual(checkpointOf(execution).state);
    expect(await env.repo.findCheckpoint(scopeOf(other), "", "step-a")).toBeNull();
    expect(await env.repo.listCheckpoints({ ...scope, organisationId: "other" }, "")).toEqual([]);
    await expect(env.state.executionService.listCheckpoints(owner, "workspace-cloud", execution.id))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
    await expect(env.state.executionService.listCheckpoints({ ...owner, principalId: "user-alex" }, workspaceId, execution.id))
      .rejects.toBeInstanceOf(ExecutionNotFoundError);
    expect((await env.repo.findById(execution.id))?.status).toBe("waiting-tool");
  });
});

describe("M3.4 worker recovery", () => {
  it("redelivers safely when acquisition fails before any lease is written", async () => {
    const handler = vi.fn(async () => ({ status: "succeeded" as const }));
    const env = await harness(handler);
    const execution = await env.start();
    const before = await env.repo.findById(execution.id);
    vi.spyOn(env.repo, "acquireLease").mockRejectedValueOnce(new Error("Pause before acquisition"));
    await expect(env.state.executionWorker.processNext()).rejects.toThrow("Pause before acquisition");
    expect(await env.repo.findById(execution.id)).toEqual(before);
    expect(env.queue.pendingCount()).toBe(1);
    expect(await env.worker("replacement").processNext()).toBe("processed");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("recovers queued work after interruption between acquisition and claim and a failed release", async () => {
    const handler = vi.fn(async () => ({ status: "succeeded" as const }));
    const env = await harness(handler);
    const execution = await env.start();
    vi.spyOn(env.repo, "transition").mockRejectedValueOnce(new Error("Pause before claim"));
    vi.spyOn(env.repo, "releaseLease").mockRejectedValueOnce(new Error("Pause during release"));
    await expect(env.state.executionWorker.processNext()).rejects.toThrow("Pause during release");
    expect(await env.repo.findById(execution.id)).toMatchObject({ status: "queued", workerAttempts: 0, revision: 1 });
    expect(await env.worker("busy").processNext()).toBe("ignored");
    expect(await env.state.executionService.recoverQueued()).toBe(0);
    env.advance(leaseMs);
    expect(await env.state.executionService.recoverQueued()).toBe(1);
    expect(await env.worker("replacement").processNext()).toBe("processed");
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ lease: expect.objectContaining({ fencingToken: 2 }) }));
  });

  it("acknowledges a redelivery after terminal persistence without running the handler again", async () => {
    const handler = vi.fn(async () => ({ status: "succeeded" as const }));
    const env = await harness(handler);
    const execution = await env.start();
    vi.spyOn(env.queue, "acknowledge").mockRejectedValueOnce(new Error("Pause before acknowledgement"));
    await expect(env.state.executionWorker.processNext()).rejects.toThrow("Pause before acknowledgement");
    const terminal = await env.repo.findById(execution.id);
    expect(terminal).toMatchObject({ status: "succeeded", workerAttempts: 1 });
    expect(await env.worker("replacement").processNext()).toBe("ignored");
    expect(await env.repo.findById(execution.id)).toEqual(terminal);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("rejects an old completion paused at the repository boundary until after replacement", async () => {
    const env = await harness(async (input) => {
      if (!input.checkpoint) expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
      return { status: "succeeded", summary: input.lease.workerId };
    });
    const execution = await env.start();
    const paused = barrier<void>();
    const resume = barrier<void>();
    const transition = env.repo.transition.bind(env.repo);
    vi.spyOn(env.repo, "transition").mockImplementation(async (command) => {
      if (command.status === "succeeded" && command.fence?.workerId === "original") {
        paused.resolve();
        await resume.promise;
      }
      return transition(command);
    });
    const original = env.worker("original").processNext();
    await paused.promise;
    env.advance(leaseMs);
    await env.state.executionService.recoverQueued();
    expect(await env.worker("replacement").processNext()).toBe("processed");
    resume.resolve();
    expect(await original).toBe("ignored");
    expect(await env.repo.findById(execution.id)).toMatchObject({
      terminalOutcome: { summary: "replacement" }, workerAttempts: 2
    });
  });

  it("resumes after the committed step and fences the original worker even before its timer fires", async () => {
    const first = barrier<RunnerInput>();
    const second = barrier<RunnerInput>();
    const finishOld = barrier<{ status: "succeeded"; summary: string }>();
    const finishNew = barrier<{ status: "succeeded"; summary: string }>();
    const steps: string[] = [];
    const env = await harness(async (input) => {
      if (!input.checkpoint) {
        steps.push("A");
        expect(await input.budget.reserve("prior", allowance)).toBe("reserved");
        expect(await input.budget.reconcile("prior", report(input.execution, "prior"))).toBe("reconciled");
        expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
        first.resolve(input);
        return finishOld.promise;
      }
      steps.push("B");
      second.resolve(input);
      return finishNew.promise;
    });
    const execution = await env.start();
    const scope = scopeOf(execution);
    const original = env.worker("a").processNext();
    const stale = await first.promise;
    await env.queue.simulateDuplicate(messageFor(execution));
    expect(await env.worker("busy").processNext()).toBe("ignored");
    expect(await env.state.executionService.recoverQueued()).toBe(0);
    env.advance(leaseMs);
    expect(await env.state.executionService.recoverQueued()).toBe(1);
    await env.queue.simulateDuplicate(messageFor(execution));
    const replacements = [env.worker("b").processNext(), env.worker("c").processNext()];
    const owner = await second.promise;
    expect(owner.lease.fencingToken).toBe(2);
    expect(owner.checkpoint).toMatchObject({ id: "step-a", workerId: "a", fencingToken: 1 });
    expect(owner.execution.startedAt).toBe(stale.execution.startedAt);
    expect(owner.execution.workerAttempts).toBe(2);
    expect(owner.execution.compositionSnapshot).toEqual(stale.execution.compositionSnapshot);
    expect(owner.execution.budget).toMatchObject({ revision: 2, tokens: { consumed: 2, available: 8 } });
    expect(stale.signal.aborted).toBe(false);
    expect(await stale.persistCheckpoint(checkpointOf(execution, "stale", "step-a"))).toBe("stale_lease");
    expect(await stale.budget.reserve("stale", allowance)).toBe("stale_lease");
    expect(await env.repo.transition({
      ...scope, fence: stale.lease, expectedRevision: owner.execution.revision, status: "waiting-tool",
      occurredAt: env.clock.now().toISOString(), terminalOutcome: null
    })).toEqual({ status: "stale_lease" });
    finishOld.resolve({ status: "succeeded", summary: "Stale outcome" });
    expect(await original).toBe("ignored");
    expect((await env.repo.findById(execution.id))?.status).toBe("running");
    expect(await owner.persistCheckpoint(checkpointOf(execution, "step-b", "step-a"))).toBe("persisted");
    expect(await owner.budget.reserve("prior", allowance)).toBe("unchanged");
    expect(await owner.budget.reserve("current", allowance)).toBe("reserved");
    expect(await owner.budget.reconcile("current", report(execution, "current"))).toBe("reconciled");
    finishNew.resolve({ status: "succeeded", summary: "Replacement outcome" });
    expect((await Promise.all(replacements)).sort()).toEqual(["ignored", "processed"]);
    expect(steps).toEqual(["A", "B"]);
    const stored = await env.repo.findById(execution.id);
    expect(stored).toMatchObject({
      status: "succeeded", terminalOutcome: { summary: "Replacement outcome" }, workerAttempts: 2,
      budget: { revision: 4, tokens: { consumed: 4 } }
    });
    expect(await env.repo.listCheckpoints(scope, "")).toHaveLength(2);
    expect(await env.state.executionService.recoverQueued()).toBe(0);
    expect(env.timerCount()).toBe(0);
  });

  it("interrupts a cooperative runner on renewal failure, retaining the execution for recovery", async () => {
    const started = barrier<RunnerInput>();
    const env = await harness(async (input) => {
      if (input.checkpoint) return { status: "succeeded" };
      expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
      started.resolve(input);
      return new Promise((resolve) => input.signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true }));
    });
    const execution = await env.start();
    const work = env.state.executionWorker.processNext();
    const active = await started.promise;
    vi.spyOn(env.repo, "renewLease").mockRejectedValueOnce(new Error("Injected renewal failure"));
    env.advance(50);
    env.fire();
    expect(await work).toBe("ignored");
    expect(active.signal.aborted).toBe(true);
    expect(env.timerCount()).toBe(0);
    expect(await env.repo.findById(execution.id)).toMatchObject({ status: "running", cancellationRequestedAt: null });
    expect(await env.worker("replacement").processNext()).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({ status: "succeeded", workerAttempts: 2 });
  });

  it.each(["after-claim", "before-checkpoint"] as const)("fails closed with an absent checkpoint %s", async (stage) => {
    const started = barrier<RunnerInput>();
    const never = barrier<never>();
    const handler = vi.fn(async (input: RunnerInput) => {
      started.resolve(input);
      return never.promise;
    });
    const env = await harness(handler);
    const execution = await env.start();
    const crossed = barrier<void>();
    if (stage === "after-claim") {
      const latest = env.repo.latestCheckpoint.bind(env.repo);
      vi.spyOn(env.repo, "latestCheckpoint").mockImplementationOnce(async (...args) => {
        crossed.resolve();
        await never.promise;
        return latest(...args);
      });
    }
    const processing = env.state.executionWorker.processNext();
    if (stage === "after-claim") await crossed.promise;
    else await started.promise;
    env.advance(leaseMs);
    expect(await env.state.executionService.recoverQueued()).toBe(1);
    expect(await env.worker("replacement").processNext()).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({
      status: "failed", terminalOutcome: { code: "CHECKPOINT_REQUIRED" }, workerAttempts: 2
    });
    expect(handler).toHaveBeenCalledTimes(stage === "after-claim" ? 0 : 1);
    env.fire();
    expect(await processing).toBe("ignored");
    expect(env.timerCount()).toBe(0);
  });

  it.each(["revoked", "expired"] as const)("reauthorises an interrupted execution when permission is %s", async (mode) => {
    const started = barrier<RunnerInput>();
    const handler = vi.fn(async (input: RunnerInput) => {
      expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
      started.resolve(input);
      return new Promise<never>(() => {});
    });
    const env = await harness(handler);
    const grant = await env.grant(mode === "expired" ? new Date(timeOrigin + leaseMs).toISOString() : null);
    const execution = await env.start(restricted);
    const processing = env.state.executionWorker.processNext();
    await started.promise;
    if (mode === "revoked") await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
    env.advance(leaseMs);
    await env.state.executionService.recoverQueued();
    expect(await env.worker("replacement").processNext()).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({ terminalOutcome: { code: "AUTHORIZATION_REVOKED" } });
    expect(handler).toHaveBeenCalledTimes(1);
    env.fire();
    expect(await processing).toBe("ignored");
  });

  it("denies both checkpoint persistence and successful completion after revocation, while accepting late settlement", async () => {
    const reserved = barrier<RunnerInput>();
    const env = await harness(async (input) => {
      expect(await input.budget.reserve("incurred", allowance)).toBe("reserved");
      reserved.resolve(input);
      expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("stale_authorisation");
      expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("authorisation_denied");
      return { status: "succeeded", summary: "Protected output" };
    });
    const grant = await env.grant();
    const execution = await env.start(restricted);
    const persist = env.repo.persistCheckpoint.bind(env.repo);
    vi.spyOn(env.repo, "persistCheckpoint").mockImplementationOnce(async (...args) => {
      await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
      return persist(...args);
    });
    expect(await env.state.executionWorker.processNext()).toBe("processed");
    const before = await env.repo.findById(execution.id);
    expect(before).toMatchObject({
      status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" },
      budget: { revision: 1, tokens: { reserved: 3, unknownUsage: true } }
    });
    expect(before?.terminalOutcome).not.toHaveProperty("summary");
    expect(await env.repo.listCheckpoints(scopeOf(execution), "")).toEqual([]);
    const input = await reserved.promise;
    expect(await input.budget.reconcile("incurred", report(execution, "incurred"))).toBe("reconciled");
    expect(await input.budget.reconcile("incurred", report(execution, "incurred"))).toBe("unchanged");
    expect(await env.repo.findById(execution.id)).toEqual({
      ...before, budget: {
        ...before?.budget, revision: 2,
        tokens: { ...before?.budget.tokens, reserved: 0, consumed: 2, unknownUsage: false, available: 8 },
        costUsdMicros: { ...before?.budget.costUsdMicros, reserved: 0, consumed: 1, unknownUsage: false, available: 9 }
      }
    });
  });

  it.each(["waiting-human", "waiting-tool"] as const)("rejects %s when permission is revoked before the handler returns", async (status) => {
    const started = barrier<void>();
    const finish = barrier<void>();
    const env = await harness(async () => {
      started.resolve();
      await finish.promise;
      return { status };
    });
    const grant = await env.grant();
    const execution = await env.start(restricted);
    const work = env.state.executionWorker.processNext();
    await started.promise;
    await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
    finish.resolve();
    expect(await work).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({
      status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" }
    });
  });

  it.each(["current", "expired"] as const)("records successful completion only while permission is %s", async (permission) => {
    const expiresIn = leaseMs / 2;
    const env = await harness(async () => {
      if (permission === "expired") env.advance(expiresIn);
      return { status: "succeeded", summary: "Protected output" };
    });
    await env.grant(new Date(timeOrigin + expiresIn).toISOString());
    const execution = await env.start(restricted);
    expect(await env.state.executionWorker.processNext()).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject(permission === "current"
      ? { status: "succeeded", terminalOutcome: { summary: "Protected output" } }
      : { status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" } });
  });

  it.each(["revocation", "expiry", "cancellation"] as const)("rejects a completion proof invalidated by %s at the repository boundary", async (mode) => {
    const env = await harness(async () => ({ status: "succeeded", summary: "Protected output" }));
    const expiresIn = leaseMs / 2;
    const grant = await env.grant(mode === "expiry" ? new Date(timeOrigin + expiresIn).toISOString() : null);
    const execution = await env.start(restricted);
    const transition = env.repo.transition.bind(env.repo);
    const rejected = vi.fn();
    vi.spyOn(env.repo, "transition").mockImplementation(async (command) => {
      if (command.status !== "succeeded") return transition(command);
      const before = await env.repo.findById(execution.id);
      const authorise = command.authorise;
      if (!authorise || !authorise()) throw new Error("Expected a current completion proof");
      if (mode !== "expiry") await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
      const result = await transition(mode === "expiry" ? {
        ...command, authorise: (commitTime) => {
          const current = authorise(commitTime);
          if (commitTime === undefined) env.advance(expiresIn);
          return current;
        }
      } : command);
      expect(result).toEqual({ status: "stale_authorisation" });
      expect(await env.repo.findById(execution.id)).toEqual(before);
      rejected();
      if (mode === "cancellation") {
        expect(await env.state.executionService.cancel(owner, workspaceId, execution.id)).toMatchObject({
          status: "running", cancellationRequestedAt: expect.any(String)
        });
      }
      return result;
    });
    expect(await env.state.executionWorker.processNext()).toBe("processed");
    expect(rejected).toHaveBeenCalledOnce();
    expect(await env.repo.findById(execution.id)).toMatchObject(mode === "cancellation"
      ? { status: "cancelled", terminalOutcome: { status: "cancelled" } }
      : { status: "failed", terminalOutcome: { code: "AUTHORIZATION_REVOKED" } });
    expect((await env.repo.findById(execution.id))?.terminalOutcome).not.toHaveProperty("summary");
  });

  it("retains unresolved reservation exposure across replacement and accepts idempotent late settlement", async () => {
    const started = barrier<RunnerInput>();
    const env = await harness(async (input) => {
      expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
      expect(await input.budget.reserve("incurred", allowance)).toBe("reserved");
      started.resolve(input);
      return new Promise<never>(() => {});
    });
    const execution = await env.start();
    const processing = env.state.executionWorker.processNext();
    const original = await started.promise;
    env.advance(leaseMs);
    await env.state.executionService.recoverQueued();
    expect(await env.worker("replacement").processNext()).toBe("processed");
    const terminal = await env.repo.findById(execution.id);
    expect(terminal).toMatchObject({
      terminalOutcome: { code: "RECOVERY_UNSETTLED_USAGE" }, workerAttempts: 2,
      budget: { revision: 1, tokens: { reserved: 3, available: 7, unknownUsage: true } }
    });
    expect(await original.budget.reconcile("incurred", report(execution, "incurred"))).toBe("reconciled");
    expect(await original.budget.reconcile("incurred", report(execution, "incurred"))).toBe("unchanged");
    expect(await env.repo.findById(execution.id)).toMatchObject({
      revision: terminal?.revision, completedAt: terminal?.completedAt, terminalOutcome: terminal?.terminalOutcome,
      budget: { revision: 2, tokens: { reserved: 0, consumed: 2, available: 8 } }
    });
    env.fire();
    expect(await processing).toBe("ignored");
  });

  it("honours cancellation of an expired owner and prevents resumed processing", async () => {
    const started = barrier<RunnerInput>();
    const finish = barrier<{ status: "succeeded" }>();
    const env = await harness(async (input) => {
      started.resolve(input);
      return finish.promise;
    });
    const execution = await env.start();
    const first = env.state.executionWorker.processNext();
    await started.promise;
    env.advance(leaseMs);
    expect(await env.state.executionService.cancel(owner, workspaceId, execution.id)).toMatchObject({ status: "cancelled" });
    finish.resolve({ status: "succeeded" });
    expect(await first).toBe("ignored");
    expect(await env.state.executionService.recoverQueued()).toBe(0);
    await env.queue.simulateDuplicate(messageFor(execution));
    expect(await env.worker("replacement").processNext()).toBe("ignored");
    expect((await env.repo.findById(execution.id))?.status).toBe("cancelled");
  });

  it("applies the original duration limit to a resumed worker", async () => {
    const first = barrier<RunnerInput>();
    const second = barrier<RunnerInput>();
    const env = await harness(async (input) => {
      if (input.checkpoint) second.resolve(input);
      else {
        expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
        first.resolve(input);
      }
      return new Promise<never>(() => {});
    }, 150);
    const execution = await env.start();
    const original = env.state.executionWorker.processNext();
    await first.promise;
    env.advance(leaseMs);
    await env.state.executionService.recoverQueued();
    const replacement = env.worker("replacement").processNext();
    await second.promise;
    env.advance(49);
    env.fire();
    expect((await env.repo.findById(execution.id))?.status).toBe("running");
    env.advance(1);
    env.fire();
    expect(await original).toBe("ignored");
    expect(await replacement).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({
      startedAt: new Date(timeOrigin).toISOString(), completedAt: new Date(timeOrigin + 150).toISOString(),
      terminalOutcome: { code: "EXECUTION_TIMEOUT" }
    });
    expect(env.timerCount()).toBe(0);
  });

  it("invalidates checkpoint, budget, lease and queue authority on reset with a reused execution id", async () => {
    const started = barrier<RunnerInput>();
    const env = await harness(async (input) => {
      if (input.execution.simulationGeneration > 1) return { status: "succeeded" };
      expect(await input.persistCheckpoint(checkpointOf(input.execution))).toBe("persisted");
      expect(await input.budget.reserve("incurred", allowance)).toBe("reserved");
      started.resolve(input);
      return new Promise<never>(() => {});
    });
    const initial = await env.start();
    const work = env.state.executionWorker.processNext();
    const stale = await started.promise;
    await env.runtime.reset();
    expect(await work).toBe("ignored");
    expect(stale.signal.aborted).toBe(true);
    const restarted = await env.start();
    expect(restarted.id).toBe(initial.id);
    expect(restarted.simulationGeneration).toBe(initial.simulationGeneration + 1);
    expect(await env.repo.isLeaseCurrent(stale.lease)).toBe(false);
    expect(await env.repo.releaseLease(stale.lease)).toBe(false);
    expect(await stale.persistCheckpoint(checkpointOf(initial, "old", "step-a"))).toBe("unavailable");
    expect(await stale.budget.reserve("old", allowance)).toBe("unavailable");
    expect(await stale.budget.reconcile("incurred", report(initial, "incurred"))).toBe("unavailable");
    expect(await env.runtime.state.executionRepository.latestCheckpoint(scopeOf(restarted), "")).toBeNull();
    await env.runtime.state.executionQueue.simulateDuplicate(messageFor(initial));
    expect(await env.runtime.state.executionWorker.processNext()).toBe("processed");
    expect(await env.runtime.state.executionWorker.processNext()).toBe("ignored");
    expect(await env.runtime.state.executionRepository.findById(restarted.id)).toMatchObject({
      status: "succeeded", workerAttempts: 1, budget: { revision: 0 }
    });
  });
});
