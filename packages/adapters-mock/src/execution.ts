import type {
  ExecutionModelCall, ExecutionQueueMessage, ExecutionRecord, ExecutionTerminalOutcome,
  ModelCallAllowance, ModelCallSettlement
} from "@agentcontext/domain/execution";
import {
  canReserveModelCall, executionBudgetSnapshot, ExecutionCancellationPendingError,
  InvalidExecutionTransitionError, nextExecutionRevision, transitionExecutionRecord
} from "@agentcontext/domain/execution";
import type {
  ExecutionCancellationCommand, ExecutionHandler, ExecutionHandlerResult, ExecutionMutationResult,
  ExecutionBudgetMutation, ExecutionBudgetScope, ExecutionQueue, ExecutionQueueDelivery,
  ExecutionRepository, ExecutionTransitionCommand, ExecutionWriteGuard
} from "@agentcontext/ports/execution";

function copy<T>(value: T): T {
  return structuredClone(value);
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
  readonly calls: Map<string, ExecutionModelCall>;
  revision: number;
}

export class InMemoryExecutionRepository implements ExecutionRepository {
  private readonly executions = new Map<string, ExecutionRecord>();
  private readonly accounting = new Map<string, ExecutionAccounting>();
  private readonly starts = new Map<string, string>();

  async create(execution: ExecutionRecord, authorise?: ExecutionWriteGuard, idempotencyKey?: string):
    ReturnType<ExecutionRepository["create"]> {
    if (authorise && !authorise()) return "stale_authorisation";
    const key = idempotencyKey === undefined ? undefined :
      JSON.stringify([execution.simulationGeneration, execution.organisationId, execution.workspaceId, execution.principalId, idempotencyKey]);
    const existingId = key === undefined ? undefined : this.starts.get(key);
    const existing = existingId === undefined ? undefined : this.executions.get(existingId);
    if (existing) return { existing: this.view(existing) };
    if (this.executions.has(execution.id)) return "duplicate";
    if (execution.revision !== 1 || execution.status !== "queued" || execution.terminalOutcome !== null) {
      throw new Error("New executions must begin queued at revision 1");
    }
    this.executions.set(execution.id, copy(execution));
    this.accounting.set(execution.id, { calls: new Map(), revision: 0 });
    if (key !== undefined) this.starts.set(key, execution.id);
    return "created";
  }

  async findById(executionId: string): Promise<ExecutionRecord | null> {
    const execution = this.executions.get(executionId);
    return execution ? this.view(execution) : null;
  }

  async listByWorkspace(workspaceId: string): Promise<readonly ExecutionRecord[]> {
    return [...this.executions.values()]
      .filter((execution) => execution.workspaceId === workspaceId)
      .map((execution) => this.view(execution));
  }

  async listRecoverableQueued(simulationGeneration: number): Promise<readonly ExecutionRecord[]> {
    return [...this.executions.values()]
      .filter((execution) => execution.simulationGeneration === simulationGeneration && execution.status === "queued")
      .map((execution) => this.view(execution));
  }

  async transition(command: ExecutionTransitionCommand): Promise<ExecutionMutationResult> {
    const current = this.executions.get(command.executionId);
    if (!current) return { status: "not_found" };
    if (current.simulationGeneration !== command.simulationGeneration) return { status: "wrong_generation" };
    if (current.revision !== command.expectedRevision) return { status: "stale" };
    if (command.authorise && !command.authorise()) return { status: "stale_authorisation" };
    if (current.status === command.status && current.updatedAt === command.occurredAt &&
        sameOutcome(current.terminalOutcome, command.terminalOutcome)) {
      return { status: "unchanged", execution: this.view(current) };
    }
    try {
      const updated = transitionExecutionRecord(current, command.status, command.occurredAt, command.terminalOutcome);
      this.executions.set(updated.id, copy(updated));
      return { status: "updated", execution: this.view(updated) };
    } catch (error) {
      if (error instanceof ExecutionCancellationPendingError) {
        return { status: "cancellation_pending", execution: this.view(current) };
      }
      if (error instanceof InvalidExecutionTransitionError) return { status: "invalid_transition" };
      throw error;
    }
  }

  async requestCancellation(command: ExecutionCancellationCommand): Promise<ExecutionMutationResult> {
    const current = this.executions.get(command.executionId);
    if (!current) return { status: "not_found" };
    if (current.simulationGeneration !== command.simulationGeneration) return { status: "wrong_generation" };
    if (current.revision !== command.expectedRevision) return { status: "stale" };
    if (command.authorise && !command.authorise()) return { status: "stale_authorisation" };
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") {
      return { status: "unchanged", execution: this.view(current) };
    }
    if (current.status === "running") {
      if (current.cancellationRequestedAt !== null) return { status: "unchanged", execution: this.view(current) };
      const revision = nextExecutionRevision(current, command.requestedAt);
      const updated = { ...current, cancellationRequestedAt: command.requestedAt, updatedAt: command.requestedAt, revision };
      this.executions.set(updated.id, copy(updated));
      return { status: "updated", execution: this.view(updated) };
    }

    const terminalOutcome: ExecutionTerminalOutcome = { status: "cancelled" };
    const updated = transitionExecutionRecord(current, "cancelled", command.requestedAt, terminalOutcome);
    this.executions.set(updated.id, copy(updated));
    return { status: "updated", execution: this.view(updated) };
  }

  async reserveModelCall(scope: ExecutionBudgetScope, modelCallId: string, allowance: ModelCallAllowance,
    authorise: ExecutionWriteGuard): Promise<ExecutionBudgetMutation> {
    const execution = this.executions.get(scope.executionId);
    const accounting = this.accounting.get(scope.executionId);
    if (!execution || !accounting || execution.simulationGeneration !== scope.simulationGeneration ||
        execution.status !== "running" || execution.cancellationRequestedAt !== null) return "unavailable";
    if (!authorise?.()) return "stale_authorisation";
    const { calls, revision } = accounting;
    const existing = calls.get(modelCallId);
    if (existing) {
      return existing.allowance.maxTotalTokens === allowance.maxTotalTokens &&
        existing.allowance.maxCostUsdMicros === allowance.maxCostUsdMicros ? "unchanged" : "conflict";
    }
    if (!canReserveModelCall(executionBudgetSnapshot(execution.effectiveLimits, [...calls.values()], revision), allowance)) return "insufficient";
    if (revision === Number.MAX_SAFE_INTEGER) return "revision_exhausted";
    calls.set(modelCallId, copy({ modelCallId, allowance, settlement: null }));
    accounting.revision = revision + 1;
    return "reserved";
  }

  async reconcileModelCall(scope: ExecutionBudgetScope, modelCallId: string, settlement: ModelCallSettlement): Promise<ExecutionBudgetMutation> {
    const execution = this.executions.get(scope.executionId);
    const accounting = this.accounting.get(scope.executionId);
    if (!execution || !accounting || execution.simulationGeneration !== scope.simulationGeneration) return "unavailable";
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
    return "reconciled";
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

  constructor(private readonly plans: ReadonlyMap<string, ScriptedExecutionPlan> = new Map()) {}

  async execute(input: Parameters<ExecutionHandler["execute"]>[0]): Promise<ExecutionHandlerResult> {
    const executionId = input.execution.id;
    this.invocationCounts.set(executionId, (this.invocationCounts.get(executionId) ?? 0) + 1);
    const plan = this.plans.get(executionId) ?? { status: "succeeded", summary: "Simulated execution completed." };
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
