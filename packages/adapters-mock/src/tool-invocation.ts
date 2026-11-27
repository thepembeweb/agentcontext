import {
  toolRecoveryDecision, type CheckpointScope, type ExecutionCheckpointInput, type ExecutionFence, type ExecutionRecord,
  type ToolAttemptOutcome, type ToolAttemptReceipt, type ToolInvocationBudget, type ToolInvocationIntent,
  type ToolInvocationRecord, type ToolOutcomeEvidence
} from "@agentcontext/domain/execution";
import type {
  ToolInvocationAuthority, ToolInvocationRejection, ToolInvocationRepository
} from "@agentcontext/ports/execution";

type Entry = { record: ToolInvocationRecord; resultRef: string | null; late: Map<string, ToolOutcomeEvidence> };
type Accounting = { entries: Map<string, Entry>; attempts: number; retries: number };
type Advance = { execution: ExecutionRecord; time: number } | { status: ToolInvocationRejection };

function sameFence(left: ExecutionFence, right: ExecutionFence): boolean {
  return left.executionId === right.executionId && left.simulationGeneration === right.simulationGeneration &&
    left.leaseId === right.leaseId && left.workerId === right.workerId && left.fencingToken === right.fencingToken;
}

function copyFence(fence: ExecutionFence): ExecutionFence {
  const { executionId, simulationGeneration, leaseId, workerId, fencingToken } = fence;
  return { executionId, simulationGeneration, leaseId, workerId, fencingToken };
}

function sameReceipt(left: ToolAttemptReceipt, right: ToolAttemptReceipt): boolean {
  return left.invocationId === right.invocationId && left.attemptId === right.attemptId &&
    left.ordinal === right.ordinal && sameFence(left.fence, right.fence);
}

function sameIntent(left: ToolInvocationIntent, right: ToolInvocationIntent): boolean {
  const keys = (entry: ToolInvocationIntent) => [
    entry.invocationId, entry.idempotencyKey, entry.occurrence.namespace, entry.occurrence.nodeId,
    entry.occurrence.occurrence, entry.occurrence.ordinal, entry.tool.id, entry.tool.version,
    entry.argumentsHash, entry.argumentHashAlgorithm, entry.proposal?.modelCallId, entry.proposal?.proposalId,
    entry.resource?.id, entry.resource?.region, entry.connectorId, entry.effect, entry.maxAttempts
  ];
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right));
}

function operationalEvidence(value: ToolOutcomeEvidence): ToolOutcomeEvidence {
  const external = value.externalRef === undefined ? {} : { externalRef: value.externalRef };
  return value.effect === "completed" ? { effect: value.effect, ...external } :
    { effect: value.effect, code: value.code, ...external };
}

function sameEvidence(a: ToolOutcomeEvidence, b: ToolOutcomeEvidence): boolean {
  return JSON.stringify(operationalEvidence(a)) === JSON.stringify(operationalEvidence(b));
}

/** The owning execution repository supplies synchronous reads and commit fences. */
export class InMemoryToolInvocationRepository implements ToolInvocationRepository {
  private readonly executions = new Map<string, Accounting>();

  constructor(private readonly deps: {
    execution(scope: CheckpointScope): ExecutionRecord | null;
    advance(authority: ToolInvocationAuthority): Advance;
    checkpointHead(scope: CheckpointScope, namespace: string): string | null;
    /** Only isolated, network-free test fixtures can elect to model synthetic write effects. */
    syntheticWriteEffects?: boolean;
  }) {}

  async ensureIntent(authority: ToolInvocationAuthority, intent: ToolInvocationIntent): ReturnType<ToolInvocationRepository["ensureIntent"]> {
    const execution = this.deps.execution(authority.scope);
    if (!execution) return { status: "unavailable" };
    const binding = execution.compositionSnapshot.tools.find(({ tool }) => tool.id === intent.tool.id && tool.version === intent.tool.version);
    if (!binding || (binding.connectorId ?? null) !== intent.connectorId) return { status: "unpinned_tool" };
    const entry = this.entry(authority.scope, intent.invocationId);
    if (entry) {
      const checked = this.deps.advance(authority);
      if ("status" in checked) return checked;
      return sameIntent(entry.record, intent) ? { status: "unchanged", record: structuredClone(entry.record) } : { status: "conflict" };
    }
    if (this.deps.checkpointHead(authority.scope, intent.occurrence.namespace) !== intent.checkpointId) return { status: "conflict" };
    const account = this.executions.get(execution.id) ?? { entries: new Map<string, Entry>(), attempts: 0, retries: 0 };
    if (account.entries.size >= execution.effectiveLimits.maxToolInvocations) return { status: "budget_exhausted" };
    const record = structuredClone({
      ...intent, ...authority.scope, principalId: execution.principalId, graph: execution.compositionSnapshot.graph,
      intentFence: copyFence(authority.fence)
    });
    const checked = this.deps.advance(authority);
    if ("status" in checked) return checked;
    const at = new Date(checked.time).toISOString();
    const created: ToolInvocationRecord = { ...record, status: "pending", revision: 1, attempts: [], createdAt: at, updatedAt: at };
    account.entries.set(intent.invocationId, { record: created, resultRef: null, late: new Map() });
    this.executions.set(execution.id, account);
    return { status: "created", record: structuredClone(created) };
  }

