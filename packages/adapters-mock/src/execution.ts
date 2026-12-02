import { recordTrace } from "@agentcontext/ports/execution";
import { guardrailLimits, inspectJson } from "@agentcontext/domain";
import type {
  CheckpointScope, ExecutionCheckpoint, ExecutionCheckpointInput, ExecutionFence, ExecutionLease, ExecutionScope,
  ExecutionModelCall, ExecutionQueueMessage, ExecutionRecord, ExecutionTerminalOutcome,
  ModelCallAllowance, ModelCallSettlement
} from "@agentcontext/domain/execution";
import {
  GraphExecutionError, canReserveModelCall, claimExecutionRecord, executionBudgetSnapshot, executionCheckpointFormat, ExecutionCancellationPendingError,
  InvalidExecutionTransitionError, isSuccessfulExecutionAdvance, maxExecutionLeaseMs, nextExecutionRevision,
  nextFencingToken, transitionExecutionRecord
} from "@agentcontext/domain/execution";
import type { ApprovalStatus, ApprovalSuspension, ModelJson, ModelResult } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type {
  ExecutionGraphAccess, GraphPendingWrite, CheckpointMutation, CheckpointRepository, ExecutionLeaseRepository,
  ExecutionCancellationCommand, ExecutionHandler, ExecutionHandlerResult, ExecutionMutationResult,
  ExecutionBudgetMutation, ExecutionBudgetScope, ExecutionQueue, ExecutionQueueDelivery,
  ExecutionRepository, ExecutionTransitionCommand, ExecutionWriteGuard, ToolInvocationAuthority, ToolInvocationRepository
} from "@agentcontext/ports/execution";
export * from "./synthetic-jira";
export { InMemoryExecutionTraces } from "./execution-trace";
import { InMemoryToolInvocationRepository } from "./tool-invocation";
import { ExecutionJournal } from "./execution-journal";
import { observedClock } from "./observed-clock";
export { SyntheticLambdaData, syntheticLambdaMetrics } from "./lambda-data";
export { SyntheticMetricsAdapter } from "./synthetic-metrics";
export { InMemoryToolResults } from "./tool-result-store";
export { ToolConnectorDirectory, type SyntheticConnectorScope } from "./tool-connectors";
export { InMemoryAwsConnectors } from "./aws-connectors";
export { SyntheticAwsProvider, syntheticCheckoutResource } from "./aws-provider";
export { SyntheticToolOperation } from "./synthetic-tool-operation";

function copy<T>(value: T): T {
  return structuredClone(value);
}

function canonicalContent(data: unknown): string {
  return JSON.stringify(data, (_key, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : Number(left !== right)))
        : value);
}

function sameOutcome(left: ExecutionTerminalOutcome | null, right: ExecutionTerminalOutcome | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.status === "succeeded") return right.status === "succeeded" && left.summary === right.summary;
  if (left.status === "failed") return right.status === "failed" && left.code === right.code && left.message === right.message;
  return right.status === "cancelled";
}

function sameSettlement(left: ModelCallSettlement, right: ModelCallSettlement): boolean {
  return left.failure === right.failure && left.attempts.length === right.attempts.length &&
    left.attempts.every((attempt, index) => {
      const other = right.attempts[index];
      return attempt.attempt === other?.attempt && attempt.tokens === other.tokens && attempt.costUsdMicros === other.costUsdMicros;
    });
}

interface ExecutionAccounting {
  deadlineMs?: number;
  readonly calls: Map<string, ExecutionModelCall>;
  revision: number;
}

interface LeaseState {
  readonly lastToken: number;
  readonly current: ExecutionLease | null;
  readonly claimed: boolean;
}

interface CheckpointChain {
  readonly history: ExecutionCheckpoint[];
  readonly byId: Map<string, { readonly record: ExecutionCheckpoint; readonly content: string }>;
}

export class InMemoryExecutionRepository implements ExecutionRepository, ExecutionLeaseRepository, CheckpointRepository {
  private readonly invocationState: InMemoryToolInvocationRepository;
  private readonly graphScopes = new WeakMap<ExecutionGraphAccess, () => ExecutionRecord>();

  resolveToolExecution(access: ExecutionGraphAccess): ExecutionRecord {
    const resolve = this.graphScopes.get(access);
    if (!resolve) throw new GraphExecutionError("TOOL_ACCESS_DENIED");
    return resolve();
  }

  approvalSubject(scope: CheckpointScope, invocationId: string) {
    const execution = this.inCheckpointScope(scope);
    const intent = this.invocationState.approvalIntent(scope, invocationId);
    if (!execution || !intent) return null;
    return { execution: this.view(execution), invocation: intent.invocation,
      current: () => this.inCheckpointScope(scope) === execution && intent.current() };
  }

  trajectoryLedger(e: ExecutionRecord) { return this.invocationState.trajectoryLedger({ ...e, executionId: e.id }); }

  get toolInvocations(): ToolInvocationRepository { return this.invocationState; }
  private readonly executions = new Map<string, ExecutionRecord>();
  private readonly accounting = new Map<string, ExecutionAccounting>();
  private readonly journals = new Map<string,ExecutionJournal>();
  private readonly inputs = new Map<string, ModelJson>();
  private readonly staged = new Map<string, { fence: number; value: ModelJson }>();
  private readonly starts = new Map<string, string>();
  private readonly leases = new Map<string, LeaseState>();
  private readonly checkpoints = new Map<string, Map<string, CheckpointChain>>();
  private readonly waiting = new Map<string, ApprovalSuspension>();
  private readonly planned = new Map<string, number>();
  private readonly resuming = new Set<string>();
  private readonly graphWrites = new Map<string, GraphPendingWrite[]>();
  private readonly modelOutcomes = new Map<string, { fingerprint: string; result: ModelResult }>();
  private readonly clock: Clock;
  private readonly elapsedClock: Clock;

