import type {
  ExecutionQueueMessage, ExecutionRecord, ExecutionTerminalOutcome
} from "@agentcontext/domain/execution";
import {
  ExecutionCancellationPendingError, InvalidExecutionTransitionError, transitionExecutionRecord
} from "@agentcontext/domain/execution";
import type {
  ExecutionCancellationCommand, ExecutionHandler, ExecutionHandlerResult, ExecutionMutationResult,
  ExecutionQueue, ExecutionQueueDelivery, ExecutionRepository, ExecutionTransitionCommand
} from "@agentcontext/ports/execution";

function copy<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryExecutionRepository implements ExecutionRepository {
  private readonly executions = new Map<string, ExecutionRecord>();

  async create(execution: ExecutionRecord): Promise<"created" | "duplicate"> {
    if (this.executions.has(execution.id)) return "duplicate";
    if (execution.revision !== 1 || execution.status !== "queued" || execution.terminalOutcome !== null) {
      throw new Error("New executions must begin queued at revision 1");
    }
    this.executions.set(execution.id, copy(execution));
    return "created";
  }

  async findById(executionId: string): Promise<ExecutionRecord | null> {
    const execution = this.executions.get(executionId);
    return execution ? copy(execution) : null;
  }

  async listByWorkspace(workspaceId: string): Promise<readonly ExecutionRecord[]> {
    return [...this.executions.values()]
      .filter((execution) => execution.workspaceId === workspaceId)
      .map(copy);
  }

  async listRecoverableQueued(simulationGeneration: number): Promise<readonly ExecutionRecord[]> {
    return [...this.executions.values()]
      .filter((execution) => execution.simulationGeneration === simulationGeneration && execution.status === "queued")
      .map(copy);
  }

  async transition(command: ExecutionTransitionCommand): Promise<ExecutionMutationResult> {
    const current = this.executions.get(command.executionId);
    if (!current) return { status: "not_found" };
    if (current.simulationGeneration !== command.simulationGeneration) return { status: "wrong_generation" };
    if (current.revision !== command.expectedRevision) return { status: "stale" };
    try {
      const updated = transitionExecutionRecord(current, command.status, command.occurredAt, command.terminalOutcome);
      this.executions.set(updated.id, copy(updated));
      return { status: "updated", execution: copy(updated) };
    } catch (error) {
      if (error instanceof ExecutionCancellationPendingError) {
        return { status: "cancellation_pending", execution: copy(current) };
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
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") {
      return { status: "unchanged", execution: copy(current) };
    }
    if (!Number.isFinite(Date.parse(command.requestedAt))) throw new Error("Invalid cancellation timestamp");

    if (current.status === "running") {
      if (current.cancellationRequestedAt !== null) return { status: "unchanged", execution: copy(current) };
      const updated = { ...current, cancellationRequestedAt: command.requestedAt, revision: current.revision + 1 };
      this.executions.set(updated.id, copy(updated));
      return { status: "updated", execution: copy(updated) };
    }

    const terminalOutcome: ExecutionTerminalOutcome = { status: "cancelled" };
    const updated = transitionExecutionRecord(current, "cancelled", command.requestedAt, terminalOutcome);
    this.executions.set(updated.id, copy(updated));
    return { status: "updated", execution: copy(updated) };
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
  | "wait-for-cancellation";

export class ScriptedExecutionHandler implements ExecutionHandler {
  private readonly invocationCounts = new Map<string, number>();

  constructor(private readonly plans: ReadonlyMap<string, ScriptedExecutionPlan> = new Map()) {}

  async execute(input: { readonly execution: ExecutionRecord; readonly signal: AbortSignal }): Promise<ExecutionHandlerResult> {
    const executionId = input.execution.id;
    this.invocationCounts.set(executionId, (this.invocationCounts.get(executionId) ?? 0) + 1);
    const plan = this.plans.get(executionId) ?? { status: "succeeded", summary: "Simulated execution completed." };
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
