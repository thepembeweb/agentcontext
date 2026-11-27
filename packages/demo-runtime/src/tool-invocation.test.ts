import { describe, expect, it, vi } from "vitest";
import { ExecutionWorker } from "@agentcontext/application/execution";
import { SyntheticToolOperation, InMemoryExecutionRepository } from "@agentcontext/adapters-mock/execution";
import { ToolInvocationRecordDto } from "@agentcontext/contracts/execution";
import type {
  CheckpointScope, ExecutionRecord, ToolAttemptReceipt, ToolEffect, ToolInvocationInput, ToolInvocationIntent, ToolInvocationRecord
} from "@agentcontext/domain/execution";
import type { PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import type { ExecutionHandler, ToolDispatchResult, ToolIntentResult } from "@agentcontext/ports/execution";
import { createDemoRuntime, demoOrganisation } from "./index";
import { executionCodecs } from "./execution-runtime";

type Runner = Parameters<ExecutionHandler["execute"]>[0];
const workspaceId = "workspace-platform";
const profile = "agent-lambda-investigator";
const at = Date.parse("2026-01-02T00:00:00.000Z");
const ttl = 500;
const owner = { organisationId: demoOrganisation.id, principalId: "user-daniel", requestId: "ledger-test" };
const reader = { ...owner, principalId: "user-jordan" };
const hasher: PasswordHasher = { hash: async (value) => value, verify: async (value, hash) => value === hash };
const tokens: SessionTokenProvider = { ...hasher, issue: async () => { throw new Error("No sessions in ledger tests"); } };
const scheduler = { schedule: () => () => {} };

function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(execute: ExecutionHandler["execute"], maxToolInvocations = 3, maxDurationMs = 2_000) {
  let time = at;
  const clock = { now: () => new Date(time) };
  const runtime = await createDemoRuntime({
    clock, hasher, tokens, executionHandler: { execute }, executionScheduler: scheduler, executionLeaseDurationMs: ttl,
    executionCeilings: { maxSteps: 10, maxRetries: 1, maxDurationMs, maxToolInvocations }
  });
  const state = runtime.state;
  return {
    runtime, state, repo: state.executionRepository, ledger: state.executionRepository.toolInvocations, clock,
    start: (actor = owner) => runtime.state.executionService.create(actor, workspaceId, { agentProfileId: profile }),
    step: (ms: number) => { time += ms; },
    worker: (workerId: string) => new ExecutionWorker({
      workerId, leaseDurationMs: ttl, clock, scheduler, repository: state.executionRepository, queue: state.executionQueue,
      handler: { execute }, authorisation: state.authorisation, agents: state.agents, compositions: state.compositionRepository,
      authorisationCurrent: (proof, now) => state.identity.isAuthorisationProofCurrent(proof, now === undefined ? clock : { now: () => new Date(now) }),
      audit: state.audit, cancellations: state.cancellations, simulationGeneration: () => runtime.state.simulationGeneration, codecs: executionCodecs
    }),
    grant: (expiresAt: string | null = null) => state.resourceGrants.add(owner, workspaceId, {
      subjectId: reader.principalId, subjectType: "user", resourceType: "agent", resourceId: profile, effect: "allow",
      actions: ["agent:execute"], expiresAt
    })
  };
}

function checkpoint(runner: Runner, id = "root", parentId: string | null = null, namespace = "") {
  return { id, parentId, namespace, graph: runner.execution.compositionSnapshot.graph,
    formatVersion: 1 as const, state: { step: id }, pendingWrites: [] };
}

const input: ToolInvocationInput = {
  occurrence: { namespace: "", nodeId: "collect", occurrence: "round-1", ordinal: 0 }, checkpointId: "root",
  tool: { id: "lambda-metrics", version: 1 }, arguments: { period: 60, dimensions: { a: 1, z: false }, status: [null, "ok"] },
  proposal: { modelCallId: "model-a", proposalId: "proposal-a" }
};
const completed = { effect: "completed", resultRef: "synthetic:result-1" } as const;

function scope(execution: ExecutionRecord): CheckpointScope {
  return { executionId: execution.id, organisationId: execution.organisationId, workspaceId: execution.workspaceId,
    simulationGeneration: execution.simulationGeneration };
}
function intent(result: ToolIntentResult) {
  if (!("record" in result)) throw new Error(`Intent rejected: ${result.status}`);
  return result.record;
}
function admission(result: ToolDispatchResult) {
  if (result.status !== "admitted") throw new Error(`Dispatch rejected: ${result.status}`);
  return result;
}

describe("M3.5 identity and checkpoint ordering", () => {
  it("uses stable canonical identity, excludes payloads from metadata, and reuses a completed result without dispatch", async () => {
    const operation = new SyntheticToolOperation();
    const env = await fixture(async (runner) => {
      const ledger = runner.toolLedger;
      expect(await ledger.ensureIntent(input)).toEqual({ status: "conflict" });
      expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
      const reordered = { ...input, arguments: { dimensions: { z: false, a: 1 }, status: [null, "ok"], period: 60 } };
      const created = await Promise.all([ledger.ensureIntent(input), ledger.ensureIntent(reordered)]);
      expect(created.map(({ status }) => status).sort()).toEqual(["created", "unchanged"]);
      const record = intent(created[0]!);
      expect(intent(created[1]!)).toEqual(record);
      expect(ToolInvocationRecordDto.parse(record)).toEqual(record);
      expect(record.argumentHashAlgorithm).toBe("sha256-json-v1");
      expect(record.argumentsHash).toMatch(/^[a-f0-9]{64}$/u);
      expect(record).not.toHaveProperty("arguments");
      expect(await ledger.ensureIntent({ ...input, arguments: { ...input.arguments, status: ["ok", null] } }))
        .toEqual({ status: "conflict" });
      expect(await ledger.ensureIntent({ ...input, tool: { id: "lambda-config", version: 1 } })).toEqual({ status: "conflict" });
      expect(await ledger.ensureIntent({ ...input, tool: { id: input.tool.id, version: 2 } })).toEqual({ status: "unpinned_tool" });
      expect(await ledger.ensureIntent({ ...input, resource: { id: "outside-pinned-scope" } })).toEqual({ status: "invalid" });
      expect(await runner.persistCheckpoint(checkpoint(runner, "next", "root"))).toBe("invocation_unresolved");
      const attempts = await Promise.all([ledger.admitAttempt(record.invocationId, record.revision),
        ledger.admitAttempt(record.invocationId, record.revision)]);
      expect(attempts.map(({ status }) => status).sort()).toEqual(["admitted", "stale_revision"]);
      const dispatched = admission(attempts.find(({ status }) => status === "admitted")!);
      const outcome = operation.invoke(dispatched.receipt, completed);
      expect(await ledger.recordOutcome(dispatched.receipt, dispatched.revision, outcome)).toBe("recorded");
      expect(await ledger.recordOutcome(dispatched.receipt, dispatched.revision, outcome)).toBe("unchanged");
      expect(await ledger.recordOutcome(dispatched.receipt, dispatched.revision, { ...completed, resultRef: "synthetic:other" }))
        .toBe("conflict");
      expect(await ledger.recover({ ...input, arguments: { changed: true } }, dispatched.revision + 1)).toEqual({ status: "conflict" });
      expect(await ledger.recover(reordered, dispatched.revision + 1)).toMatchObject({ status: "replay", resultRef: completed.resultRef });
      const link = { invocationId: record.invocationId, attemptId: dispatched.receipt.attemptId };
      const next = checkpoint(runner, "next", "root");
      const before = await env.ledger.listInvocations(scope(runner.execution));
      expect(await runner.persistCheckpoint(next)).toBe("invocation_links_required");
      expect(await runner.persistCheckpoint({ ...next, invocationResults: [] })).toBe("invocation_links_required");
      expect(await runner.persistCheckpoint({ ...next, invocationResults: [{ ...link, attemptId: record.invocationId + ":a2" }] }))
        .toBe("invalid");
      expect(await env.repo.latestCheckpoint(scope(runner.execution), "")).toMatchObject({ id: "root", sequence: 1 });
      expect(await env.ledger.listInvocations(scope(runner.execution))).toEqual(before);
      const linked = { ...next, invocationResults: [link] };
      expect(await runner.persistCheckpoint(linked)).toBe("persisted");
      expect(await runner.persistCheckpoint({ ...checkpoint(runner, "later", "next"), invocationResults: [link] })).toBe("invalid");
      expect(await runner.persistCheckpoint(checkpoint(runner, "later", "next"))).toBe("persisted");
      expect(await runner.persistCheckpoint(linked)).toBe("unchanged");
      expect(await ledger.admitAttempt(record.invocationId, dispatched.revision + 1)).toEqual({ status: "invalid_transition" });
      return { status: "succeeded" };
    }, 1);
    const execution = await env.start();
    expect(await env.worker("worker-a").processNext()).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({ status: "succeeded", revision: 3, budget: { revision: 0 } });
    expect(operation.invocations()).toHaveLength(1);
    expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({ logicalInvocations: 1, dispatchAttempts: 1, retries: 0 });
    const [record] = await env.ledger.listInvocations(scope(execution));
    expect(record).toMatchObject({ status: "succeeded", revision: 3, attempts: [{ evidence: { effect: "completed" } }] });
    expect(record?.attempts[0]?.evidence).not.toHaveProperty("resultRef");
    expect(await env.ledger.listInvocations({ ...scope(execution), workspaceId: "workspace-cloud" })).toEqual([]);
    const other = await env.start();
    expect(await env.ledger.findInvocation(scope(other), record!.invocationId)).toBeNull();
  });

  it("requires every success on the parent edge, rejects cross-namespace links, and permits known-failure continuation", async () => {
    const env = await fixture(async (runner) => {
      expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
      expect(await runner.persistCheckpoint(checkpoint(runner, "root", null, "nested"))).toBe("persisted");
      const ledger = runner.toolLedger;
      const links = [];
      for (const ordinal of [0, 1, 2]) {
        const stored = intent(await ledger.ensureIntent({ ...input, occurrence: { ...input.occurrence, ordinal } }));
        const attempt = admission(await ledger.admitAttempt(stored.invocationId, stored.revision));
        if (ordinal === 2) {
          expect(await ledger.recordOutcome(attempt.receipt, attempt.revision, {
            effect: "completed-failure", code: "rejected", externalRef: "synthetic:known-failure"
          })).toBe("recorded");
        } else {
          expect(await ledger.recordOutcome(attempt.receipt, attempt.revision, completed)).toBe("recorded");
          links.push({ invocationId: stored.invocationId, attemptId: attempt.receipt.attemptId });
        }
      }
      const before = await env.ledger.listInvocations(scope(runner.execution));
      const append = checkpoint(runner, "next", "root");
      expect(await runner.persistCheckpoint({ ...append, invocationResults: links.slice(0, 1) })).toBe("invocation_links_required");
      expect(await runner.persistCheckpoint({
        ...checkpoint(runner, "next", "root", "nested"), invocationResults: links
      })).toBe("invalid");
      expect(await env.repo.listCheckpoints(scope(runner.execution), "")).toHaveLength(1);
      expect(await env.repo.listCheckpoints(scope(runner.execution), "nested")).toHaveLength(1);
      expect(await env.ledger.listInvocations(scope(runner.execution))).toEqual(before);
      expect(await runner.persistCheckpoint({ ...append, invocationResults: links })).toBe("persisted");

      const failedInput = {
        ...input, checkpointId: "next", occurrence: { ...input.occurrence, ordinal: 3 }
      };
      const failureOnly = intent(await ledger.ensureIntent(failedInput));
      const attempt = admission(await ledger.admitAttempt(failureOnly.invocationId, failureOnly.revision));
      expect(await ledger.recordOutcome(attempt.receipt, attempt.revision, { effect: "not-executed", code: "transient" }))
        .toBe("recorded");
      expect(await ledger.recover(failedInput, attempt.revision + 1)).toMatchObject({ status: "decision", decision: "retryable" });
      expect(await runner.persistCheckpoint(checkpoint(runner, "after-failure", "next"))).toBe("persisted");
      expect(await ledger.recover(failedInput, attempt.revision + 1)).toMatchObject({ status: "decision", decision: "known_failure" });
      expect(await ledger.admitAttempt(failureOnly.invocationId, attempt.revision + 1)).toEqual({ status: "known_failure" });
      return { status: "succeeded" };
    }, 4);
    const execution = await env.start();
    expect(await env.worker("a").processNext()).toBe("processed");
    expect(await env.repo.findById(execution.id)).toMatchObject({ status: "succeeded" });
  });

  it("rejects a result reference from another execution and permits an edge without any invocation", async () => {
    let foreignLink: { invocationId: string; attemptId: string } | undefined;
    const env = await fixture(async (runner) => {
      expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
      const next = checkpoint(runner, "next", "root");
      if (foreignLink) {
        expect(await runner.persistCheckpoint({ ...next, invocationResults: [foreignLink] })).toBe("invalid");
        expect(await runner.persistCheckpoint(next)).toBe("persisted");
      } else {
        const ledger = runner.toolLedger;
        const stored = intent(await ledger.ensureIntent(input));
        const attempt = admission(await ledger.admitAttempt(stored.invocationId, stored.revision));
        expect(await ledger.recordOutcome(attempt.receipt, attempt.revision, completed)).toBe("recorded");
        foreignLink = { invocationId: stored.invocationId, attemptId: attempt.receipt.attemptId };
        expect(await runner.persistCheckpoint({ ...next, invocationResults: [foreignLink] })).toBe("persisted");
      }
      return { status: "succeeded" };
    });
    for (const worker of ["first", "second"]) {
      const execution = await env.start();
      expect(await env.worker(worker).processNext()).toBe("processed");
      expect(await env.repo.findById(execution.id)).toMatchObject({ status: "succeeded" });
    }
  });

  it("distinguishes namespace, occurrence and ordinal while enforcing concurrent logical budget admission", async () => {
    const env = await fixture(async (runner) => {
      const ledger = runner.toolLedger;
      expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
      expect(await runner.persistCheckpoint(checkpoint(runner, "root", null, "subgraph"))).toBe("persisted");
      const drafts = [input, { ...input, occurrence: { ...input.occurrence, ordinal: 1 } },
        { ...input, occurrence: { ...input.occurrence, occurrence: "round-2" } },
        { ...input, occurrence: { ...input.occurrence, namespace: "subgraph" } }];
      const records = await Promise.all(drafts.map((draft) => ledger.ensureIntent(draft)));
      expect(records.map(({ status }) => status)).toEqual(["created", "created", "created", "created"]);
      const stored = records.map(intent);
      expect(new Set(stored.map(({ invocationId }) => invocationId)).size).toBe(4);
      expect(new Set(stored.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(4);
      expect(new Set(stored.map(({ argumentsHash }) => argumentsHash)).size).toBe(1);
      const alternatives = [2, 3].map((ordinal) => ({ ...input, occurrence: { ...input.occurrence, ordinal } }));
      expect((await Promise.all(alternatives.map((draft) => ledger.ensureIntent(draft)))).map(({ status }) => status).sort())
        .toEqual(["budget_exhausted", "created"]);
      return { status: "succeeded" };
    }, 5);
    const execution = await env.start();
    await env.worker("a").processNext();
    expect(await env.repo.findById(execution.id)).toMatchObject({
      status: "failed", terminalOutcome: { code: "UNRESOLVED_TOOL_INVOCATION" }
    });
    expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({ logicalInvocations: 5, dispatchAttempts: 0 });
  });

  it("rejects non-JSON and unsafe arguments before writing intent", async () => {
    const env = await fixture(async (runner) => {
      await runner.persistCheckpoint(checkpoint(runner));
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      const accessor = { get value() { throw new Error("Accessor must not run"); } };
      for (const value of [cycle, accessor, { v: Infinity }, { v: () => 0 }, { v: new Date() },
        JSON.parse('{"__proto__":{"polluted":true}}'), { constructor: "unsafe" }, { accessToken: "synthetic" }]) {
        expect(await runner.toolLedger.ensureIntent({ ...input, arguments: value })).toEqual({ status: "invalid" });
      }
      return { status: "succeeded" };
    });
    const execution = await env.start();
    await env.worker("a").processNext();
    expect(await env.repo.findById(execution.id)).toMatchObject({ status: "succeeded" });
    expect(await env.ledger.listInvocations(scope(execution))).toEqual([]);
  });

  it("retains prior evidence and bounds known-failure and unknown read-only retries", async () => {
    const operation = new SyntheticToolOperation();
    const env = await fixture(async (runner) => {
      await runner.persistCheckpoint(checkpoint(runner));
      const ledger = runner.toolLedger;
      const created = intent(await ledger.ensureIntent(input));
      const first = admission(await ledger.admitAttempt(created.invocationId, created.revision));
      const noEffect = operation.invoke(first.receipt, { effect: "not-executed", code: "transient" });
      expect(await ledger.recordOutcome(first.receipt, first.revision, noEffect)).toBe("recorded");
      expect(await ledger.recover(input, first.revision + 1)).toMatchObject({ status: "decision", decision: "retryable" });
      const second = admission(await ledger.admitAttempt(created.invocationId, first.revision + 1));
      expect(second.idempotencyKey).toBe(first.idempotencyKey);
      expect(second.receipt).toMatchObject({ invocationId: first.receipt.invocationId, ordinal: 2 });
      expect(second.receipt.attemptId).not.toBe(first.receipt.attemptId);
      expect(await ledger.recordOutcome(second.receipt, second.revision, { effect: "unknown", code: "timeout" })).toBe("recorded");
      expect(await ledger.recover(input, second.revision + 1)).toMatchObject({ status: "decision", decision: "retry_exhausted" });
      expect(await ledger.admitAttempt(created.invocationId, second.revision + 1)).toEqual({ status: "retry_exhausted" });
      expect(await runner.persistCheckpoint(checkpoint(runner, "next", "root"))).toBe("invocation_unresolved");
      return { status: "failed" };
    });
    const execution = await env.start();
    await env.worker("a").processNext();
    expect(await env.repo.findById(execution.id)).toMatchObject({ terminalOutcome: { code: "EXECUTION_FAILED" } });
    expect(await env.ledger.listInvocations(scope(execution))).toMatchObject([{
      status: "outcome-unknown", attempts: [{ evidence: { effect: "not-executed" } }, { evidence: { effect: "unknown" } }]
    }]);
    expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({ logicalInvocations: 1, dispatchAttempts: 2, retries: 1 });
    expect(operation.appliedEffects()).toBe(0);
  });

  it("charges one execution-wide retry when two known failures compete for the last retry", async () => {
    const env = await fixture(async (runner) => {
      await runner.persistCheckpoint(checkpoint(runner));
      const ledger = runner.toolLedger;
      const records = [input, { ...input, occurrence: { ...input.occurrence, ordinal: 1 } }];
      const candidates = [];
      for (const draft of records) {
        const record = intent(await ledger.ensureIntent(draft));
        const attempt = admission(await ledger.admitAttempt(record.invocationId, record.revision));
        expect(await ledger.recordOutcome(attempt.receipt, attempt.revision, {
          effect: "completed-failure", code: "transient", externalRef: "synthetic:failure"
        })).toBe("recorded");
        candidates.push({ id: record.invocationId, revision: attempt.revision + 1 });
      }
      const retries = await Promise.all(candidates.map(({ id, revision }) => ledger.admitAttempt(id, revision)));
      expect(retries.map(({ status }) => status).sort()).toEqual(["admitted", "retry_exhausted"]);
      return { status: "failed" };
    });
    const execution = await env.start();
    await env.worker("a").processNext();
    expect(await env.repo.findById(execution.id)).toMatchObject({ terminalOutcome: { code: "EXECUTION_FAILED" } });
    expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({ logicalInvocations: 2, dispatchAttempts: 3, retries: 1 });
  });
});


describe("M3.5 worker interruption and evidence", () => {
  it.each(["before-intent", "pending", "admitted", "during-operation", "lost-outcome", "recorded", "checkpointed"] as const)(
    "recovers a replacement at the %s boundary", async (stage) => {
      const operation = new SyntheticToolOperation();
      const first = barrier<{ runner: Runner; receipt?: ToolAttemptReceipt; revision?: number }>();
      const finish = barrier<void>();
      const next = barrier<void>();
      const env = await fixture(async (runner) => {
        const ledger = runner.toolLedger;
        if (runner.execution.workerAttempts === 1) {
          expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
          let dispatch: ReturnType<typeof admission> | undefined;
          if (stage !== "before-intent") {
            const record = intent(await ledger.ensureIntent(input));
            if (stage !== "pending") {
              dispatch = admission(await ledger.admitAttempt(record.invocationId, record.revision));
              if (stage === "during-operation") operation.invoke(dispatch.receipt, { effect: "unknown", code: "unobserved" });
              if (stage === "lost-outcome" || stage === "recorded" || stage === "checkpointed") operation.invoke(dispatch.receipt, completed);
              if (stage === "recorded" || stage === "checkpointed") {
                expect(await ledger.recordOutcome(dispatch.receipt, dispatch.revision, completed)).toBe("recorded");
              }
              if (stage === "checkpointed") {
                expect(await runner.persistCheckpoint({ ...checkpoint(runner, "after", "root"),
                  invocationResults: [{ invocationId: record.invocationId, attemptId: dispatch.receipt.attemptId }]
                })).toBe("persisted");
              }
            }
          }
          first.resolve(dispatch ? { runner, receipt: dispatch.receipt, revision: dispatch.revision } : { runner });
          await finish.promise;
          return { status: "succeeded", summary: "Obsolete result" };
        }
        if (stage === "checkpointed") {
          expect(runner.checkpoint?.id).toBe("after");
          next.resolve();
          return { status: "succeeded", summary: "Skipped checkpointed work" };
        }
        expect(runner.checkpoint?.id).toBe("root");
        const created = await ledger.ensureIntent(input);
        expect(created.status).toBe(stage === "before-intent" ? "created" : "unchanged");
        const stored = intent(created);
        const recovered = await ledger.recover(input, stored.revision);
        if (stage === "recorded") {
          expect(recovered).toMatchObject({ status: "replay", resultRef: completed.resultRef });
          next.resolve();
          return { status: "succeeded", summary: "Reused recorded result" };
        }
        const hadDispatch = stage === "admitted" || stage === "during-operation" || stage === "lost-outcome";
        expect(recovered).toMatchObject({
          status: "decision", decision: hadDispatch ? "retryable" : "pending",
          record: { invocationId: stored.invocationId, status: hadDispatch ? "outcome-unknown" : "pending" }
        });
        if (!("record" in recovered)) throw new Error("Expected a recovery record");
        const dispatch = admission(await ledger.admitAttempt(recovered.record.invocationId, recovered.record.revision));
        expect(dispatch.idempotencyKey).toBe(stored.idempotencyKey);
        expect(dispatch.receipt.ordinal).toBe(hadDispatch ? 2 : 1);
        expect(await ledger.recordOutcome(dispatch.receipt, dispatch.revision, operation.invoke(dispatch.receipt, {
          ...completed, resultRef: "synthetic:replacement"
        }))).toBe("recorded");
        next.resolve();
        return { status: "succeeded", summary: "Replacement result" };
      });
      const execution = await env.start();
      const old = env.worker("old").processNext();
      const interrupted = await first.promise;
      env.step(ttl);
      expect(await env.state.executionService.recoverQueued()).toBe(1);
      const replacement = env.worker("new").processNext();
      await next.promise;
      expect(await replacement).toBe("processed");
      const [stored] = await env.ledger.listInvocations(scope(execution));
      expect(stored?.status).toBe("succeeded");
      if (interrupted.receipt && interrupted.revision !== undefined) {
        const stale = interrupted.runner.toolLedger;
        expect(await stale.recordOutcome(interrupted.receipt, interrupted.revision, completed)).not.toBe("recorded");
        expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "completed", resultRef: "synthetic:secret" })).toBe("invalid");
        if (stage === "lost-outcome") {
          const read = () => env.ledger.findLateEvidence(scope(execution), interrupted.receipt!.invocationId, interrupted.receipt!.attemptId);
          const unknown = { effect: "unknown", code: "unobserved" } as const;
          expect(await stale.retainLateEvidence(interrupted.receipt, unknown)).toBe("retained");
          expect(await read()).toEqual(unknown);
          expect(await stale.retainLateEvidence(interrupted.receipt, unknown)).toBe("unchanged");
          expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "completed" })).toBe("retained");
          expect(await read()).toEqual({ effect: "completed" });
          expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "completed", externalRef: "synthetic:late" })).toBe("retained");
          expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "completed", externalRef: "synthetic:late" })).toBe("unchanged");
          expect(await stale.retainLateEvidence(interrupted.receipt, unknown)).toBe("unchanged");
          expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "not-executed", code: "rejected" })).toBe("conflict");
          expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "completed", externalRef: "synthetic:different" })).toBe("conflict");
          expect(await stale.retainLateEvidence(interrupted.receipt, { effect: "completed" })).toBe("unchanged");
          expect(await env.ledger.findLateEvidence(scope(execution), interrupted.receipt.invocationId, interrupted.receipt.attemptId))
            .toEqual({ effect: "completed", externalRef: "synthetic:late" });
          expect(await env.ledger.findInvocation(scope(execution), interrupted.receipt.invocationId)).toEqual(stored);
        }
      }
      finish.resolve();
      expect(await old).toBe("ignored");
      expect(operation.invocations()).toHaveLength(stage === "lost-outcome" || stage === "during-operation" ? 2 : 1);
      expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({
        logicalInvocations: 1, dispatchAttempts: ["admitted", "during-operation", "lost-outcome"].includes(stage) ? 2 : 1,
        retries: ["admitted", "during-operation", "lost-outcome"].includes(stage) ? 1 : 0
      });
    });

  it.each([
    ["provider-idempotent", "provider_guarantee_required"], ["reconcilable", "reconciliation_required"],
    ["non-idempotent", "blocked_unknown"]
  ] as const)("preserves unknown %s effects and requires %s", async (effect: ToolEffect, decision) => {
    const env = await fixture(async () => ({ status: "succeeded" }));
    const original = await env.start();
    const tool = { id: `synthetic-${effect}`, version: 1 };
    const execution = {
      ...original, compositionSnapshot: { ...original.compositionSnapshot, tools: [{ tool }] }
    };
    async function isolated(synthetic: boolean) {
      let ordinal = 0;
      const repo = new InMemoryExecutionRepository({
        clock: env.clock, ids: { next: (prefix) => `${prefix}-${++ordinal}` },
        generation: () => execution.simulationGeneration, checkpoint: executionCodecs.checkpointInput, modelResult: executionCodecs.modelResult, syntheticWriteEffects: synthetic
      });
      await repo.create(execution);
      return repo;
    }
    async function claim(repo: InMemoryExecutionRepository, workerId: string, revision: number) {
      const acquired = await repo.acquireLease(scope(execution), workerId, ttl, () => true);
      if (acquired.status !== "acquired") throw new Error("Lease not acquired");
      await repo.transition({ ...scope(execution), fence: acquired.lease, expectedRevision: revision, status: "running",
        occurredAt: env.clock.now().toISOString(), terminalOutcome: null, authorise: () => true });
      return { scope: scope(execution), fence: acquired.lease, authorise: () => true };
    }
    const raw: ToolInvocationIntent = {
      invocationId: "1".repeat(64), idempotencyKey: "2".repeat(64), occurrence: input.occurrence, checkpointId: input.checkpointId,
      tool, argumentsHash: "3".repeat(64), argumentHashAlgorithm: "sha256-json-v1",
      connectorId: null, effect, maxAttempts: 1
    };
    for (const synthetic of [false, true]) {
      const repo = await isolated(synthetic);
      const first = await claim(repo, "first", 1);
      await repo.persistCheckpoint(first.scope, { id: "root", parentId: null, namespace: "", formatVersion: 1,
        graph: execution.compositionSnapshot.graph, state: null, pendingWrites: [] }, first.fence, first.authorise);
      const prepared = intent(await repo.toolInvocations.ensureIntent(first, raw));
      const dispatched = await repo.toolInvocations.admitAttempt(first, prepared.invocationId, prepared.revision);
      if (!synthetic) {
        expect(dispatched).toEqual({ status: "effect_disabled" });
        expect(await repo.toolInvocations.invocationBudget(first.scope)).toMatchObject({ dispatchAttempts: 0 });
        continue;
      }
      const operation = new SyntheticToolOperation();
      const admitted = admission(dispatched);
      operation.invoke(admitted.receipt, completed);
      env.step(ttl);
      const replacement = await claim(repo, "replacement", 2);
      expect(await repo.toolInvocations.recordOutcome(first, admitted.receipt, admitted.revision, completed)).toBe("stale_lease");
      expect(await repo.toolInvocations.recoverInvocation(replacement, raw, admitted.revision))
        .toMatchObject({ status: "decision", decision, record: { status: "outcome-unknown" } });
      expect(await repo.toolInvocations.admitAttempt(replacement, prepared.invocationId, admitted.revision + 1))
        .toEqual({ status: decision });
      expect(operation.appliedEffects()).toBe(1);
      expect(operation.invocations()).toHaveLength(1);
    }
  });
});