  constructor(private readonly deps: {
    traces?: import("@agentcontext/ports/execution").ExecutionTraceRepository;
    clock: Clock;
    elapsedClock?: Clock;
    ids: IdGenerator;
    generation: () => number;
    modelResult: { safeParse(value: unknown): { success: true; data: ModelResult } | { success: false } };
    checkpoint: { safeParse(value: unknown): { success: true; data: ExecutionCheckpointInput } | { success: false } };
    interrupt?(value: ModelJson): ApprovalSuspension | null;
    validSuspendedProposal?(checkpoint: ExecutionCheckpoint, execution: ExecutionRecord, invocation: import("@agentcontext/domain/execution").ToolInvocationRecord): boolean;
    approvalState?(execution: ExecutionRecord, ref: ApprovalSuspension): { status: ApprovalStatus; expiresAt: string } | null;
    confirmWriteEvidence?(e: ExecutionRecord, operation: import("@agentcontext/domain").ConsumedWriteOperation,
      outcome: import("@agentcontext/domain/execution").ToolAttemptOutcome): boolean;
    writeOutcome?(record: import("@agentcontext/domain/execution").ToolInvocationRecord): void;
    registeredWrite?: (intent: import("@agentcontext/domain/execution").ToolInvocationIntent) => boolean;
    syntheticWriteEffects?: boolean;
    validateResult?: (value: ModelJson, execution: ExecutionRecord, input: ModelJson | undefined,
      linked: (invocationId: string, attemptId: string, hash: string) => boolean) => boolean;
  }) {
    this.clock = observedClock(deps.clock);
    this.elapsedClock = deps.elapsedClock ? observedClock(deps.elapsedClock) : this.clock;
    this.invocationState = new InMemoryToolInvocationRepository({
      execution: (scope) => this.inCheckpointScope(scope),
      traceLost: scope => this.deps.traces?.markLost?.({ ...scope, id: scope.executionId }, false),
      trace: (scope, evidence, detail, at) => recordTrace(this.deps.traces, { ...scope, id: scope.executionId }, evidence, detail, at),
      activity: (id,type,at,ordinal) => this.journals.get(id)?.record(type,at,ordinal),
      checkpointHead: (scope, namespace) => this.checkpoints.get(scope.executionId)?.get(namespace)?.history.at(-1)?.id ?? null,
      advance: (authority) => this.toolAdvancement(authority),
      ...(deps.writeOutcome && { writeOutcome: deps.writeOutcome }),
      ...(deps.registeredWrite && { registeredWrite: deps.registeredWrite }),
      ...(deps.syntheticWriteEffects === true ? { syntheticWriteEffects: true } : {})
    });
  }

  private startKey(scope: Pick<ExecutionRecord,"simulationGeneration"|"organisationId"|"workspaceId"|"principalId">, key:string) {
    return JSON.stringify([scope.simulationGeneration,scope.organisationId,scope.workspaceId,scope.principalId,key]);
  }

  findStart(scope: Parameters<ExecutionRepository["findStart"]>[0], key:string, input:ModelJson|undefined, authorise?:ExecutionWriteGuard) {
    if (authorise && !authorise(this.now())) return "stale_authorisation" as const;
    const id=this.starts.get(this.startKey(scope,key));
    const row=id && this.executions.get(id);
    if(!row || scope.simulationGeneration!==this.deps.generation()) return null;
    return canonicalContent(this.inputs.get(row.id)) === canonicalContent(input) ? {existing:this.view(row)} : "input_conflict" as const;
  }

  async create(execution: ExecutionRecord, authorise?: ExecutionWriteGuard, idempotencyKey?: string, protectedInput?: ModelJson):
    ReturnType<ExecutionRepository["create"]> {
    if (execution.simulationGeneration !== this.deps.generation()) return "stale_authorisation";
    const existing=idempotencyKey===undefined ? null : this.findStart(execution,idempotencyKey,protectedInput,authorise);
    if(existing) return existing;
    if (this.executions.has(execution.id)) return "duplicate";
    if (execution.revision !== 1 || execution.status !== "queued" || execution.terminalOutcome !== null) {
      throw new Error("New executions must begin queued at revision 1");
    }
    if (authorise && !authorise(this.now())) return "stale_authorisation";
    if (protectedInput !== undefined) {
      this.inputs.set(execution.id, copy(protectedInput));
      const journal = new ExecutionJournal(execution.id,execution.simulationGeneration);
      journal.record("queued",execution.createdAt);
      this.journals.set(execution.id,journal);
    }
    this.executions.set(execution.id, copy(execution));
    recordTrace(this.deps.traces, execution, "committed", { kind: "execution", state: "queued", revision: execution.revision, workerAttempt: 0 }, execution.createdAt);
    this.accounting.set(execution.id, { calls: new Map(), revision: 0 });
    if (idempotencyKey !== undefined) this.starts.set(this.startKey(execution,idempotencyKey), execution.id);
    return "created";
  }

  async findById(executionId: string): Promise<ExecutionRecord | null> {
    const execution = this.executions.get(executionId);
    return execution ? this.view(execution) : null;
  }

  private observedRow(scope: ExecutionRecord, authorise: ExecutionWriteGuard) {
    const row = this.executions.get(scope.id);
    return row && row.workspaceId === scope.workspaceId && row.principalId === scope.principalId &&
      row.organisationId === scope.organisationId && row.simulationGeneration === scope.simulationGeneration &&
      row.simulationGeneration === this.deps.generation() && authorise(this.now()) ? row : null;
  }

  observe(scope: ExecutionRecord, after: number, authorise: ExecutionWriteGuard) {
    const row = this.observedRow(scope,authorise), journal = this.journals.get(scope.id);
    return row && journal ? {record:this.view(row),page:journal.page(after)} : null;
  }

  protectedQuestion(scope: ExecutionRecord, authorise: ExecutionWriteGuard) {
    return this.observedRow(scope,authorise) ? copy(this.inputs.get(scope.id) ?? null) : null;
  }

  protectedResult(scope: ExecutionRecord, authorise: ExecutionWriteGuard): ModelJson | null {
    const row = this.executions.get(scope.id);
    if (!row || row.status !== "succeeded" || row.workspaceId !== scope.workspaceId || row.principalId !== scope.principalId ||
        row.organisationId !== scope.organisationId || row.simulationGeneration !== scope.simulationGeneration ||
        row.simulationGeneration !== this.deps.generation() || !authorise(this.now())) return null;
    return copy(this.staged.get(row.id)?.value ?? null);
  }

  hasNonterminalExecution(ws: string) {
    return [...this.executions.values()].some(e => e.workspaceId === ws && e.simulationGeneration === this.deps.generation() && e.terminalOutcome === null);
  }

  async listByWorkspace(workspaceId: string): Promise<readonly ExecutionRecord[]> {
    return [...this.executions.values()]
      .filter((execution) => execution.workspaceId === workspaceId && execution.simulationGeneration === this.deps.generation())
      .map((execution) => this.view(execution));
  }

  async listRecoverable(simulationGeneration: number): Promise<readonly ExecutionRecord[]> {
    if (simulationGeneration !== this.deps.generation()) return [];
    const now = this.elapsedClock.now().getTime();
    return [...this.executions.values()]
      .filter((execution) => execution.simulationGeneration === simulationGeneration &&
        (execution.status === "queued" || execution.status === "running") && !this.activeLease(execution.id, now))
      .map((execution) => this.view(execution));
  }

