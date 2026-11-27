import type {
  ExecutionFailureCode, ExecutionRecord, ExecutionTerminalOutcome
} from "@agentcontext/domain/execution";
import type {
  AgentReader, AuthorisationService, Clock, CompositionRepository
} from "@agentcontext/ports";
import type {
  ExecutionHandler, ExecutionQueue, ExecutionQueueDelivery, ExecutionRepository
} from "@agentcontext/ports/execution";
import {
  AuthorisationDeniedError
} from "./authorisation";
import type { AuditService } from "./audit";
import { ExecutionCancellationRegistry } from "./execution-service";
import type { RequestActor } from "./workspaces";

type HandlerRace =
  | { readonly kind: "result"; readonly result: Awaited<ReturnType<ExecutionHandler["execute"]>> }
  | { readonly kind: "timeout" }
  | { readonly kind: "handler-failed" }
  | { readonly kind: "cancelled" };

export type ExecutionWorkerResult = "idle" | "processed" | "ignored";

const failureMessages: Readonly<Record<ExecutionFailureCode, string>> = {
  AGENT_UNAVAILABLE: "The agent is no longer available for new executions.",
  AUTHORIZATION_REVOKED: "Current access no longer permits execution.",
  EXECUTION_TIMEOUT: "Execution exceeded its configured duration limit.",
  HANDLER_FAILED: "Execution failed unexpectedly.",
  EXECUTION_FAILED: "The simulated execution failed."
};

function failure(code: ExecutionFailureCode): ExecutionTerminalOutcome {
  return { status: "failed", code, message: failureMessages[code] };
}

function sanitiseSummary(value: string | undefined): string {
  const summary = [...(value ?? "Execution completed.")]
    .map((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f) ? " " : character;
    }).join("").trim().slice(0, 500);
  return summary || "Execution completed.";
}

export class ExecutionWorker {
  constructor(private readonly deps: {
    repository: ExecutionRepository;
    queue: ExecutionQueue;
    handler: ExecutionHandler;
    authorisation: AuthorisationService;
    agents: AgentReader;
    compositions: CompositionRepository;
    clock: Clock;
    audit: AuditService;
    cancellations: ExecutionCancellationRegistry;
    simulationGeneration: () => number;
  }) {}

  async processNext(): Promise<ExecutionWorkerResult> {
    const delivery = await this.deps.queue.receive();
    if (!delivery) return "idle";
    try {
      const result = await this.processDelivery(delivery);
      await this.deps.queue.acknowledge(delivery.deliveryId);
      return result;
    } catch (error) {
      await this.deps.queue.retry(delivery.deliveryId);
      throw error;
    }
  }

  private async processDelivery(delivery: ExecutionQueueDelivery): Promise<"processed" | "ignored"> {
    const currentGeneration = this.deps.simulationGeneration();
    if (delivery.message.simulationGeneration !== currentGeneration) return "ignored";
    let execution = await this.deps.repository.findById(delivery.message.executionId);
    if (!execution || execution.simulationGeneration !== delivery.message.simulationGeneration) return "ignored";
    if (execution.status !== "queued") return "ignored";

    const actor: RequestActor = {
      principalId: execution.principalId, organisationId: execution.organisationId, requestId: execution.correlationId
    };
    const resource = { id: execution.agentProfileId, workspaceId: execution.workspaceId, type: "agent" as const };
    try {
      await this.requireCurrentExecutionAccess(actor, execution, resource);
    } catch (error) {
      if (error instanceof AuthorisationDeniedError) {
        return this.failBeforeStart(execution, "AUTHORIZATION_REVOKED");
      }
      throw error;
    }

    if (!await this.agentIsActive(execution)) return this.failBeforeStart(execution, "AGENT_UNAVAILABLE");
    if (this.deps.simulationGeneration() !== execution.simulationGeneration) return "ignored";

    const claimed = await this.deps.repository.transition({
      executionId: execution.id,
      simulationGeneration: execution.simulationGeneration,
      expectedRevision: execution.revision,
      status: "running",
      occurredAt: this.timestamp(),
      terminalOutcome: null
    });
    if (claimed.status !== "updated") return "ignored";
    execution = claimed.execution;
    await this.recordTransition(execution);

    try {
      await this.requireCurrentExecutionAccess(actor, execution, resource);
    } catch (error) {
      if (error instanceof AuthorisationDeniedError) {
        await this.finish(execution, "failed", failure("AUTHORIZATION_REVOKED"));
        return "processed";
      }
      throw error;
    }

    if (!await this.agentIsActive(execution)) {
      await this.finish(execution, "failed", failure("AGENT_UNAVAILABLE"));
      return "processed";
    }
    if (this.deps.simulationGeneration() !== execution.simulationGeneration) return "ignored";
    const controller = new AbortController();
    this.deps.cancellations.register(execution.id, controller);
    try {
      const latest = await this.deps.repository.findById(execution.id);
      if (!latest || latest.status !== "running" || latest.simulationGeneration !== this.deps.simulationGeneration()) return "ignored";
      if (latest.cancellationRequestedAt !== null) controller.abort();

      let race: HandlerRace;
      try {
        race = await this.runHandler(latest, controller);
      } catch {
        race = { kind: "handler-failed" };
      }
      if (this.deps.simulationGeneration() !== latest.simulationGeneration) return "ignored";
      const current = await this.deps.repository.findById(latest.id);
      if (!current || current.status !== "running" || current.simulationGeneration !== latest.simulationGeneration) return "ignored";

      if (race.kind === "timeout") return this.finish(current, "failed", failure("EXECUTION_TIMEOUT"));
      if (race.kind === "handler-failed") return this.finish(current, "failed", failure("HANDLER_FAILED"));
      if (race.kind === "cancelled" || race.result.status === "cancelled" || current.cancellationRequestedAt !== null) {
        return this.finish(current, "cancelled", { status: "cancelled" });
      }
      if (race.result.status === "failed") return this.finish(current, "failed", failure("EXECUTION_FAILED"));
      if (race.result.status === "waiting-human" || race.result.status === "waiting-tool") {
        return this.finish(current, race.result.status, null);
      }
      return this.finish(current, "succeeded", { status: "succeeded", summary: sanitiseSummary(race.result.summary) });
    } finally {
      this.deps.cancellations.release(execution.id, controller);
    }
  }

