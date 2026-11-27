import type {
  ExecutionFailureCode, ExecutionQueueMessage, ExecutionRecord, ExecutionTerminalOutcome, ModelCallAllowance
} from "@agentcontext/domain/execution";
import type { ModelResult } from "@agentcontext/domain";
import type {
  AgentReader, AuthorisationService, AuthorisationWriteProof, Clock, CompositionRepository, ModelScheduler
} from "@agentcontext/ports";
import type {
  ExecutionHandler, ExecutionHandlerResult, ExecutionModelBudget, ExecutionQueue, ExecutionQueueDelivery, ExecutionRepository
} from "@agentcontext/ports/execution";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import type { AuditService } from "./audit";
import { ExecutionCancellationRegistry, type ExecutionDecoder } from "./execution-service";

type HandlerRace =
  | { readonly kind: "result"; readonly result: Awaited<ReturnType<ExecutionHandler["execute"]>> }
  | { readonly kind: "timeout" }
  | { readonly kind: "handler-failed" }
  | { readonly kind: "authorisation-revoked" }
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
    authorisationCurrent: (proof: AuthorisationWriteProof) => boolean;
    agents: AgentReader;
    compositions: CompositionRepository;
    clock: Clock;
    scheduler: ModelScheduler;
    audit: AuditService;
    cancellations: ExecutionCancellationRegistry;
    simulationGeneration: () => number;
    codecs: {
      message: ExecutionDecoder<ExecutionQueueMessage>;
      handlerResult: ExecutionDecoder<ExecutionHandlerResult>;
      modelCallId: ExecutionDecoder<string>;
      allowance: ExecutionDecoder<ModelCallAllowance>;
      modelResult: ExecutionDecoder<ModelResult>;
    };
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
    const decoded = this.deps.codecs.message.safeParse(delivery.message);
    if (!decoded.success || decoded.data.simulationGeneration !== this.deps.simulationGeneration()) return "ignored";
    const { executionId, simulationGeneration } = decoded.data;
    let execution = await this.deps.repository.findById(executionId);
    if (!execution || execution.simulationGeneration !== simulationGeneration) return "ignored";
    if (execution.status !== "queued") return "ignored";

    let claimProof: AuthorisationWriteProof;
    try {
      claimProof = await this.requireCurrentExecutionAccess(execution);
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
      terminalOutcome: null,
      authorise: () => this.deps.simulationGeneration() === simulationGeneration && this.deps.authorisationCurrent(claimProof)
    });
    if (claimed.status === "stale_authorisation") {
      if (this.deps.simulationGeneration() !== simulationGeneration) return "ignored";
      throw new AuthorisationStateChangedError();
    }
    if (claimed.status !== "updated") return "ignored";
    execution = claimed.execution;
    await this.recordTransition(execution);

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
        if (controller.signal.aborted) race = { kind: "cancelled" };
        else {
          const proof = await this.requireCurrentExecutionAccess(latest);
          race = await this.runHandler(latest, controller, proof);
        }
      } catch (error) {
        race = error instanceof AuthorisationDeniedError || error instanceof AuthorisationStateChangedError
          ? { kind: "authorisation-revoked" } : { kind: "handler-failed" };
      }
      if (this.deps.simulationGeneration() !== latest.simulationGeneration) return "ignored";
      const current = await this.deps.repository.findById(latest.id);
      if (!current || current.status !== "running" || current.simulationGeneration !== latest.simulationGeneration) return "ignored";

      if (race.kind === "timeout") {
        controller.abort();
        return this.finish(current, "failed", failure("EXECUTION_TIMEOUT"));
      }
      if (race.kind === "handler-failed") return this.finish(current, "failed", failure("HANDLER_FAILED"));
      if (race.kind === "authorisation-revoked") return this.finish(current, "failed", failure("AUTHORIZATION_REVOKED"));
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

  private executionAccessProof(execution: ExecutionRecord): Promise<AuthorisationWriteProof> {
    return this.deps.authorisation.requireForWrite({
      principalId: execution.principalId, organisationId: execution.organisationId, requestId: execution.correlationId,
      workspaceId: execution.workspaceId, action: "agent:execute",
      resource: { id: execution.agentProfileId, workspaceId: execution.workspaceId, type: "agent" }
    });
  }

  private async requireCurrentExecutionAccess(execution: ExecutionRecord): Promise<AuthorisationWriteProof> {
    const proof = await this.executionAccessProof(execution);
    if (!this.deps.authorisationCurrent(proof)) {
      throw new AuthorisationDeniedError({ allowed: false, reasonCode: "AUTHORIZATION_EXPIRED", policyVersion: "m1-v1" });
    }
    return proof;
  }

  private async agentIsActive(execution: ExecutionRecord): Promise<boolean> {
    const [agents, profile, version] = await Promise.all([
      this.deps.agents.listByWorkspace(execution.workspaceId),
      this.deps.compositions.findProfile(execution.workspaceId, execution.agentProfileId),
      this.deps.compositions.findProfileVersion(execution.agentProfileId, execution.compositionSnapshot.agentProfileVersionId)
    ]);
    return agents.some((agent) => agent.id === execution.agentProfileId && agent.status === "active") &&
      profile?.status === "active" && profile.organisationId === execution.organisationId && profile.workspaceId === execution.workspaceId &&
      version?.id === execution.compositionSnapshot.agentProfileVersionId &&
      version.agentProfileId === execution.agentProfileId &&
      version.version === execution.compositionSnapshot.agentProfileVersion;
  }

  private async runHandler(execution: ExecutionRecord, controller: AbortController, proof: AuthorisationWriteProof): Promise<HandlerRace> {
    if (controller.signal.aborted) return { kind: "cancelled" };
    const startedAt = execution.startedAt === null ? Number.NaN : Date.parse(execution.startedAt);
    const now = this.deps.clock.now().getTime();
    const duration = execution.effectiveLimits.maxDurationMs;
    const elapsed = now - startedAt;
    if (!Number.isFinite(now) || !Number.isFinite(startedAt) || elapsed < 0 || elapsed >= duration) {
      return { kind: "timeout" };
    }
    const remaining = duration - elapsed;
    let stopTimer: (() => void) | undefined;
    let abortListener: (() => void) | undefined;
    const timeout = new Promise<HandlerRace>((resolve) => {
      stopTimer = this.deps.scheduler.schedule(remaining, () => resolve({ kind: "timeout" }));
    });
    const cancelled = new Promise<HandlerRace>((resolve) => {
      abortListener = () => resolve({ kind: "cancelled" });
      if (controller.signal.aborted) abortListener();
      else controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    const handled = Promise.resolve()
      .then(async (): Promise<HandlerRace> => {
        if (controller.signal.aborted) return { kind: "cancelled" };
        if (execution.simulationGeneration !== this.deps.simulationGeneration() || !this.deps.authorisationCurrent(proof)) {
          return { kind: "authorisation-revoked" };
        }
        const result = this.deps.codecs.handlerResult.safeParse(await this.deps.handler.execute({
          execution: structuredClone(execution), signal: controller.signal, budget: this.modelBudget(execution, controller.signal)
        }));
        return result.success ? { kind: "result", result: result.data } : { kind: "handler-failed" };
      });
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
      stopTimer?.();
      if (abortListener) controller.signal.removeEventListener("abort", abortListener);
    }
  }

  private modelBudget(execution: ExecutionRecord, signal: AbortSignal): ExecutionModelBudget {
    const scope = { executionId: execution.id, simulationGeneration: execution.simulationGeneration };
    const current = () => this.deps.simulationGeneration() === scope.simulationGeneration;
    return {
      reserve: async (modelCallId, input) => {
        if (!this.deps.codecs.modelCallId.safeParse(modelCallId).success) return "invalid";
        const parsed = this.deps.codecs.allowance.safeParse(input);
        if (!parsed.success) return "invalid";
        if (!current() || signal.aborted) return "unavailable";
        let proof: AuthorisationWriteProof;
        try {
          proof = await this.executionAccessProof(execution);
        } catch (error) {
          if (error instanceof AuthorisationDeniedError) return "authorisation_denied";
          if (error instanceof AuthorisationStateChangedError) return "stale_authorisation";
          throw error;
        }
        if (!current() || signal.aborted) return "unavailable";
        return this.deps.repository.reserveModelCall(scope, modelCallId, parsed.data,
          () => current() && !signal.aborted && this.deps.authorisationCurrent(proof));
      },
      reconcile: async (modelCallId, input) => {
        const parsed = this.deps.codecs.modelResult.safeParse(input);
        const meta = parsed.success ? parsed.data.metadata : undefined;
        const pinned = execution.compositionSnapshot;
        if (!parsed.success || !meta || meta.modelCallId !== modelCallId || meta.executionId !== execution.id ||
            meta.organisationId !== execution.organisationId || meta.workspaceId !== execution.workspaceId ||
            meta.agentProfileId !== execution.agentProfileId || meta.agentProfileVersionId !== pinned.agentProfileVersionId ||
            meta.agentProfileVersion !== pinned.agentProfileVersion || meta.providerId !== pinned.modelConfiguration.providerId ||
            meta.modelId !== pinned.modelConfiguration.modelId) return "invalid";
        const { outcome, attempts } = parsed.data;
        return current() ? this.deps.repository.reconcileModelCall(scope, modelCallId, {
          failure: outcome.kind === "failure" ? outcome.code : null,
          attempts: attempts.map(({ attempt, usage }) => ({
            attempt, tokens: usage?.totalTokens ?? null, costUsdMicros: usage?.costUsdMicros ?? null
          }))
        }) : "unavailable";
      }
    };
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