  private nativeInterrupt(e: ExecutionRecord): ApprovalSuspension | null {
    const checkpoint = this.checkpoints.get(e.id)?.get("")?.history.at(-1);
    if (!checkpoint) return null;
    const writes = this.graphWrites.get(JSON.stringify([e.id, e.simulationGeneration, checkpoint.id]));
    const interruptions = writes?.filter(write => write.channel === "__interrupt__");
    if (!interruptions?.length) return null;
    const ref = interruptions.length === 1 && this.deps.interrupt?.(interruptions[0]!.value);
    if (!ref || ref.checkpointId !== checkpoint.id) throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
    return ref;
  }

  /** A missing or incompatible persisted link is permanent. Storage/evaluation exceptions propagate for retry. */
  inspectSuspension(execution: ExecutionRecord, ref: ApprovalSuspension) {
    const chain = this.checkpoints.get(execution.id)?.get("");
    const checkpoint = chain?.history.at(-1);
    const indexed = checkpoint && chain?.byId.get(checkpoint.id);
    if (!checkpoint || !indexed || checkpoint.id !== ref.checkpointId || indexed.record !== checkpoint ||
        checkpoint.executionId !== execution.id || checkpoint.threadId !== execution.id || checkpoint.namespace !== "" ||
        checkpoint.workspaceId !== execution.workspaceId || checkpoint.organisationId !== execution.organisationId ||
        checkpoint.simulationGeneration !== execution.simulationGeneration || checkpoint.formatVersion !== 1 ||
        canonicalContent(checkpoint.graph) !== canonicalContent(execution.compositionSnapshot.graph)) return null;
    const { id, namespace, parentId, formatVersion, graph, state, pendingWrites, invocationResults } = checkpoint;
    if (indexed.content !== canonicalContent({ id, namespace, parentId, formatVersion, graph, state, pendingWrites, invocationResults })) return null;
    try {
      if (canonicalContent(this.nativeInterrupt(execution)) !== canonicalContent(ref)) return null;
    } catch (error) {
      if (error instanceof GraphExecutionError && error.code === "INCOMPATIBLE_CHECKPOINT") return null;
      throw error;
    }
    const intent = this.invocationState.approvalIntent({ ...execution, executionId: execution.id }, ref.invocationId);
    if (!intent || !this.deps.validSuspendedProposal?.(checkpoint, execution, intent.invocation)) return null;
    return this.deps.approvalState?.(execution, ref) ?? null;
  }

  waitingApprovals() {
    const rows = [];
    const entries = this.waiting.entries();
    for (let remaining = Math.min(32, this.waiting.size); remaining > 0; remaining--) {
      const [id, ref] = entries.next().value!;
      const execution = this.executions.get(id);
      if (execution) rows.push({ execution: this.view(execution), ref: copy(ref) });
      else this.waiting.delete(id);
    }
    // Rotate a bounded batch so pending humans never starve other suspended executions.
    for (const { execution, ref } of rows) { this.waiting.delete(execution.id); this.waiting.set(execution.id, ref); }
    return rows;
  }

  hasWaitingApprovals() { return this.waiting.size > 0; }

  writeEvent(id: string, type: Extract<import("@agentcontext/domain/execution").ExecutionActivity,`write-${string}`>) {
    this.journals.get(id)?.record(type,new Date(this.now()).toISOString());
  }

  approvalEvent(row: import("@agentcontext/domain").HumanApproval, at: string) {
    const type = ({ pending: "approval-requested", approved: "approval-approved", denied: "approval-denied", expired: "approval-expired",
      invalidated: "approval-invalidated", consumed: "approval-consumed" } as const)[row.status];
    this.journals.get(row.binding.executionId)?.record(type, at);
  }

  resolveSuspension(e: ExecutionRecord, ref: ApprovalSuspension, expected: ApprovalStatus | null, authorise: (time: number) => boolean,
    failure?: Extract<ExecutionTerminalOutcome, {status:"failed"}>): ExecutionMutationResult {
    const current = this.executions.get(e.id), time = this.now();
    const registered = this.waiting.get(e.id);
    if (!current || !registered || canonicalContent(registered) !== canonicalContent(ref)) return { status: "stale" };
    const stillWaiting = () => current === this.inCheckpointScope({ ...e, executionId: e.id }) &&
      this.waiting.get(e.id) === registered && current.revision === e.revision && current.status === "waiting-human" &&
      !current.cancellationRequestedAt && !this.activeLease(e.id);
    if (!stillWaiting()) return { status: "stale" };
    const check = () => {
      const at = this.now();
      const state = this.inspectSuspension(current, ref);
      if ((state?.status ?? null) !== expected) return { status: "stale" } as const;
      if ((!state) !== (failure?.code === "INCOMPATIBLE_CHECKPOINT")) return { status: "invalid_transition" } as const;
      if (!failure && (state?.status !== "approved" || at >= Date.parse(state.expiresAt) || this.remainingDuration(current) <= 0 || !authorise(at))) {
        return { status: "stale_authorisation" } as const;
      }
      return stillWaiting() ? null : { status: "stale" } as const;
    };
    const updated = transitionExecutionRecord(current, failure ? "failed" : "queued", new Date(time).toISOString(), failure ?? null);
    const result = this.storeTransition(updated, check);
    if (result.status === "updated" && !failure) {
      this.planned.set(e.id, (this.planned.get(e.id) ?? 0) + 1);
      this.resuming.add(e.id);
    }
    return result;
  }