  async findInvocation(scope: CheckpointScope, invocationId: string): Promise<ToolInvocationRecord | null> {
    const entry = this.entry(scope, invocationId);
    return entry ? structuredClone(entry.record) : null;
  }

  async listInvocations(scope: CheckpointScope): Promise<readonly ToolInvocationRecord[]> {
    if (!this.deps.execution(scope)) return [];
    return [...(this.executions.get(scope.executionId)?.entries.values() ?? [])].map(({ record }) => structuredClone(record));
  }

  async invocationBudget(scope: CheckpointScope): Promise<ToolInvocationBudget | null> {
    const execution = this.deps.execution(scope);
    return execution ? this.budget(execution) : null;
  }

  async admitAttempt(authority: ToolInvocationAuthority, invocationId: string, expectedRevision: number):
    ReturnType<ToolInvocationRepository["admitAttempt"]> {
    const execution = this.deps.execution(authority.scope);
    const account = this.executions.get(authority.scope.executionId);
    const entry = execution && account?.entries.get(invocationId);
    if (!execution || !entry || !account) return { status: "unavailable" };
    const { record } = entry;
    if (record.revision !== expectedRevision) return { status: "stale_revision" };
    if (record.status === "succeeded") return { status: "invalid_transition" };
    const decision = toolRecoveryDecision(record, this.budget(execution));
    if (decision !== "pending" && decision !== "retryable") return { status: decision };
    if (record.effect !== "read-only" && !this.deps.syntheticWriteEffects) return { status: "effect_disabled" };
    const ordinal = record.attempts.length + 1;
    const revision = record.revision + 1;
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(account.attempts + 1)) return { status: "revision_exhausted" };
    const receipt = { invocationId, attemptId: `${invocationId}:a${ordinal}`, ordinal, fence: copyFence(authority.fence) };
    const checked = this.deps.advance(authority);
    if ("status" in checked) return checked;
    const at = new Date(checked.time).toISOString();
    entry.record = {
      ...record, revision, status: "running", updatedAt: at,
      attempts: [...record.attempts, { ...receipt, admittedAt: at, completedAt: null, evidence: null }]
    };
    account.attempts += 1;
    if (ordinal > 1) account.retries += 1;
    return { status: "admitted", receipt: structuredClone(receipt), idempotencyKey: record.idempotencyKey, revision };
  }

  async recordOutcome(authority: ToolInvocationAuthority, receipt: ToolAttemptReceipt, expectedRevision: number,
    outcome: ToolAttemptOutcome): ReturnType<ToolInvocationRepository["recordOutcome"]> {
    const entry = this.entry(authority.scope, receipt.invocationId);
    const attempt = entry?.record.attempts.find(({ attemptId }) => attemptId === receipt.attemptId);
    if (!entry || !attempt || !sameReceipt(attempt, receipt)) return "conflict";
    if (!sameFence(receipt.fence, authority.fence)) return "stale_lease";
    const evidence = operationalEvidence(outcome);
    const resultRef = outcome.effect === "completed" ? outcome.resultRef : null;
    const { record } = entry;
    const checked = this.deps.advance(authority);
    if ("status" in checked) return checked.status;
    if (attempt.evidence) return sameEvidence(attempt.evidence, evidence) && entry.resultRef === resultRef ? "unchanged" : "conflict";
    if (record.revision !== expectedRevision) return "stale_revision";
    if (record.status !== "running" || record.attempts.at(-1) !== attempt) return "invalid_transition";
    if (!Number.isSafeInteger(record.revision + 1)) return "revision_exhausted";
    const at = new Date(checked.time).toISOString();
    entry.record = {
      ...record, revision: record.revision + 1, updatedAt: at,
      status: outcome.effect === "completed" ? "succeeded" : outcome.effect === "unknown" ? "outcome-unknown" : "failed",
      attempts: [...record.attempts.slice(0, -1), {
        ...attempt, evidence, completedAt: outcome.effect === "unknown" ? null : at
      }]
    };
    entry.resultRef = resultRef;
    return "recorded";
  }

  async recoverInvocation(authority: ToolInvocationAuthority, intent: ToolInvocationIntent, expectedRevision: number):
    ReturnType<ToolInvocationRepository["recoverInvocation"]> {
    const entry = this.entry(authority.scope, intent.invocationId);
    if (!entry) return { status: "unavailable" };
    let { record } = entry;
    if (!sameIntent(record, intent)) return { status: "conflict" };
    if (record.revision !== expectedRevision) return { status: "stale_revision" };
    const checked = this.deps.advance(authority);
    if ("status" in checked) return checked;
    if (record.status === "succeeded") {
      return entry.resultRef === null ? { status: "unavailable" } :
        { status: "replay", record: structuredClone(record), resultRef: entry.resultRef };
    }
    const attempt = record.attempts.at(-1);
    if (record.status === "running" && attempt && !sameFence(attempt.fence, authority.fence)) {
      if (!Number.isSafeInteger(record.revision + 1)) return { status: "revision_exhausted" };
      record = {
        ...record, status: "outcome-unknown", revision: record.revision + 1, updatedAt: new Date(checked.time).toISOString(),
        attempts: [...record.attempts.slice(0, -1), { ...attempt, evidence: { effect: "unknown", code: "unobserved" } }]
      };
      entry.record = record;
    }
    return { status: "decision", decision: toolRecoveryDecision(record, this.budget(checked.execution)), record: structuredClone(record) };
  }

  async retainLateEvidence(scope: CheckpointScope, receipt: ToolAttemptReceipt, value: ToolOutcomeEvidence):
    ReturnType<ToolInvocationRepository["retainLateEvidence"]> {
    const entry = this.entry(scope, receipt.invocationId);
    const attempt = entry?.record.attempts.find(({ attemptId }) => attemptId === receipt.attemptId);
    if (!entry || !attempt) return "unavailable";
    if (!sameReceipt(attempt, receipt)) return "conflict";
    const evidence = operationalEvidence(value);
    if (attempt.evidence && attempt.evidence.effect !== "unknown" && !sameEvidence(attempt.evidence, evidence)) return "conflict";
    const previous = entry.late.get(attempt.attemptId);
    if (previous) return sameEvidence(previous, evidence) ? "unchanged" : "conflict";
    entry.late.set(attempt.attemptId, evidence);
    return "retained";
  }

  async findLateEvidence(scope: CheckpointScope, invocationId: string, attemptId: string): Promise<ToolOutcomeEvidence | null> {
    const evidence = this.entry(scope, invocationId)?.late.get(attemptId);
    return evidence ? structuredClone(evidence) : null;
  }

  validateCheckpoint(scope: CheckpointScope, checkpoint: ExecutionCheckpointInput): "invalid" | "invocation_unresolved" | null {
    const entries = this.executions.get(scope.executionId)?.entries;
    for (const link of checkpoint.invocationResults ?? []) {
      const result = entries?.get(link.invocationId)?.record;
      if (result?.status !== "succeeded" || result.occurrence.namespace !== checkpoint.namespace ||
          result.attempts.at(-1)?.attemptId !== link.attemptId) return "invalid";
    }
    return this.hasUnresolved(scope.executionId, checkpoint.namespace) ? "invocation_unresolved" : null;
  }

  hasUnresolved(executionId: string, namespace?: string): boolean {
    for (const { record } of this.executions.get(executionId)?.entries.values() ?? []) {
      if ((namespace === undefined || record.occurrence.namespace === namespace) &&
          (record.status === "pending" || record.status === "running" || record.status === "outcome-unknown")) return true;
    }
    return false;
  }

  private entry(scope: CheckpointScope, invocationId: string): Entry | undefined {
    return this.deps.execution(scope) ? this.executions.get(scope.executionId)?.entries.get(invocationId) : undefined;
  }

  private budget(execution: ExecutionRecord): ToolInvocationBudget {
    const account = this.executions.get(execution.id);
    return {
      logicalLimit: execution.effectiveLimits.maxToolInvocations, retryLimit: execution.effectiveLimits.maxRetries,
      logicalInvocations: account?.entries.size ?? 0, dispatchAttempts: account?.attempts ?? 0, retries: account?.retries ?? 0
    };
  }
}