describe("M3.5 authority and accounting fences", () => {
  it.each(["revocation", "expiry", "lease-expiry", "cancellation", "deadline"] as const)(
    "rejects admission at %s without adding an attempt", async (scenario) => {
      const begin = barrier<Runner>();
      const done = barrier<void>();
      const env = await fixture(async (runner) => {
        await runner.persistCheckpoint(checkpoint(runner));
        begin.resolve(runner);
        await done.promise;
        return { status: "failed" };
      }, 1, scenario === "deadline" ? 100 : 2_000);
      const grant = await env.grant(scenario === "expiry" ? new Date(at + 100).toISOString() : null);
      const execution = await env.start(reader);
      const work = env.worker("a").processNext();
      const runner = await begin.promise;
      const created = intent(await runner.toolLedger.ensureIntent(input));
      const advance = env.ledger.admitAttempt.bind(env.ledger);
      vi.spyOn(env.ledger, "admitAttempt").mockImplementationOnce(async (authority, ...fields) => {
        if (scenario === "revocation") await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
        if (scenario === "cancellation") await env.state.executionService.cancel(owner, workspaceId, execution.id);
        if (scenario === "deadline") env.step(100);
        return advance((scenario === "expiry" || scenario === "lease-expiry") ? {
          ...authority, authorise: (time) => {
            const allowed = authority.authorise(time);
            if (time === undefined) env.step(scenario === "expiry" ? 100 : ttl);
            return allowed;
          }
        } : authority, ...fields);
      });
      const result = await runner.toolLedger.admitAttempt(created.invocationId, created.revision);
      expect(result).toEqual({ status: scenario === "lease-expiry" ? "stale_lease" :
        scenario === "revocation" || scenario === "expiry" ? "stale_authorisation" : "unavailable" });
      expect(await env.ledger.findInvocation(scope(execution), created.invocationId)).toEqual(created);
      expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({ logicalInvocations: 1, dispatchAttempts: 0 });
      done.resolve();
      await work;
    });

  it("denies replay after revocation and retains correlated evidence after cancellation without granting advancement", async () => {
    const begin = barrier<Runner>();
    const done = barrier<void>();
    const env = await fixture(async (runner) => {
      await runner.persistCheckpoint(checkpoint(runner));
      begin.resolve(runner);
      await done.promise;
      return { status: "succeeded" };
    });
    const grant = await env.grant();
    const execution = await env.start(reader);
    const work = env.worker("a").processNext();
    const { toolLedger: ledger } = await begin.promise;
    const created = intent(await ledger.ensureIntent(input));
    const admitted = admission(await ledger.admitAttempt(created.invocationId, created.revision));
    expect(await ledger.recordOutcome(admitted.receipt, admitted.revision, completed)).toBe("recorded");
    const pendingRetryDraft = { ...input, occurrence: { ...input.occurrence, ordinal: 1 } };
    const retry = intent(await ledger.ensureIntent(pendingRetryDraft));
    const firstAttempt = admission(await ledger.admitAttempt(retry.invocationId, retry.revision));
    expect(await ledger.recordOutcome(firstAttempt.receipt, firstAttempt.revision, { effect: "not-executed", code: "transient" })).toBe("recorded");
    await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
    expect(await ledger.recover(input, admitted.revision + 1)).toEqual({ status: "authorisation_denied" });
    expect(await ledger.ensureIntent({ ...input, occurrence: { ...input.occurrence, ordinal: 2 } }))
      .toEqual({ status: "authorisation_denied" });
    expect(await ledger.admitAttempt(retry.invocationId, firstAttempt.revision + 1)).toEqual({ status: "authorisation_denied" });
    await env.state.executionService.cancel(owner, workspaceId, execution.id);
    expect(await work).toBe("processed");
    expect(await ledger.admitAttempt(retry.invocationId, firstAttempt.revision + 1)).toEqual({ status: "unavailable" });
    expect(await ledger.retainLateEvidence(admitted.receipt, { effect: "completed" })).toBe("retained");
    expect(await ledger.retainLateEvidence({ ...admitted.receipt, ordinal: 2 }, { effect: "completed" })).toBe("conflict");
    expect((await env.repo.findById(execution.id))?.status).toBe("cancelled");
    expect(await env.ledger.invocationBudget(scope(execution))).toMatchObject({ logicalInvocations: 2, dispatchAttempts: 2, retries: 0 });
    done.resolve();
  });

  it("rejects prior-generation evidence and protected advancement when the execution identifier is reused", async () => {
    const begin = barrier<Runner>();
    const done = barrier<void>();
    const env = await fixture(async (runner) => {
      await runner.persistCheckpoint(checkpoint(runner));
      begin.resolve(runner);
      await done.promise;
      return { status: "succeeded" };
    });
    const first = await env.start();
    const work = env.worker("a").processNext();
    const { toolLedger: ledger } = await begin.promise;
    const created = intent(await ledger.ensureIntent(input));
    const dispatched = admission(await ledger.admitAttempt(created.invocationId, created.revision));
    expect(await ledger.retainLateEvidence(dispatched.receipt, { effect: "unknown", code: "unobserved" })).toBe("retained");
    await env.runtime.reset();
    expect(await work).toBe("ignored");
    const current = await env.start();
    expect(current.id).toBe(first.id);
    expect(await ledger.recordOutcome(dispatched.receipt, dispatched.revision, completed)).toBe("unavailable");
    expect(await ledger.retainLateEvidence(dispatched.receipt, { effect: "completed" })).toBe("unavailable");
    expect(await env.runtime.state.executionRepository.toolInvocations.findLateEvidence(scope(current),
      dispatched.receipt.invocationId, dispatched.receipt.attemptId)).toBeNull();
    expect(await env.runtime.state.executionRepository.toolInvocations.invocationBudget(scope(current)))
      .toMatchObject({ logicalInvocations: 0, dispatchAttempts: 0 });
    done.resolve();
  });
});