  async transition(command: ExecutionTransitionCommand): Promise<ExecutionMutationResult> {
    const current = this.executions.get(command.executionId);
    if (!current) return { status: "not_found" };
    if (!this.matchesGeneration(current, command)) return { status: "wrong_generation" };
    if (!command.fence) {
      if (this.waiting.has(current.id)) return { status: "invalid_transition" };
      if ((current.status !== "waiting-human" && current.status !== "waiting-tool") || command.status !== "queued" ||
          this.activeLease(current.id)) return { status: "stale_lease" };
    } else if (!this.owns(command, command.fence)) return { status: "stale_lease" };
    if (current.revision !== command.expectedRevision) return { status: "stale" };
    const lease = this.leases.get(current.id);
    const claim = command.status === "running" && lease && !lease.claimed &&
      (current.status === "queued" || current.status === "running") && command.terminalOutcome === null ? lease : undefined;
    if (command.fence && !claim && !lease?.claimed) return { status: "stale_lease" };
    const unchanged = !claim && current.status === command.status && current.updatedAt === command.occurredAt &&
      sameOutcome(current.terminalOutcome, command.terminalOutcome);
    const successfulAdvance = isSuccessfulExecutionAdvance(command.status);
    try {
      const updated = unchanged ? current : copy(claim
        ? claimExecutionRecord(current, command.occurredAt)
        : transitionExecutionRecord(current, command.status, command.occurredAt, command.terminalOutcome));
      if ((command.status === "running" || successfulAdvance || command.authorise) && !command.authorise?.()) {
        return { status: "stale_authorisation" };
      }
      if (command.status === "succeeded" && this.inputs.has(current.id) &&
          this.staged.get(current.id)?.fence !== command.fence?.fencingToken) return { status: "result_unavailable" };
      const unresolved = command.status === "succeeded" && this.invocationState.hasUnresolved(current.id);
      const finalCheck = (elapsedAt: number): ExecutionMutationResult | null => {
        if (this.executions.get(current.id) !== current) return { status: "stale" };
        if (command.fence) {
          const commitTime = this.now();
          if (!this.owns(command, command.fence, elapsedAt)) return { status: "stale_lease" };
          if (command.authorise && !command.authorise(commitTime)) return { status: "stale_authorisation" };
          if (successfulAdvance && this.remainingDuration(current, elapsedAt) <= 0) return { status: "deadline_elapsed" };
        }
        if (command.status === "waiting-human") {
          const ref = this.nativeInterrupt(current);
          const latest = this.checkpoints.get(current.id)?.get("")?.history.at(-1);
          const native = latest && this.graphWrites.has(JSON.stringify([current.id, current.simulationGeneration, latest.id]));
          if ((native || ref || command.suspension) && (!ref || !command.suspension || canonicalContent(ref) !== canonicalContent(command.suspension) ||
              !this.inspectSuspension(current, ref))) return { status: "invalid_transition" };
        }
        return unresolved ? { status: "invocation_unresolved" } : null;
      };
      if (unchanged) return finalCheck(this.elapsedClock.now().getTime()) ?? { status: "unchanged", execution: this.view(current) };
      const result = this.storeTransition(updated, finalCheck, claim, command.suspension);
      if (result.status === "updated" && command.status === "waiting-human" && command.suspension) this.waiting.set(current.id, copy(command.suspension));
      return result;
    } catch (error) {
      if (error instanceof ExecutionCancellationPendingError) {
        return { status: "cancellation_pending", execution: this.view(current) };
      }
      if (error instanceof InvalidExecutionTransitionError) return { status: "invalid_transition" };
      throw error;
    }
  }

  async rejectUnowned(command: Parameters<ExecutionRepository["rejectUnowned"]>[0],
    failure: Parameters<ExecutionRepository["rejectUnowned"]>[1]): Promise<ExecutionMutationResult> {
    const current = this.executions.get(command.executionId);
    if (!current) return { status: "not_found" };
    if (!this.matchesGeneration(current, command)) return { status: "wrong_generation" };
    if (this.activeLease(current.id)) return { status: "stale_lease" };
    if (current.revision !== command.expectedRevision) return { status: "stale" };
    if (current.status !== "queued" && current.status !== "running") return { status: "invalid_transition" };
    return this.storeTransition(current.cancellationRequestedAt === null
      ? transitionExecutionRecord(current, "failed", command.occurredAt, copy(failure))
      : transitionExecutionRecord(current, "cancelled", command.occurredAt, { status: "cancelled" }));
  }

  async requestCancellation(command: ExecutionCancellationCommand): Promise<ExecutionMutationResult> {
    const current = this.executions.get(command.executionId);
    if (!current) return { status: "not_found" };
    if (!this.matchesGeneration(current, command)) return { status: "wrong_generation" };
    if (current.revision !== command.expectedRevision) return { status: "stale" };
    if (command.authorise && !command.authorise()) return { status: "stale_authorisation" };
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") {
      return { status: "unchanged", execution: this.view(current) };
    }
    if (current.status === "running" && this.activeLease(current.id)) {
      if (command.authorise && !command.authorise(this.now())) return { status: "stale_authorisation" };
      if (current.cancellationRequestedAt !== null) return { status: "unchanged", execution: this.view(current) };
      const revision = nextExecutionRevision(current, command.requestedAt);
      const updated = { ...current, cancellationRequestedAt: command.requestedAt, updatedAt: command.requestedAt, revision };
      this.executions.set(updated.id, copy(updated));
      recordTrace(this.deps.traces, updated, "committed", { kind: "execution", state: "cancellation-requested", revision: updated.revision, workerAttempt: updated.workerAttempts }, command.requestedAt);
      this.journals.get(updated.id)?.record("cancellation-requested",command.requestedAt);
      return { status: "updated", execution: this.view(updated) };
    }

