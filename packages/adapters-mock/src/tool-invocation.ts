import { safeTraceObserver } from "@agentcontext/ports/execution";
import { isJiraCreate, jiraCreate, type ConsumedWriteOperation } from "@agentcontext/domain";
import { traceLimits, sameToolAttemptReceipt as sameReceipt, toolResourceMembersKey } from "@agentcontext/domain/execution";
import {
  toolRecoveryDecision, type CheckpointScope, type ExecutionCheckpointInput, type ExecutionFence, type ExecutionRecord,
  type ToolAttemptOutcome, type ToolAttemptReceipt, type ToolInvocationBudget, type ToolInvocationIntent,
  type ToolInvocationRecord, type ToolOutcomeEvidence, type ToolRecoveryDecision
} from "@agentcontext/domain/execution";
import type {
  ToolInvocationAuthority, ToolInvocationRejection, ToolInvocationRepository
} from "@agentcontext/ports/execution";

import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";

type Entry = { firstAdmissionMs?: number; record: ToolInvocationRecord; resultRef: string | null; late: Map<string, ToolOutcomeEvidence> };
type Accounting = { entries: Map<string, Entry>; attempts: number; retries: number };
type Advance = { execution: ExecutionRecord; time: number; elapsedAt: number } | { status: ToolInvocationRejection };
type Abandonment = { record: ToolInvocationRecord } | { status: "invalid_transition" | "revision_exhausted" };

function abandonRunning(record: ToolInvocationRecord, at: string): Abandonment {
  const attempt = record.attempts.at(-1);
  if (!attempt || attempt.evidence !== null || attempt.completedAt !== null) return { status: "invalid_transition" };
  if (!Number.isSafeInteger(record.revision + 1)) return { status: "revision_exhausted" };
  return { record: {
    ...record, status: "outcome-unknown", revision: record.revision + 1,
    updatedAt: Date.parse(at) >= Date.parse(record.updatedAt) ? at : record.updatedAt,
    attempts: [...record.attempts.slice(0, -1), { ...attempt, evidence: { effect: "unknown", code: "unobserved" } }]
  } };
}

function sameFence(left: ExecutionFence, right: ExecutionFence): boolean {
  return left.executionId === right.executionId && left.simulationGeneration === right.simulationGeneration &&
    left.leaseId === right.leaseId && left.workerId === right.workerId && left.fencingToken === right.fencingToken;
}

function copyFence(fence: ExecutionFence): ExecutionFence {
  const { executionId, simulationGeneration, leaseId, workerId, fencingToken } = fence;
  return { executionId, simulationGeneration, leaseId, workerId, fencingToken };
}

function sameIntent(left: ToolInvocationIntent, right: ToolInvocationIntent): boolean {
  const keys = (entry: ToolInvocationIntent) => [
    entry.invocationId, entry.idempotencyKey, entry.occurrence.namespace, entry.occurrence.nodeId,
    entry.occurrence.occurrence, entry.occurrence.ordinal, entry.tool.id, entry.tool.version,
    entry.argumentsHash, entry.argumentHashAlgorithm, entry.proposal?.modelCallId, entry.proposal?.proposalId,
    entry.resource?.id, entry.resource?.region, toolResourceMembersKey(entry.resource), entry.connectorId, entry.effect, entry.maxAttempts
  ];
  return (left.effect === "read-only" || left.checkpointId === right.checkpointId) && JSON.stringify(keys(left)) === JSON.stringify(keys(right));
}

function operationalEvidence(value: ToolOutcomeEvidence): ToolOutcomeEvidence {
  const external = value.externalRef === undefined ? {} : { externalRef: value.externalRef };
  return value.effect === "completed" ? { effect: value.effect, ...external } :
    { effect: value.effect, code: value.code, ...external };
}

function sameEvidence(a: ToolOutcomeEvidence, b: ToolOutcomeEvidence): boolean {
  return JSON.stringify(operationalEvidence(a)) === JSON.stringify(operationalEvidence(b));
}