describe("M3.5 terminal attempt classification", () => {
  it("rechecks worker lease expiry after preparing terminal ledger updates", async () => {
    const started = barrier<Runner>();
    const finish = barrier<void>();
    const env = await fixture(async (runner) => {
      await runner.persistCheckpoint(checkpoint(runner));
      const record = intent(await runner.toolLedger.ensureIntent(input));
      admission(await runner.toolLedger.admitAttempt(record.invocationId, record.revision));
      started.resolve(runner);
      await finish.promise;
      return { status: "failed" };
    });
    const execution = await env.start();
    const work = env.worker("first").processNext();
    const runner = await started.promise;
    const before = await env.repo.findById(execution.id);
    const records = await env.ledger.listInvocations(scope(execution));
    const state = Reflect.get(env.repo, "invocationState") as {
      prepareTerminalClassification(executionId: string, at: string): unknown;
    };
    const prepare = state.prepareTerminalClassification.bind(state);
    vi.spyOn(state, "prepareTerminalClassification").mockImplementationOnce((...args) => {
      const staged = prepare(...args);
      env.step(ttl);
      return staged;
    });
    expect(await env.repo.transition({
      ...scope(execution), fence: runner.lease, expectedRevision: runner.execution.revision, status: "failed",
      occurredAt: env.clock.now().toISOString(),
      terminalOutcome: { status: "failed", code: "EXECUTION_FAILED", message: "Injected terminal operation" }
    })).toEqual({ status: "stale_lease" });
    expect(await env.repo.findById(execution.id)).toEqual(before);
    expect(await env.ledger.listInvocations(scope(execution))).toEqual(records);
    expect((await env.state.executionService.cancel(owner, workspaceId, execution.id)).status).toBe("cancelled");
    finish.resolve();
    expect(await work).toBe("ignored");
  });

  it.each([
    ["runner-failure", "failed", "EXECUTION_FAILED"],
    ["timeout", "failed", "EXECUTION_TIMEOUT"],
    ["revocation", "failed", "AUTHORIZATION_REVOKED"],
    ["unowned rejection", "failed", "AUTHORIZATION_REVOKED"],
    ["running cancellation", "cancelled", undefined],
    ["administrative cancellation", "cancelled", undefined],
    ["waiting cancellation", "cancelled", undefined]
  ] as const)("classifies running attempts after %s", async (route, status, code) => {
    const started = barrier<{ runner: Runner; abandoned: ReturnType<typeof admission> }>();
    const finish = barrier<void>();
    const env = await fixture(async (runner) => {
      expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
      const ledger = runner.toolLedger;
      const first = intent(await ledger.ensureIntent(input));
      const complete = admission(await ledger.admitAttempt(first.invocationId, first.revision));
      expect(await ledger.recordOutcome(complete.receipt, complete.revision, completed)).toBe("recorded");
      const next = intent(await ledger.ensureIntent({ ...input, occurrence: { ...input.occurrence, ordinal: 1 } }));
      const abandoned = admission(await ledger.admitAttempt(next.invocationId, next.revision));
      intent(await ledger.ensureIntent({ ...input, occurrence: { ...input.occurrence, ordinal: 2 } }));
      started.resolve({ runner, abandoned });
      await finish.promise;
      if (route === "waiting cancellation") return { status: "waiting-tool" };
      if (route === "runner-failure") return { status: "failed" };
      return { status: "succeeded", summary: "Stale tool result" };
    }, 3, route === "timeout" ? 100 : 2_000);
    const grant = await env.grant();
    const execution = await env.start(reader);
    const work = env.worker("first").processNext();
    const { runner, abandoned } = await started.promise;
    const trusted = scope(execution);
    const budget = await env.ledger.invocationBudget(trusted);
    const [known, running, pending] = await env.ledger.listInvocations(trusted);
    if (!known || !running || !pending) throw new Error("Missing invocation fixtures");

    if (route === "revocation" || route === "unowned rejection") {
      await env.state.resourceGrants.remove(owner, workspaceId, grant.id);
      expect(await runner.toolLedger.recordOutcome(abandoned.receipt, abandoned.revision, completed)).toBe("authorisation_denied");
    }
    if (route === "administrative cancellation" || route === "unowned rejection") env.step(ttl);
    if (route === "timeout") env.step(100);
    if (route === "running cancellation" || route === "administrative cancellation") {
      const cancelled = await env.state.executionService.cancel(owner, workspaceId, execution.id);
      expect(cancelled.status).toBe(route === "running cancellation" ? "running" : "cancelled");
    }
    if (route === "unowned rejection") {
      expect(await env.state.executionService.recoverQueued()).toBe(1);
      expect(await env.worker("replacement").processNext()).toBe("processed");
    }

    finish.resolve();
    await work;
    if (route === "waiting cancellation") {
      expect(await env.repo.findById(execution.id)).toMatchObject({ status: "waiting-tool" });
      expect(await env.ledger.findInvocation(trusted, running.invocationId)).toEqual(running);
      await env.state.executionService.cancel(owner, workspaceId, execution.id);
    }
    const terminal = await env.repo.findById(execution.id);
    expect(terminal).toMatchObject({
      status, terminalOutcome: code ? { status, code } : { status }
    });
    const unknown = {
      ...running, status: "outcome-unknown", revision: running.revision + 1,
      updatedAt: terminal?.updatedAt,
      attempts: [{ ...running.attempts[0], evidence: { effect: "unknown", code: "unobserved" } }]
    };
    expect(await env.ledger.listInvocations(trusted)).toEqual([known, unknown, pending]);
    expect(await env.ledger.invocationBudget(trusted)).toEqual(budget);
    expect(await env.state.executionService.cancel(owner, workspaceId, execution.id)).toEqual(terminal);
    expect(await env.ledger.listInvocations(trusted)).toEqual([known, unknown, pending]);

    expect(await runner.toolLedger.retainLateEvidence(abandoned.receipt, { effect: "completed", externalRef: "synthetic:late" }))
      .toBe("retained");
    expect(await runner.toolLedger.retainLateEvidence(abandoned.receipt, { effect: "completed", externalRef: "synthetic:late" }))
      .toBe("unchanged");
    expect(await runner.toolLedger.recordOutcome(abandoned.receipt, abandoned.revision, completed)).not.toBe("recorded");
    expect(await runner.toolLedger.recover(input, known.revision)).not.toHaveProperty("resultRef");
    expect(await env.ledger.listInvocations(trusted)).toEqual([known, unknown, pending]);
    expect(await env.repo.findById(execution.id)).toEqual(terminal);
  });

  it.each(["exhausted revision", "missing attempt"] as const)("rejects the entire terminal mutation on a %s", async (reason) => {
    const started = barrier<{ runner: Runner; invocationId: string }>();
    const finish = barrier<void>();
    const env = await fixture(async (runner) => {
      expect(await runner.persistCheckpoint(checkpoint(runner))).toBe("persisted");
      const first = intent(await runner.toolLedger.ensureIntent(input));
      admission(await runner.toolLedger.admitAttempt(first.invocationId, first.revision));
      const second = intent(await runner.toolLedger.ensureIntent({ ...input, occurrence: { ...input.occurrence, ordinal: 1 } }));
      admission(await runner.toolLedger.admitAttempt(second.invocationId, second.revision));
      started.resolve({ runner, invocationId: second.invocationId });
      await finish.promise;
      return { status: "failed" };
    });
    const execution = await env.start();
    const work = env.worker("first").processNext();
    const { runner, invocationId } = await started.promise;
    const trusted = scope(execution);
    // Deliberately inject a boundary state into the second record after both admissions.
    const accounts = Reflect.get(env.ledger, "executions") as Map<string, { entries: Map<string, { record: ToolInvocationRecord }> }>;
    const entry = accounts.get(execution.id)?.entries.get(invocationId);
    if (!entry) throw new Error("Missing classification fixture");
    const healthy = entry.record;
    entry.record = reason === "exhausted revision" ? { ...healthy, revision: Number.MAX_SAFE_INTEGER } : { ...healthy, attempts: [] };
    const before = await env.repo.findById(execution.id);
    const records = await env.ledger.listInvocations(trusted);
    const budget = await env.ledger.invocationBudget(trusted);
    expect(await env.repo.transition({
      ...trusted, fence: runner.lease, expectedRevision: runner.execution.revision, status: "failed",
      occurredAt: env.clock.now().toISOString(),
      terminalOutcome: { status: "failed", code: "EXECUTION_FAILED", message: "Injected terminal operation" }
    })).toEqual({ status: reason === "exhausted revision" ? "revision_exhausted" : "invocation_classification_failed" });
    expect(await env.repo.findById(execution.id)).toEqual(before);
    expect(await env.ledger.listInvocations(trusted)).toEqual(records);
    expect(await env.ledger.invocationBudget(trusted)).toEqual(budget);
    expect(await env.repo.isLeaseCurrent(runner.lease)).toBe(true);
    env.step(ttl);
    await expect(env.state.executionService.cancel(owner, workspaceId, execution.id)).rejects.toThrow(
      reason === "exhausted revision" ? "Tool invocation revision exhausted" : "Running tool attempt cannot be classified"
    );
    expect(await env.repo.findById(execution.id)).toEqual(before);
    expect(await env.ledger.listInvocations(trusted)).toEqual(records);
    entry.record = healthy;
    expect((await env.state.executionService.cancel(owner, workspaceId, execution.id)).status).toBe("cancelled");
    finish.resolve();
    expect(await work).toBe("ignored");
  });
});