    const terminalOutcome: ExecutionTerminalOutcome = { status: "cancelled" };
    const updated = transitionExecutionRecord(current, "cancelled", command.requestedAt, terminalOutcome);
    return this.storeTransition(updated, () => command.authorise && !command.authorise(this.now())
      ? { status: "stale_authorisation" } : null);
  }

  async reserveModelCall(scope: ExecutionBudgetScope, modelCallId: string, allowance: ModelCallAllowance,
    authorise: ExecutionWriteGuard, fence: ExecutionFence): Promise<ExecutionBudgetMutation> {
    const execution = this.executions.get(scope.executionId);
    const accounting = this.accounting.get(scope.executionId);
    if (!execution || !accounting || !this.matchesGeneration(execution, scope) ||
        execution.status !== "running" || execution.cancellationRequestedAt !== null) return "unavailable";
    if (!this.owns(scope, fence) || !this.leases.get(scope.executionId)?.claimed) return "stale_lease";
    if (this.remainingDuration(execution) <= 0) return "unavailable";
    if (!authorise?.()) return "stale_authorisation";
    const { calls, revision } = accounting;
    const existing = calls.get(modelCallId);
    if (existing) {
      return existing.allowance.maxTotalTokens === allowance.maxTotalTokens &&
        existing.allowance.maxCostUsdMicros === allowance.maxCostUsdMicros ? "unchanged" : "conflict";
    }
    if (!canReserveModelCall(executionBudgetSnapshot(execution.effectiveLimits, [...calls.values()], revision), allowance)) return "insufficient";
    if (revision === Number.MAX_SAFE_INTEGER) return "revision_exhausted";
    const reservation = copy({ modelCallId, allowance, settlement: null });
    const commitTime = this.now(), elapsedAt = this.elapsedClock.now().getTime();
    if (!this.owns(scope, fence, elapsedAt)) return "stale_lease";
    if (this.remainingDuration(execution, elapsedAt) <= 0) return "unavailable";
    if (!authorise(commitTime)) return "stale_authorisation";
    calls.set(modelCallId, reservation);
    accounting.revision = revision + 1;
    recordTrace(this.deps.traces, execution, "committed", { kind: "model-reservation", modelCallId, revision: accounting.revision,
      tokens: allowance.maxTotalTokens ?? null, costUsdMicros: allowance.maxCostUsdMicros ?? null }, new Date(commitTime).toISOString());
    this.journals.get(execution.id)?.record("model-reserved",new Date(commitTime).toISOString(),calls.size);
    return "reserved";
  }

  async reconcileModelCall(scope: ExecutionBudgetScope, modelCallId: string, settlement: ModelCallSettlement): Promise<ExecutionBudgetMutation> {
    return this.settle(scope, modelCallId, settlement);
  }

  private settle(scope: ExecutionBudgetScope, modelCallId: string, settlement: ModelCallSettlement): ExecutionBudgetMutation {
    const execution = this.executions.get(scope.executionId);
    const accounting = this.accounting.get(scope.executionId);
    if (!execution || !accounting || !this.matchesGeneration(execution, scope)) return "unavailable";
    const { calls, revision } = accounting;
    const existing = calls.get(modelCallId);
    if (!existing) return "unavailable";
    const valid = (value: number | null) => value === null || (Number.isSafeInteger(value) && value >= 0);
    if (settlement.attempts.some(({ attempt, tokens, costUsdMicros }, index) =>
      attempt !== index + 1 || !valid(tokens) || !valid(costUsdMicros))) return "invalid";
    if (existing.settlement) return sameSettlement(existing.settlement, settlement) ? "unchanged" : "conflict";
    if (revision === Number.MAX_SAFE_INTEGER) return "revision_exhausted";
    calls.set(modelCallId, copy({ ...existing, settlement }));
    accounting.revision = revision + 1;
    const settledAt = new Date(this.now()).toISOString();
    recordTrace(this.deps.traces, execution, "committed", { kind: "model-settlement", modelCallId, revision: accounting.revision,
      failure: settlement.failure, attempts: settlement.attempts.length }, settledAt);
    this.journals.get(execution.id)?.record("model-settled",settledAt,[...calls.keys()].indexOf(modelCallId)+1);
    return "reconciled";
  }

  async hasUnsettledModelCalls(scope: ExecutionScope): Promise<boolean> {
    const execution = this.executions.get(scope.executionId);
    const account = this.accounting.get(scope.executionId);
    return !!execution && !!account && this.matchesGeneration(execution, scope) &&
      [...account.calls.values()].some((call) => call.settlement === null);
  }

  async acquireLease(scope: ExecutionScope, workerId: string, durationMs: number, authorise: ExecutionWriteGuard):
    ReturnType<ExecutionLeaseRepository["acquireLease"]> {
    const current = this.executions.get(scope.executionId);
    const now = this.elapsedClock.now().getTime();
    const expiry = this.expiry(now, durationMs);
    if (!current || !this.matchesGeneration(current, scope) || expiry === null || !workerId || workerId.length > 128 ||
        (current.status !== "queued" && current.status !== "running")) return { status: "unavailable" };
    if (this.activeLease(current.id, now)) return { status: "busy" };
    if (!authorise?.()) return { status: "stale_authorisation" };
    const fencingToken = nextFencingToken(this.leases.get(current.id)?.lastToken ?? 0);
    if (fencingToken === null) return { status: "fence_exhausted" };
    const timestamp = new Date(now).toISOString();
    const lease = {
      executionId: scope.executionId, simulationGeneration: scope.simulationGeneration,
      workerId, leaseId: this.deps.ids.next("execution-lease"), fencingToken,
      acquiredAt: timestamp, renewedAt: timestamp, expiresAt: expiry
    };
    this.leases.set(current.id, { lastToken: fencingToken, current: lease, claimed: false });
    recordTrace(this.deps.traces, current, "committed", { kind: "lease", state: "acquired", workerId, leaseId: lease.leaseId, fence: fencingToken });
    return { status: "acquired", lease: copy(lease) };
  }

  async renewLease(fence: ExecutionFence, durationMs: number): Promise<ExecutionLease | null> {
    const now = this.elapsedClock.now().getTime();
    const expiry = this.expiry(now, durationMs);
    const current = this.executions.get(fence.executionId);
    if (expiry === null || !current || current.status !== "running" || !this.leases.get(fence.executionId)?.claimed ||
        !this.owns(fence, fence, now)) return null;
    const lease = this.activeLease(fence.executionId, now);
    if (!lease) return null;
    const renewed = { ...lease, renewedAt: new Date(now).toISOString(), expiresAt: expiry };
    this.leases.set(fence.executionId, { lastToken: fence.fencingToken, current: renewed, claimed: true });
    return copy(renewed);
  }

  async releaseLease(fence: ExecutionFence): Promise<boolean> {
    if (!this.owns(fence, fence)) return false;
    this.leases.set(fence.executionId, { lastToken: fence.fencingToken, current: null, claimed: false });
    const row = this.executions.get(fence.executionId)!;
    recordTrace(this.deps.traces, row, "committed", { kind: "lease", state: "released", workerId: fence.workerId, leaseId: fence.leaseId, fence: fence.fencingToken });
    return true;
  }

  async isLeaseCurrent(fence: ExecutionFence): Promise<boolean> {
    return this.owns(fence, fence);
  }

  async persistCheckpoint(scope: CheckpointScope, input: ExecutionCheckpointInput, fence: ExecutionFence,
    authorise: ExecutionWriteGuard): Promise<CheckpointMutation> {
    const execution = this.inCheckpointScope(scope);
    if (!execution || execution.status !== "running" || execution.cancellationRequestedAt !== null ||
        this.remainingDuration(execution) <= 0) return "unavailable";
    if (!this.owns(scope, fence) || !this.leases.get(scope.executionId)?.claimed) return "stale_lease";
    if (!authorise?.()) return "stale_authorisation";
    const parsed = this.deps.checkpoint.safeParse(input);
    if (!parsed.success) return "invalid";
    const data = parsed.data;
    const reject = (reason: "conflict" | "incompatible" | "stale_lease") => {
      recordTrace(this.deps.traces, execution, "diagnostic", { kind: "checkpoint-rejection", checkpointId: data.id, fence: fence.fencingToken, reason });
      return reason;
    };
    const graph = execution.compositionSnapshot.graph;
    if (data.graph.id !== graph.id || data.graph.version !== graph.version) return reject("incompatible");
    const namespaces = this.checkpoints.get(execution.id) ?? new Map<string, CheckpointChain>();
    const chain: CheckpointChain = namespaces.get(data.namespace) ?? { history: [], byId: new Map() };
    const content = canonicalContent(data);
    const existing = chain.byId.get(data.id);
    if (existing) return existing.content === content ? "unchanged" : reject("conflict");
    if (data.parentId !== (chain.history.at(-1)?.id ?? null)) return reject("conflict");
    const ledgerRejection = this.invocationState.validateCheckpoint(scope, data);
    if (ledgerRejection) return ledgerRejection;
    const sequence = nextFencingToken(chain.history.length);
    if (sequence === null) return "sequence_exhausted";
    const contentRecord = copy(data);
    const commitTime = this.now(), elapsedAt = this.elapsedClock.now().getTime();
    if (!this.owns(scope, fence, elapsedAt)) return reject("stale_lease");
    if (this.remainingDuration(execution, elapsedAt) <= 0) return "unavailable";
    if (!authorise(commitTime)) return "stale_authorisation";
    const record: ExecutionCheckpoint = {
      ...contentRecord, executionId: execution.id, organisationId: execution.organisationId, workspaceId: execution.workspaceId,
      simulationGeneration: execution.simulationGeneration, sequence, threadId: execution.id, createdAt: new Date(commitTime).toISOString(),
      leaseId: fence.leaseId, workerId: fence.workerId, fencingToken: fence.fencingToken
    };
    chain.history.push(record);
    chain.byId.set(data.id, { content, record });
    namespaces.set(data.namespace, chain);
    this.checkpoints.set(execution.id, namespaces);
    recordTrace(this.deps.traces, execution, "committed", { kind: "checkpoint", checkpointId: record.id, parentId: record.parentId, namespace: record.namespace,
      ordinal: sequence, format: record.formatVersion, fence: fence.fencingToken }, record.createdAt);
    this.journals.get(execution.id)?.record("checkpoint",record.createdAt,sequence);
    return "persisted";
  }

  async findCheckpoint(scope: CheckpointScope, namespace: string, id: string): Promise<ExecutionCheckpoint | null> {
    const entry = this.inCheckpointScope(scope) && this.checkpoints.get(scope.executionId)?.get(namespace)?.byId.get(id);
    return entry ? copy(entry.record) : null;
  }

  async latestCheckpoint(scope: CheckpointScope, namespace: string): Promise<ExecutionCheckpoint | null> {
    if (!this.inCheckpointScope(scope)) return null;
    const checkpoint = this.checkpoints.get(scope.executionId)?.get(namespace)?.history.at(-1);
    return checkpoint?.formatVersion === executionCheckpointFormat ? copy(checkpoint) : null;
  }

  async listCheckpoints(scope: CheckpointScope, namespace: string): Promise<readonly ExecutionCheckpoint[]> {
    return this.inCheckpointScope(scope) ? copy(this.checkpoints.get(scope.executionId)?.get(namespace)?.history ?? []) : [];
  }

  /** Capabilities hold a proof and fence, never cached authorisation. All mutations below are synchronous. */
  graphAccess(authority: ToolInvocationAuthority): ExecutionGraphAccess {
    const { scope } = authority;
    const check = () => {
      const admission = this.toolAdvancement(authority);
      if ("execution" in admission && admission.execution) return admission;
      throw new GraphExecutionError(admission.status === "stale_authorisation" ? "AUTHORIZATION_REVOKED" :
        admission.status === "stale_lease" ? "EXECUTION_LEASE_LOST" : "EXECUTION_TIMEOUT");
    };
    const chain = () => this.checkpoints.get(scope.executionId)?.get("");
    const key = (id: string) => JSON.stringify([scope.executionId, scope.simulationGeneration, id]);
    const access: ExecutionGraphAccess = {
      check: () => { check(); },
      plannedResumes: () => this.planned.get(check().execution.id) ?? 0,
      suspension: () => this.nativeInterrupt(check().execution),
      protectedInput: () => copy(this.inputs.get(check().execution.id) ?? null),
      stageResult: value => {
        const { execution } = check();
        const prior = this.staged.get(execution.id);
        const linked = (id: string, attempt: string, hash: string) => {
          const parent = this.invocationState.resultCheckpoint(scope, id, "tool:" + attempt, hash);
          return !!parent && !!chain()?.history.some(cp => cp.parentId === parent &&
              cp.invocationResults?.some(link => link.invocationId === id && link.attemptId === attempt));
        };
        if (!this.inputs.has(execution.id) || !this.deps.validateResult?.(value, execution, this.inputs.get(execution.id), linked) || (prior && canonicalContent(prior.value) !== canonicalContent(value))) {
          throw new GraphExecutionError("INVALID_GRAPH_STATE");
        }
        const staged = { fence: authority.fence.fencingToken, value: copy(value) };
        check();
        this.staged.set(execution.id, staged);
        recordTrace(this.deps.traces, execution, "committed", { kind: "result", stage: "staged", fence: staged.fence });
      },
      timeAllowance: () => {
        const { execution, elapsedAt } = check();
        const deadlineMs = this.accounting.get(execution.id)!.deadlineMs!;
        return { deadlineMs, remainingMs: deadlineMs - elapsedAt };
      },
      checkAdmission: (receipt, key, tool, resource, hash) => {
        const { time } = check();
        const start = this.invocationState.admissionStart(authority, receipt, key, tool, resource, hash);
        if (start === null) throw new GraphExecutionError("INVALID_TOOL_RESPONSE");
        return { firstAdmissionMs: start, nowMs: time };
      },
      reconcileWrite: (operation, revision, outcome, current, publish) => {
        const { binding } = operation;
        const {execution} = check();
        const ref = this.nativeInterrupt(execution);
        if (!ref || ref.invocationId !== binding.invocationId || ref.approvalId !== binding.approvalId ||
            this.inspectSuspension(execution,ref)?.status !== "consumed" || !this.deps.confirmWriteEvidence?.(execution,operation,outcome)) return false;
        return this.invocationState.reconcileWrite(authority,operation,revision,outcome,current,publish);
      },
      checkResult: (id, ref, result) => {
        check();
        if (!this.invocationState.canReadResult(scope, id, ref, result)) throw new GraphExecutionError("INVALID_TOOL_RESPONSE");
      },
      budget: () => this.view(check().execution).budget,
      checkpoints: () => { check(); return copy(chain()?.history ?? []); },
      checkpoint: (id) => {
        check();
        return copy(id === undefined ? chain()?.history.at(-1) ?? null : chain()?.byId.get(id)?.record ?? null);
      },
      pending: (id) => { check(); return copy(this.graphWrites.get(key(id)) ?? []); },
      putPending: (id, writes) => {
        const { execution } = check();
        const history = chain();
        if (!history?.byId.has(id) || writes.length > 256 ||
            inspectJson(writes, guardrailLimits.checkpointBytes, { credentialKeys: true }) !== "allow") {
          throw new GraphExecutionError("CHECKPOINT_PERSISTENCE_FAILED");
        }
        const prior = this.graphWrites.get(key(id)) ?? [];
        const staged = [...prior];
        for (const write of writes) {
          if (!Number.isSafeInteger(write.index) || write.index < -4 || write.index >= 256 ||
              !write.taskId || write.taskId.length > 128 || write.taskPath.length > 512 || !write.channel || write.channel.length > 256) {
            throw new GraphExecutionError("CHECKPOINT_PERSISTENCE_FAILED");
          }
          const index = staged.findIndex((row) => row.taskId === write.taskId && row.index === write.index);
          if (index >= 0 && canonicalContent(staged[index]) === canonicalContent(write)) continue;
          if (history.history.at(-1)?.id !== id || (index >= 0 && write.index >= 0)) {
            throw new GraphExecutionError("CHECKPOINT_PERSISTENCE_FAILED");
          }
          if (index >= 0) staged[index] = copy(write);
          else staged.push(copy(write));
        }
        if (staged.length > 256 || !this.deps.checkpoint.safeParse({
          id, namespace: "", parentId: null, formatVersion: 1, graph: execution.compositionSnapshot.graph,
          state: staged, pendingWrites: []
        }).success) throw new GraphExecutionError("CHECKPOINT_PERSISTENCE_FAILED");
        check();
        this.graphWrites.set(key(id), staged);
      },
      checkpointRestored: id => {
        const record = chain()?.byId.get(id)?.record;
        if (record) recordTrace(this.deps.traces, { ...scope, id: scope.executionId }, "historical-replay",
          { kind: "checkpoint-read", checkpointId: record.id, ordinal: record.sequence, fence: authority.fence.fencingToken });
      },
      traceLost: () => this.deps.traces?.markLost?.({ ...scope, id: scope.executionId }, false),
      traceModel: (evidence, detail, at) => recordTrace(this.deps.traces, { ...scope, id: scope.executionId }, evidence, detail, at),
      modelOutcome: (id, fingerprint) => {
        check();
        const stored = this.modelOutcomes.get(key(id));
        if (stored && stored.fingerprint !== fingerprint) throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        if (!stored && this.accounting.get(scope.executionId)?.calls.has(id)) throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        if (stored) recordTrace(this.deps.traces, { ...scope, id: scope.executionId }, "historical-replay", { kind: "model-replay", modelCallId: id, fingerprint });
        return copy(stored?.result ?? null);
      },
      completeModel: (id, fingerprint, input) => {
        const { execution } = check();
        const decoded = this.deps.modelResult.safeParse(input);
        if (!decoded.success) throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        const result = decoded.data;
        if (!this.deps.checkpoint.safeParse({ id, namespace: "", parentId: null, formatVersion: 1,
          graph: execution.compositionSnapshot.graph, state: result, pendingWrites: [] }).success) {
          throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        }
        const meta = result.metadata;
        const pinned = execution.compositionSnapshot;
        if (!/^[0-9a-f]{64}$/u.test(fingerprint) || !meta || meta.modelCallId !== id || meta.executionId !== execution.id ||
            meta.workspaceId !== scope.workspaceId || meta.organisationId !== scope.organisationId ||
            meta.agentProfileId !== execution.agentProfileId || meta.agentProfileVersionId !== pinned.agentProfileVersionId ||
            meta.agentProfileVersion !== pinned.agentProfileVersion || meta.providerId !== pinned.modelConfiguration.providerId ||
            meta.modelId !== pinned.modelConfiguration.modelId) throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        const stored = this.modelOutcomes.get(key(id));
        const entry = copy({ fingerprint, result });
        if (stored) {
          if (canonicalContent(stored) !== canonicalContent(entry)) throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
          return;
        }
        // A settled accounting row by itself cannot authenticate a newly supplied response.
        const reservation = this.accounting.get(execution.id)?.calls.get(id);
        if (!reservation || reservation.settlement) throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        const settlement = {
          failure: result.outcome.kind === "failure" ? result.outcome.code : null,
          attempts: result.attempts.map(({ attempt, usage }) => ({
            attempt, tokens: usage?.totalTokens ?? null, costUsdMicros: usage?.costUsdMicros ?? null
          }))
        };
        check();
        if (this.settle(scope, id, settlement) !== "reconciled") throw new GraphExecutionError("MODEL_OUTCOME_UNAVAILABLE");
        this.modelOutcomes.set(key(id), entry);
        recordTrace(this.deps.traces, execution, "committed", { kind: "model-result", modelCallId: id, fingerprint,
          accountingRevision: this.accounting.get(execution.id)!.revision, usageComplete: result.usageComplete });
      }
    };
    this.graphScopes.set(access, () => this.view(check().execution));
    return Object.freeze(access);
  }

  private storeTransition(updated: ExecutionRecord, finalCheck?: (elapsedAt: number) => ExecutionMutationResult | null,
    claim?: LeaseState, suspension?: ApprovalSuspension): ExecutionMutationResult {
    const terminalise = updated.status === "failed" || updated.status === "cancelled"
      ? this.invocationState.prepareTerminalClassification(updated.id, updated.updatedAt) : undefined;
    const elapsedAt = this.elapsedClock.now().getTime();
    const denied = finalCheck?.(elapsedAt);
    if (denied) return denied;
    if (typeof terminalise === "string") return { status: terminalise };
    terminalise?.();
    if (claim) {
      // The first claim starts one elapsed budget shared by renewals, suspensions and recovery.
      const accounting = this.accounting.get(updated.id)!;
      accounting.deadlineMs ??= elapsedAt + updated.effectiveLimits.maxDurationMs;
      this.leases.set(updated.id, { ...claim, claimed: true });
    }
    this.executions.set(updated.id, updated);
    const approval = suspension ?? this.waiting.get(updated.id);
    const wasWaiting = this.waiting.delete(updated.id);
    const resumed = claim && this.resuming.delete(updated.id);
    const state = resumed ? "resumed" : wasWaiting && updated.status === "queued" ? "resume-queued" :
      claim && updated.workerAttempts > 1 ? "recovered" : updated.status;
    const lease = this.leases.get(updated.id)?.current;
    recordTrace(this.deps.traces, updated, "committed", { kind: "execution", state, workerAttempt: updated.workerAttempts, revision: updated.revision,
      ...(approval && { approvalId: approval.approvalId }), ...(lease && { fence: lease.fencingToken }), ...(updated.terminalOutcome?.status === "failed" && { failure: updated.terminalOutcome.code }) }, updated.updatedAt);
    this.journals.get(updated.id)?.record(state, updated.updatedAt);
    if (updated.status !== "running" && updated.status !== "queued") {
      const lease = this.leases.get(updated.id);
      if (lease) {
        this.leases.set(updated.id, { lastToken: lease.lastToken, current: null, claimed: false });
        if (lease.current) recordTrace(this.deps.traces, updated, "committed", { kind: "lease", state: "released", workerId: lease.current.workerId,
          leaseId: lease.current.leaseId, fence: lease.lastToken }, updated.updatedAt);
      }
    }
    return { status: "updated", execution: this.view(updated) };
  }

  private now(): number {
    return this.clock.now().getTime();
  }

  private expiry(now: number, duration: number): string | null {
    const expiry = new Date(now + duration);
    return Number.isSafeInteger(duration) && duration > 0 && duration <= maxExecutionLeaseMs &&
      Number.isFinite(expiry.getTime()) ? expiry.toISOString() : null;
  }

  private activeLease(id: string, now = this.elapsedClock.now().getTime()): ExecutionLease | null {
    const lease = this.leases.get(id)?.current;
    return lease && now < Date.parse(lease.expiresAt) ? lease : null;
  }

  private owns(scope: ExecutionScope, fence: ExecutionFence | undefined, now = this.elapsedClock.now().getTime()): boolean {
    const lease = this.activeLease(scope.executionId, now);
    return !!fence && !!lease && scope.simulationGeneration === this.deps.generation() &&
      lease.simulationGeneration === scope.simulationGeneration && fence.simulationGeneration === scope.simulationGeneration &&
      fence.executionId === scope.executionId && fence.leaseId === lease.leaseId &&
      fence.workerId === lease.workerId && fence.fencingToken === lease.fencingToken;
  }

  private matchesGeneration(execution: ExecutionRecord, scope: { simulationGeneration: number }): boolean {
    return execution.simulationGeneration === scope.simulationGeneration && scope.simulationGeneration === this.deps.generation();
  }

  private inCheckpointScope(scope: CheckpointScope): ExecutionRecord | null {
    const execution = this.executions.get(scope.executionId);
    return execution && this.matchesGeneration(execution, scope) && execution.organisationId === scope.organisationId &&
      execution.workspaceId === scope.workspaceId ? execution : null;
  }

  remainingDuration(execution: ExecutionRecord, elapsedAt = this.elapsedClock.now().getTime()): number {
    const deadline = this.accounting.get(execution.id)?.deadlineMs;
    const remaining = (deadline ?? NaN) - elapsedAt;
    return Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
  }

  private toolAdvancement(authority: ToolInvocationAuthority) {
    const { scope, fence, authorise } = authority;
    const execution = this.inCheckpointScope(scope);
    if (!execution || execution.status !== "running" || execution.cancellationRequestedAt !== null) {
      return { status: "unavailable" } as const;
    }
    if (!authorise?.()) return { status: "stale_authorisation" } as const;
    const time = this.now(), elapsedAt = this.elapsedClock.now().getTime();
    if (!this.owns(scope, fence, elapsedAt) || !this.leases.get(scope.executionId)?.claimed) {
      recordTrace(this.deps.traces, execution, "diagnostic", { kind: "stale-worker", workerId: fence.workerId, fence: fence.fencingToken });
      return { status: "stale_lease" } as const;
    }
    if (this.remainingDuration(execution, elapsedAt) <= 0) return { status: "unavailable" } as const;
    if (!authorise(time)) return { status: "stale_authorisation" } as const;
    return { execution, time, elapsedAt };
  }

  private view(execution: ExecutionRecord): ExecutionRecord {
    const accounting = this.accounting.get(execution.id);
    return copy({ ...execution, budget: executionBudgetSnapshot(execution.effectiveLimits,
      accounting ? [...accounting.calls.values()] : [], accounting?.revision ?? 0) });
  }
}