  private async requireCurrentExecutionAccess(
    actor: RequestActor,
    execution: ExecutionRecord,
    resource: { id: string; workspaceId: string; type: "agent" }
  ): Promise<void> {
    const proof = await this.deps.authorisation.requireForWrite({
      ...actor, workspaceId: execution.workspaceId, action: "agent:execute", resource
    });
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || (proof.validUntil !== null && now >= proof.validUntil)) {
      throw new AuthorisationDeniedError({ allowed: false, reasonCode: "AUTHORIZATION_EXPIRED", policyVersion: "m1-v1" });
    }
  }

  private async agentIsActive(execution: ExecutionRecord): Promise<boolean> {
    const [agents, profile, version] = await Promise.all([
      this.deps.agents.listByWorkspace(execution.workspaceId),
      this.deps.compositions.findProfile(execution.workspaceId, execution.agentProfileId),
      this.deps.compositions.findProfileVersion(execution.agentProfileId, execution.compositionSnapshot.agentProfileVersionId)
    ]);
    return agents.some((agent) => agent.id === execution.agentProfileId && agent.status === "active") &&
      profile?.status === "active" && profile.organisationId === execution.organisationId &&
      version?.id === execution.compositionSnapshot.agentProfileVersionId &&
      version.agentProfileId === execution.agentProfileId &&
      version.version === execution.compositionSnapshot.agentProfileVersion;
  }

  private async runHandler(execution: ExecutionRecord, controller: AbortController): Promise<HandlerRace> {
    const startedAt = execution.startedAt === null ? Number.NaN : Date.parse(execution.startedAt);
    const now = this.deps.clock.now().getTime();
    const duration = execution.effectiveLimits.maxDurationMs;
    const elapsed = now - startedAt;
    if (!Number.isFinite(now) || !Number.isFinite(startedAt) || elapsed < 0 || elapsed >= duration) {
      return { kind: "timeout" };
    }
    const remaining = duration - elapsed;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const timeout = new Promise<HandlerRace>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
    });
    const cancelled = new Promise<HandlerRace>((resolve) => {
      abortListener = () => resolve({ kind: "cancelled" });
      if (controller.signal.aborted) abortListener();
      else controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    const handled = Promise.resolve()
      .then(() => this.deps.handler.execute({ execution: structuredClone(execution), signal: controller.signal }))
      .then((result): HandlerRace => ({ kind: "result", result }));
    try {
      const result = await Promise.race([handled, timeout, cancelled]);
      if (result.kind === "result") {
        const finishedAt = this.deps.clock.now().getTime();
        if (!Number.isFinite(finishedAt) || finishedAt < startedAt || finishedAt - startedAt >= duration) {
          return { kind: "timeout" };
        }
      }
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abortListener) controller.signal.removeEventListener("abort", abortListener);
    }
  }

  private async failBeforeStart(execution: ExecutionRecord, code: ExecutionFailureCode): Promise<"processed" | "ignored"> {
    return this.finish(execution, "failed", failure(code));
  }

  private async finish(
    execution: ExecutionRecord,
    status: ExecutionRecord["status"],
    terminalOutcome: ExecutionTerminalOutcome | null
  ): Promise<"processed" | "ignored"> {
    const result = await this.deps.repository.transition({
      executionId: execution.id,
      simulationGeneration: execution.simulationGeneration,
      expectedRevision: execution.revision,
      status,
      occurredAt: this.timestamp(),
      terminalOutcome
    });
    if (result.status === "updated") {
      await this.recordTransition(result.execution);
      return "processed";
    }
    if (result.status === "cancellation_pending") {
      return this.finish(result.execution, "cancelled", { status: "cancelled" });
    }
    if (result.status === "stale") {
      const latest = await this.deps.repository.findById(execution.id);
      if (latest?.status === "running" && latest.cancellationRequestedAt !== null) {
        return this.finish(latest, "cancelled", { status: "cancelled" });
      }
    }
    return "ignored";
  }

  private async recordTransition(execution: ExecutionRecord): Promise<void> {
    await this.deps.audit.record({
      organisationId: execution.organisationId,
      workspaceId: execution.workspaceId,
      actorId: execution.principalId,
      action: "execution:transition",
      resourceType: "execution",
      resourceId: execution.id,
      outcome: execution.status === "failed" ? "failure" : "success",
      requestId: execution.correlationId,
      metadata: { executionStatus: execution.status, correlationId: execution.correlationId }
    });
  }

  private timestamp(): string {
    const now = this.deps.clock.now();
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid execution clock");
    return now.toISOString();
  }
}