function conflictsWithEvidence(known: ToolOutcomeEvidence | null | undefined, proposed: ToolOutcomeEvidence): boolean {
  return !!known && known.effect !== "unknown" && proposed.effect !== "unknown" &&
    (known.effect !== proposed.effect || ("code" in known && "code" in proposed && known.code !== proposed.code) ||
      (known.externalRef !== undefined && proposed.externalRef !== undefined && known.externalRef !== proposed.externalRef));
}

/** The owning execution repository supplies synchronous reads and commit fences. */
export class InMemoryToolInvocationRepository implements ToolInvocationRepository {
  private readonly executions = new Map<string, Accounting>();

  private readonly observe: NonNullable<typeof this.deps.trace>;
  constructor(private readonly deps: {
    traceLost?: (scope: CheckpointScope) => void;
    trace?: (scope: CheckpointScope, evidence: import("@agentcontext/domain/execution").TraceEvidence,
      detail: import("@agentcontext/domain/execution").TraceDetail, at?: string) => void;
    activity?(id:string,type:"write-proposed"|"tool-admitted"|"tool-succeeded"|"tool-failed"|"tool-outcome-unknown",at:string,ordinal:number):void;
    writeOutcome?(record: ToolInvocationRecord): void;
    execution(scope: CheckpointScope): ExecutionRecord | null;
    advance(authority: ToolInvocationAuthority): Advance;
    checkpointHead(scope: CheckpointScope, namespace: string): string | null;
    /** Only isolated, network-free test fixtures can elect to model synthetic write effects. */
    syntheticWriteEffects?: boolean;
    registeredWrite?: (intent: ToolInvocationIntent) => boolean;
  }) { this.observe = safeTraceObserver(deps.trace, scope => deps.traceLost?.(scope)); }

  admissionStart(authority: ToolInvocationAuthority, receipt: ToolAttemptReceipt, operationKey: string,
    tool: ToolInvocationIntent["tool"], resource: ToolInvocationIntent["resource"], hash: string): number | null {
    const entry = this.entry(authority.scope, receipt.invocationId);
    const attempt = entry?.record.attempts.at(-1);
    if (!entry || !attempt || entry.record.status !== "running" || (entry.record.effect !== "read-only" && !this.supportedWrite(entry.record)) ||
        entry.record.tool.id !== tool.id || entry.record.tool.version !== tool.version ||
        entry.record.resource?.id !== resource?.id || entry.record.resource?.region !== resource?.region ||
        JSON.stringify(toolResourceMembersKey(entry.record.resource)) !== JSON.stringify(toolResourceMembersKey(resource)) ||
        entry.record.idempotencyKey !== operationKey || !sameFence(authority.fence, receipt.fence) || !sameReceipt(attempt, receipt)) return null;
    if (entry.record.argumentsHash !== hash) throw new ToolGatewayError("ARGUMENT_HASH");
    return entry.firstAdmissionMs ?? null;
  }

  canReadResult(scope: CheckpointScope, invocationId: string, resultRef: string, result?: import("@agentcontext/ports/execution").ProtectedToolResult): boolean {
    const entry = this.entry(scope, invocationId);
    if (entry?.record.status !== "succeeded" || entry.resultRef !== resultRef) return false;
    if (!result) return true;
    const row = entry.record;
    return row.argumentsHash === result.argumentHash && row.tool.id === result.tool.id && row.tool.version === result.tool.version &&
      row.connectorId === result.connectorId && row.attempts.at(-1)?.attemptId === result.attemptId &&
      row.resource?.id === result.resource?.id && row.resource?.region === result.resource?.region &&
      JSON.stringify(toolResourceMembersKey(row.resource)) === JSON.stringify(toolResourceMembersKey(result.resource));
  }