interface QueuedDelivery {
  readonly message: ExecutionQueueMessage;
  readonly attempt: number;
}

export class InMemoryExecutionQueue implements ExecutionQueue {
  private readonly pending: QueuedDelivery[] = [];
  private readonly inFlight = new Map<string, QueuedDelivery>();
  private nextDeliveryId = 0;
  private failNextEnqueueRequest = false;

  failNextEnqueue(): void {
    this.failNextEnqueueRequest = true;
  }

  async enqueue(message: ExecutionQueueMessage): Promise<void> {
    if (this.failNextEnqueueRequest) {
      this.failNextEnqueueRequest = false;
      throw new Error("Simulated execution queue publication failure");
    }
    this.pending.push({ message: copy(message), attempt: 1 });
  }

  async receive(): Promise<ExecutionQueueDelivery | null> {
    const queued = this.pending.shift();
    if (!queued) return null;
    this.nextDeliveryId += 1;
    const deliveryId = `execution-delivery-${String(this.nextDeliveryId).padStart(6, "0")}`;
    this.inFlight.set(deliveryId, queued);
    return { deliveryId, message: copy(queued.message), attempt: queued.attempt };
  }

  async acknowledge(deliveryId: string): Promise<void> {
    if (!this.inFlight.delete(deliveryId)) throw new Error("Execution queue delivery is not in flight");
  }

  async retry(deliveryId: string): Promise<void> {
    const delivery = this.inFlight.get(deliveryId);
    if (!delivery) throw new Error("Execution queue delivery is not in flight");
    this.inFlight.delete(deliveryId);
    this.pending.push({ message: copy(delivery.message), attempt: delivery.attempt + 1 });
  }

  async simulateDuplicate(message: ExecutionQueueMessage): Promise<void> {
    this.pending.push({ message: copy(message), attempt: 1 });
  }

  pendingCount(): number {
    return this.pending.length;
  }
}

export type ScriptedExecutionPlan =
  | ExecutionHandlerResult
  | "timeout"
  | "wait-for-cancellation"
  | ExecutionHandler["execute"];

export class ScriptedExecutionHandler implements ExecutionHandler {
  private readonly invocationCounts = new Map<string, number>();

  constructor(private readonly plans: ReadonlyMap<string, ScriptedExecutionPlan> = new Map(),
    private readonly selectReplay?: (input: Parameters<ExecutionHandler["execute"]>[0]) => ExecutionHandler | undefined) {}

  async execute(input: Parameters<ExecutionHandler["execute"]>[0]): Promise<ExecutionHandlerResult> {
    const executionId = input.execution.id;
    this.invocationCounts.set(executionId, (this.invocationCounts.get(executionId) ?? 0) + 1);
    const plan = this.plans.get(executionId) ?? this.selectReplay?.(input)?.execute ?? { status: "succeeded", summary: "Simulated execution completed." };
    if (typeof plan === "function") return plan(input);
    if (plan === "timeout") return new Promise<ExecutionHandlerResult>(() => {});
    if (plan === "wait-for-cancellation") {
      return new Promise<ExecutionHandlerResult>((resolve) => {
        if (input.signal.aborted) {
          resolve({ status: "cancelled" });
          return;
        }
        input.signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
      });
    }
    return copy(plan);
  }

  invocationCount(executionId: string): number {
    return this.invocationCounts.get(executionId) ?? 0;
  }
}