  resultCheckpoint(scope: CheckpointScope, invocationId: string, resultRef: string, hash: string): string | undefined {
    const entry = this.entry(scope, invocationId);
    if (entry?.record.argumentsHash === hash && this.canReadResult(scope, invocationId, resultRef)) return entry.record.checkpointId;
    return undefined;
  }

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
    this.observe(authority.scope, "committed", { kind: "invocation", invocationId: created.invocationId, checkpointId: created.checkpointId,
      ordinal: created.occurrence.ordinal, modelCallId: created.proposal?.modelCallId ?? null, tool: created.tool, effect: created.effect,
      connectorId: created.connectorId, fence: created.intentFence.fencingToken }, at);
    if (this.supportedWrite(created)) this.deps.activity?.(execution.id,"write-proposed",at,intent.occurrence.ordinal);
    return { status: "created", record: structuredClone(created) };
  }

  approvalIntent(scope: CheckpointScope, invocationId: string) {
    const record = this.entry(scope, invocationId)?.record;
    return record && { invocation: structuredClone(record), current: () => this.entry(scope, invocationId)?.record === record };
  }

  async findInvocation(scope: CheckpointScope, invocationId: string): Promise<ToolInvocationRecord | null> {
    const entry = this.entry(scope, invocationId);
    return entry ? structuredClone(entry.record) : null;
  }

  trajectoryLedger(scope: CheckpointScope): import("@agentcontext/domain/execution").TrajectoryLedger | null {
    if (!this.deps.execution(scope)) return null;
    const entries: import("@agentcontext/domain/execution").TrajectoryLedger["entries"] = [];
    for (const { record, late } of this.executions.get(scope.executionId)?.entries.values() ?? []) {
      for (const attempt of record.attempts.length ? record.attempts : [null]) {
        if (entries.length >= traceLimits.events) return { complete: false, entries };
        entries.push({ invocationId: record.invocationId, tool: { ...record.tool }, revision: record.revision, status: record.status,
          attemptId: attempt?.attemptId ?? null, originalEffect: attempt?.evidence?.effect ?? null,
          lateEffect: attempt ? late.get(attempt.attemptId)?.effect ?? null : null });
      }
    }
    return { complete: true, entries };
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
    const decision = this.recoveryDecision(authority.scope, record, this.budget(execution));
    if (decision !== "pending" && decision !== "retryable") return { status: decision };
    if (record.effect !== "read-only" && !this.supportedWrite(record) && !this.deps.syntheticWriteEffects) return { status: "effect_disabled" };
    const ordinal = record.attempts.length + 1;
    const revision = record.revision + 1;
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(account.attempts + 1)) return { status: "revision_exhausted" };
    const receipt = { invocationId, attemptId: `${invocationId}:a${ordinal}`, ordinal, fence: copyFence(authority.fence) };
    const checked = this.deps.advance(authority);
    if ("status" in checked) return checked;
    entry.firstAdmissionMs ??= checked.elapsedAt;
    const at = new Date(checked.time).toISOString();
    entry.record = {
      ...record, revision, status: "running", updatedAt: at,
      attempts: [...record.attempts, { ...receipt, admittedAt: at, completedAt: null, evidence: null }]
    };
    this.deps.activity?.(execution.id,"tool-admitted",at,ordinal);
    this.traceAttempt(entry.record, receipt, "running", at);
    account.attempts += 1;
    if (ordinal > 1) account.retries += 1;
    return { status: "admitted", receipt: structuredClone(receipt), idempotencyKey: record.idempotencyKey, revision };
  }

  reconcileWrite(authority: ToolInvocationAuthority, { binding: b, receipt }: ConsumedWriteOperation, revision: number,
    outcome: ToolAttemptOutcome, current: (time: number) => boolean, publish: () => void) {
    const entry = this.entry(authority.scope,b.invocationId);
    if (!entry || outcome.effect !== "completed" && outcome.effect !== "not-executed") return false;
    const r = entry.record, attempt = r.attempts.at(-1);
    if (!this.supportedWrite(r) || r.status !== "outcome-unknown" || r.revision !== revision || !Number.isSafeInteger(revision + 1) ||
        !attempt || !sameReceipt(attempt, receipt) || attempt.attemptId !== b.attemptId || attempt.evidence?.effect !== "unknown" ||
        attempt.evidence.code === "output-withheld" || r.tool.id !== b.tool.id || r.tool.version !== b.tool.version || r.idempotencyKey !== b.operationKey ||
        r.argumentsHash !== b.argumentHash || r.connectorId !== b.connectorId || r.resource?.id !== b.projectId ||
        r.simulationGeneration !== b.generation || r.executionId !== b.executionId || r.workspaceId !== b.workspaceId ||
        r.organisationId !== b.organisationId || r.checkpointId !== this.deps.checkpointHead(authority.scope,r.occurrence.namespace)) return false;
    const checked = this.deps.advance(authority);
    if ("status" in checked || !current(checked.time) || entry.record !== r ||
        conflictsWithEvidence(attempt.evidence, outcome) || conflictsWithEvidence(entry.late.get(attempt.attemptId), outcome)) return false;
    const at = new Date(checked.time).toISOString();
    publish();
    entry.resultRef = outcome.effect === "completed" ? outcome.resultRef : null;
    entry.record = {...r, revision:revision+1, status:outcome.effect === "completed" ? "succeeded" : "failed", updatedAt:at,
      attempts:[...r.attempts.slice(0,-1),{...attempt,completedAt:at,evidence:operationalEvidence(outcome)}]};
    this.traceAttempt(entry.record, receipt, entry.record.status, at);
    this.notifyWriteOutcome(entry.record);
    this.deps.activity?.(r.executionId,outcome.effect === "completed" ? "tool-succeeded" : "tool-failed",at,attempt.ordinal);
    return true;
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
    if (isJiraCreate(record.tool) && conflictsWithEvidence(entry.late.get(attempt.attemptId), evidence)) return "conflict";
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
    this.notifyWriteOutcome(entry.record);
    this.deps.activity?.(record.executionId, outcome.effect === "completed" ? "tool-succeeded" : outcome.effect === "unknown" ? "tool-outcome-unknown" : "tool-failed", at, receipt.ordinal);
    this.traceAttempt(entry.record, receipt, entry.record.status, at);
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
      const last = record.attempts.at(-1);
      if (entry.resultRef && last) this.traceAttempt(record, last, "replayed", new Date(checked.time).toISOString());
      return entry.resultRef === null ? { status: "unavailable" } :
        { status: "replay", record: structuredClone(record), resultRef: entry.resultRef };
    }
    const attempt = record.attempts.at(-1);
    if (record.status === "running" && (!attempt || !sameFence(attempt.fence, authority.fence))) {
      const abandoned = abandonRunning(record, new Date(checked.time).toISOString());
      if ("status" in abandoned) return abandoned;
      record = abandoned.record;
      entry.record = record;
      this.notifyWriteOutcome(record);
      this.deps.activity?.(record.executionId,"tool-outcome-unknown",record.updatedAt,record.attempts.length);
    }
    return {
      status: "decision", decision: this.recoveryDecision(authority.scope, record, this.budget(checked.execution)),
      record: structuredClone(record)
    };
  }

  async retainLateEvidence(scope: CheckpointScope, receipt: ToolAttemptReceipt, value: ToolOutcomeEvidence):
    ReturnType<ToolInvocationRepository["retainLateEvidence"]> {
    const entry = this.entry(scope, receipt.invocationId);
    const attempt = entry?.record.attempts.find(({ attemptId }) => attemptId === receipt.attemptId);
    if (!entry || !attempt) return "unavailable";
    if (!sameReceipt(attempt, receipt)) return "conflict";
    const evidence = operationalEvidence(value);
    const previous = entry.late.get(attempt.attemptId);
    for (const observation of [attempt.evidence, previous]) {
      if (!observation || observation.effect === "unknown") continue;
      if (evidence.effect === "unknown") return "unchanged";
      if (conflictsWithEvidence(observation, evidence)) return "conflict";
    }
    if (previous && (evidence.effect === "unknown" || (previous.effect !== "unknown" &&
        (evidence.externalRef === undefined || previous.externalRef === evidence.externalRef)))) return "unchanged";
    entry.late.set(attempt.attemptId, evidence);
    return "retained";
  }

  async findLateEvidence(scope: CheckpointScope, invocationId: string, attemptId: string): Promise<ToolOutcomeEvidence | null> {
    const evidence = this.entry(scope, invocationId)?.late.get(attemptId);
    return evidence ? structuredClone(evidence) : null;
  }

  validateCheckpoint(scope: CheckpointScope, checkpoint: ExecutionCheckpointInput):
    "invalid" | "invocation_unresolved" | "invocation_links_required" | null {
    const entries = this.executions.get(scope.executionId)?.entries;
    const linked = new Set<string>();
    for (const link of checkpoint.invocationResults ?? []) {
      const entry = entries?.get(link.invocationId);
      const result = entry?.record;
      if (result?.status !== "succeeded" || entry?.resultRef === null ||
          result.occurrence.namespace !== checkpoint.namespace || result.checkpointId !== checkpoint.parentId ||
          result.attempts.at(-1)?.attemptId !== link.attemptId) return "invalid";
      linked.add(link.invocationId);
    }
    if (this.hasUnresolved(scope.executionId, checkpoint.namespace)) return "invocation_unresolved";
    for (const { record } of entries?.values() ?? []) {
      if (record.status === "succeeded" && record.occurrence.namespace === checkpoint.namespace &&
          record.checkpointId === checkpoint.parentId && !linked.has(record.invocationId)) return "invocation_links_required";
    }
    return null;
  }

  /** Prepare every record before the execution repository commits lifecycle and ledger state together. */
  prepareTerminalClassification(executionId: string, at: string): (() => void) | "revision_exhausted" | "invocation_classification_failed" {
    const updates: { entry: Entry; record: ToolInvocationRecord }[] = [];
    for (const entry of this.executions.get(executionId)?.entries.values() ?? []) {
      if (entry.record.status !== "running") continue;
      const abandoned = abandonRunning(entry.record, at);
      if ("status" in abandoned) return abandoned.status === "revision_exhausted" ? "revision_exhausted" : "invocation_classification_failed";
      updates.push({ entry, record: abandoned.record });
    }
    return () => {
      for (const { entry, record } of updates) {
        entry.record = record;
        const last = record.attempts.at(-1);
        if (last) this.traceAttempt(record, last, record.status, at);
        this.notifyWriteOutcome(record);
        this.deps.activity?.(executionId,"tool-outcome-unknown",record.updatedAt,record.attempts.length);
      }
    };
  }

  hasUnresolved(executionId: string, namespace?: string): boolean {
    for (const { record } of this.executions.get(executionId)?.entries.values() ?? []) {
      if ((namespace === undefined || record.occurrence.namespace === namespace) &&
          (record.status === "pending" || record.status === "running" || record.status === "outcome-unknown")) return true;
    }
    return false;
  }

  private traceAttempt(record: ToolInvocationRecord, receipt: ToolAttemptReceipt, state: ToolInvocationRecord["status"] | "replayed", at: string) {
    const attempt = record.attempts.find(a => a.attemptId === receipt.attemptId);
    const durationMs = attempt?.completedAt ? Date.parse(attempt.completedAt) - Date.parse(attempt.admittedAt) : null;
    this.observe(record, state === "replayed" ? "historical-replay" : "committed", { kind: "attempt", state, durationMs, invocationId: record.invocationId,
      attemptId: receipt.attemptId, ordinal: receipt.ordinal, fence: receipt.fence.fencingToken }, at);
  }

  private supportedWrite(intent: ToolInvocationIntent) {
    return isJiraCreate(intent.tool) && intent.effect === jiraCreate.effect && intent.maxAttempts === 1 &&
      !!this.deps.registeredWrite?.(intent);
  }

  private notifyWriteOutcome(record: ToolInvocationRecord) {
    if (isJiraCreate(record.tool)) this.deps.writeOutcome?.(record);
  }

  private entry(scope: CheckpointScope, invocationId: string): Entry | undefined {
    return this.deps.execution(scope) ? this.executions.get(scope.executionId)?.entries.get(invocationId) : undefined;
  }

  private recoveryDecision(scope: CheckpointScope, record: ToolInvocationRecord, budget: ToolInvocationBudget): ToolRecoveryDecision {
    const decision = toolRecoveryDecision(record, budget);
    if (decision === "retryable" && this.deps.checkpointHead(scope, record.occurrence.namespace) !== record.checkpointId) {
      return "known_failure";
    }
    return decision;
  }

  private budget(execution: ExecutionRecord): ToolInvocationBudget {
    const account = this.executions.get(execution.id);
    return {
      logicalLimit: execution.effectiveLimits.maxToolInvocations, retryLimit: execution.effectiveLimits.maxRetries,
      logicalInvocations: account?.entries.size ?? 0, dispatchAttempts: account?.attempts ?? 0, retries: account?.retries ?? 0
    };
  }
}
