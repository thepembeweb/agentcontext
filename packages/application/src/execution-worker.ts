import { recordTrace } from "@agentcontext/ports/execution";
import { fitsUtf8, guardrailLimits, inspectText } from "@agentcontext/domain";
import type {
  ExecutionCheckpoint, ExecutionCheckpointInput, ExecutionFailureCode, ExecutionLease, ExecutionQueueMessage, ExecutionRecord,
  ExecutionTerminalOutcome, ModelCallAllowance
} from "@agentcontext/domain/execution";
import { GraphExecutionError, isSuccessfulExecutionAdvance, maxExecutionLeaseMs } from "@agentcontext/domain/execution";
import type { ModelResult } from "@agentcontext/domain";
import type {
  AgentReader, AuthorisationService, AuthorisationWriteProof, Clock, CompositionRepository, ModelScheduler
} from "@agentcontext/ports";
import type {
  ExecutionGraphRepository, CheckpointRepository, ExecutionHandler, ExecutionHandlerResult, ExecutionLeaseRepository, ExecutionModelBudget, ExecutionQueue,
  ExecutionQueueDelivery, ExecutionRepository, ExecutionWriteGuard, ToolInvocationRepository
} from "@agentcontext/ports/execution";
import { AuthorisationDeniedError, AuthorisationStateChangedError } from "./authorisation";
import type { AuditService } from "./audit";
import { assertTerminalInvocationClassification, ExecutionCancellationRegistry, type ExecutionDecoder } from "./execution-service";
import { InvalidCompositionError } from "./agent-composition";
import { withSkillReadProof } from "./execution-skill-access";
import { monitorLease } from "./execution-lease-monitor";
import { executionToolLedger, type ToolLedgerCodecs } from "./tool-invocation";

const leaseLost = Symbol("execution lease lost");
const deadlineElapsed = Symbol("execution deadline elapsed");
type DeliveryResult = "processed" | "ignored" | "recoverable";

type HandlerRace =
  | { readonly kind: "result"; readonly result: Awaited<ReturnType<ExecutionHandler["execute"]>> }
  | { readonly kind: "timeout" }
  | { readonly kind: "handler-failed" }
  | { readonly kind: "authorisation-revoked" }
  | { readonly kind: "lease-lost" }
  | { readonly kind: "cancelled" };

export type ExecutionWorkerResult = "idle" | "processed" | "ignored";

const failureMessages: Readonly<Record<ExecutionFailureCode, string>> = {
  APPROVAL_DENIED: "The reviewer denied the proposed operation.",
  APPROVAL_EXPIRED: "The approval expired before the operation could proceed.",
  APPROVAL_INVALIDATED: "The original approval is no longer eligible.",
  UNSUPPORTED_GRAPH: "The pinned graph or its required capabilities are unavailable.",
  INCOMPATIBLE_CHECKPOINT: "The checkpoint format is incompatible with the pinned graph.",
  INVALID_GRAPH_STATE: "The protected graph state or context is invalid.",
  GRAPH_STEP_LIMIT: "The execution reached its graph step limit.",
  GRAPH_RECOVERY_LIMIT: "The execution exhausted its graph recovery attempts.",
  MODEL_BUDGET_EXHAUSTED: "The execution model allowance is exhausted.",
  MODEL_OUTCOME_UNAVAILABLE: "The logical model outcome cannot be safely replayed.",
  OUTPUT_WITHHELD: "Protected output was withheld.",
  TOOL_PAYLOAD_BLOCKED: "The proposed tool operation was blocked.",
  MODEL_FAILURE: "The model could not complete the request.",
  MODEL_REFUSAL: "The model declined the request.",
  MODEL_INCOMPLETE: "The model returned an incomplete response.",
  TOOL_BUDGET_EXHAUSTED: "The tool invocation budget is exhausted.",
  WRITE_CONFIRMED_ABSENT: "The provider confirmed that the original write had no effect.",
  TOOL_OUTCOME_UNKNOWN: "The tool effect is unknown.",
  TOOL_RETRY_EXHAUSTED: "The tool retry allowance is exhausted.",
  TOOL_TIMEOUT: "The tool deadline elapsed.",
  TOOL_POLICY_DENIED: "Current workspace tool policy denies this operation.",
  TOOL_APPROVAL_REQUIRED: "Current workspace tool policy requires approval.",
  TOOL_POLICY_UNAVAILABLE: "Current tool policy could not be verified.",
  TOOL_ACCESS_DENIED: "Current tool access was denied.",
  INVALID_TOOL_RESPONSE: "The synthetic tool request or response is invalid.",
  CHECKPOINT_PERSISTENCE_FAILED: "The graph checkpoint could not be persisted.",
  EXECUTION_LEASE_LOST: "The execution lease is no longer current.",
  AGENT_UNAVAILABLE: "The agent is no longer available for new executions.",
  AUTHORIZATION_REVOKED: "Current access no longer permits execution.",
  EXECUTION_TIMEOUT: "Execution exceeded its configured duration limit.",
  HANDLER_FAILED: "Execution failed unexpectedly.",
  EXECUTION_FAILED: "The simulated execution failed.",
  CHECKPOINT_REQUIRED: "Interrupted execution has no compatible checkpoint.",
  RECOVERY_UNSETTLED_USAGE: "Interrupted execution has an unsettled model reservation.",
  UNRESOLVED_TOOL_INVOCATION: "Execution has an unresolved tool invocation."
};

export function executionFailure<Code extends ExecutionFailureCode>(code: Code): { status: "failed"; code: Code; message: string } {
  return { status: "failed", code, message: failureMessages[code] };
}

function sanitiseSummary(value: string | undefined): string {
  if (value && (!fitsUtf8(value, guardrailLimits.providerBytes) || inspectText(value) === "sensitive")) return "Execution summary withheld.";
  const summary = [...(value ?? "Execution completed.")]
    .map((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f) ? " " : character;
    }).join("").trim().slice(0, 500);
  return summary || "Execution completed.";
}

async function untilInterrupted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let onAbort!: () => void;
  const interrupted = new Promise<undefined>((resolve) => { onAbort = () => resolve(undefined); });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([interrupted, work()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function interruption(signal: AbortSignal): HandlerRace {
  if (signal.reason === leaseLost) return { kind: "lease-lost" };
  if (signal.reason === deadlineElapsed) return { kind: "timeout" };
  return { kind: "cancelled" };
}

export async function recordExecutionTransition(audit: AuditService, execution: ExecutionRecord) {
  await audit.record({
    organisationId: execution.organisationId, workspaceId: execution.workspaceId, actorId: execution.principalId,
    action: "execution:transition", resourceType: "execution", resourceId: execution.id,
    outcome: execution.status === "failed" ? "failure" : "success", requestId: execution.correlationId,
    metadata: { executionStatus: execution.status, correlationId: execution.correlationId,
      ...(execution.terminalOutcome?.status === "failed" && { reasonCode: execution.terminalOutcome.code }) }
  });
}

export class ExecutionWorker {
  constructor(private readonly deps: {
    traces?: import("@agentcontext/ports/execution").ExecutionTraceRepository;
    repository: ExecutionRepository & ExecutionLeaseRepository & CheckpointRepository & ExecutionGraphRepository & { toolInvocations: ToolInvocationRepository };
    workerId: string;
    leaseDurationMs: number;
    queue: ExecutionQueue;
    handler: ExecutionHandler;
    authorisation: AuthorisationService;
    authorisationCurrent: (proof: AuthorisationWriteProof, commitTime?: number) => boolean;
    refreshContent?: (e: ExecutionRecord) => Promise<void>;
    protectedContentCurrent?: (execution: ExecutionRecord, time: number) => boolean;
    terminalConsumer?: (execution: ExecutionRecord) => Promise<void>;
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
      checkpoint: ExecutionDecoder<ExecutionCheckpoint>;
      toolLedger: ToolLedgerCodecs;
    };
  }) {
    if (!Number.isSafeInteger(deps.leaseDurationMs) || deps.leaseDurationMs < 2 || deps.leaseDurationMs > maxExecutionLeaseMs) {
      throw new Error("Invalid execution lease duration");
    }
  }

  async processNext(): Promise<ExecutionWorkerResult> {
    const delivery = await this.deps.queue.receive();
    if (!delivery) return "idle";
    let result: DeliveryResult;
    try {
      result = await this.processDelivery(delivery);
      if (result !== "recoverable") {
        if (this.deps.terminalConsumer) {
          const message = this.deps.codecs.message.safeParse(delivery.message);
          if (message.success && message.data.simulationGeneration === this.deps.simulationGeneration()) {
            const record = await this.deps.repository.findById(message.data.executionId);
            if (record?.trigger && record.terminalOutcome?.status === record.status) await this.deps.terminalConsumer(record);
          }
        }
        await this.deps.queue.acknowledge(delivery.deliveryId);
      }
    } catch (error) {
      await this.deps.queue.retry(delivery.deliveryId);
      throw error;
    }
    if (result !== "recoverable") return result;
    await this.deps.queue.retry(delivery.deliveryId);
    return "ignored";
  }

  private async processDelivery(delivery: ExecutionQueueDelivery): Promise<DeliveryResult> {
    const decoded = this.deps.codecs.message.safeParse(delivery.message);
    if (!decoded.success || decoded.data.simulationGeneration !== this.deps.simulationGeneration()) return "ignored";
    const { executionId, simulationGeneration } = decoded.data;
    const execution = await this.deps.repository.findById(executionId);
    if (!execution || execution.simulationGeneration !== simulationGeneration) return "ignored";
    recordTrace(this.deps.traces, execution, "diagnostic", { kind: "delivery", deliveryId: delivery.deliveryId, attempt: delivery.attempt, workerId: this.deps.workerId });
    if (execution.status !== "queued" && execution.status !== "running") return "ignored";

    if (execution.trigger) {
      try { await this.deps.refreshContent?.(execution); } catch { return this.rejectUnowned(execution, "AUTHORIZATION_REVOKED"); }
      if (!this.contentCurrent(execution)) return this.rejectUnowned(execution, "AUTHORIZATION_REVOKED");
    }
    let claimProof: AuthorisationWriteProof;
    try {
      claimProof = await this.requireCurrentExecutionAccess(execution);
    } catch (error) {
      if (error instanceof InvalidCompositionError) return this.rejectUnowned(execution, "INVALID_GRAPH_STATE");
      if (error instanceof AuthorisationDeniedError) {
        return this.rejectUnowned(execution, "AUTHORIZATION_REVOKED");
      }
      throw error;
    }

    if (!await this.agentIsActive(execution)) return this.rejectUnowned(execution, "AGENT_UNAVAILABLE");
    if (this.deps.simulationGeneration() !== execution.simulationGeneration) return "ignored";

    const scope = { executionId, simulationGeneration };
    const authorise: ExecutionWriteGuard = (commitTime) => this.deps.simulationGeneration() === simulationGeneration &&
      this.skillProofCurrent(execution, claimProof, commitTime);
    const acquired = await this.deps.repository.acquireLease(scope, this.deps.workerId, this.deps.leaseDurationMs, authorise);
    if (acquired.status === "stale_authorisation") throw new AuthorisationStateChangedError();
    if (acquired.status === "fence_exhausted") throw new Error("Execution fencing token exhausted");
    if (acquired.status !== "acquired") return "ignored";
    const { lease } = acquired;
    try {
      const claimed = await this.deps.repository.transition({
        ...scope, expectedRevision: execution.revision, status: "running", occurredAt: this.timestamp(),
        terminalOutcome: null, fence: lease, authorise
      });
      if (this.deps.simulationGeneration() !== simulationGeneration) return "ignored";
      if (claimed.status === "stale_authorisation") throw new AuthorisationStateChangedError();
      if (claimed.status !== "updated") {
        return claimed.status === "stale" || claimed.status === "stale_lease" ? "recoverable" : "ignored";
      }
      await recordExecutionTransition(this.deps.audit, claimed.execution);
      return await this.runClaim(claimed.execution, lease, execution.startedAt !== null);
    } finally {
      await this.deps.repository.releaseLease(lease);
    }
  }

  private async runClaim(execution: ExecutionRecord, lease: ExecutionLease, recovering: boolean): Promise<DeliveryResult> {
    const controller = new AbortController();
    this.deps.cancellations.register(execution.id, controller);
    let stopMonitor: (() => void) | undefined;
    let stopDeadline: (() => void) | undefined;
    try {
      stopMonitor = monitorLease(lease, this.deps.leaseDurationMs, {
        repository: this.deps.repository, clock: this.deps.clock, scheduler: this.deps.scheduler,
        onLoss: () => controller.abort(leaseLost)
      });
      const latest = await this.deps.repository.findById(execution.id);
      if (!latest || latest.status !== "running" || latest.simulationGeneration !== this.deps.simulationGeneration() ||
          latest.simulationGeneration !== lease.simulationGeneration) return "ignored";
      if (controller.signal.reason === leaseLost || !await this.deps.repository.isLeaseCurrent(lease)) return "recoverable";
      if (latest.cancellationRequestedAt !== null) controller.abort();
      if (controller.signal.aborted) return await this.finish(latest, "cancelled", { status: "cancelled" }, lease);
      const remaining = this.remainingDuration(latest);
      if (remaining <= 0) return await this.finish(latest, "failed", executionFailure("EXECUTION_TIMEOUT"), lease);
      stopDeadline = this.deps.scheduler.schedule(remaining, () => controller.abort(deadlineElapsed));

      let race: HandlerRace;
      try {
        const prepared = await untilInterrupted(controller.signal, () => this.prepareRunner(latest, lease, recovering));
        if (!prepared) race = interruption(controller.signal);
        else if (typeof prepared === "string") return await this.finish(latest, "failed", executionFailure(prepared), lease);
        else race = await this.runHandler(latest, controller, prepared.proof, lease, prepared.checkpoint);
      } catch (error) {
        race = error instanceof AuthorisationDeniedError || error instanceof AuthorisationStateChangedError
          ? { kind: "authorisation-revoked" } : { kind: "handler-failed" };
      }
      if (this.deps.simulationGeneration() !== latest.simulationGeneration) return "ignored";
      if (race.kind === "lease-lost" || controller.signal.reason === leaseLost) return "recoverable";
      const current = await this.deps.repository.findById(latest.id);
      if (!current || current.status !== "running" || current.simulationGeneration !== latest.simulationGeneration) return "ignored";

      if (race.kind === "timeout") {
        controller.abort();
        return await this.finish(current, "failed", executionFailure("EXECUTION_TIMEOUT"), lease);
      }
      if (race.kind === "handler-failed") return await this.finish(current, "failed", executionFailure("HANDLER_FAILED"), lease);
      if (race.kind === "authorisation-revoked") return await this.finish(current, "failed", executionFailure("AUTHORIZATION_REVOKED"), lease);
      if (race.kind === "cancelled" || race.result.status === "cancelled" || current.cancellationRequestedAt !== null) {
        return await this.finish(current, "cancelled", { status: "cancelled" }, lease);
      }
      if (race.result.status === "failed") return await this.finish(current, "failed", executionFailure(race.result.code ?? "EXECUTION_FAILED"), lease);
      if (race.result.status === "waiting-human" || race.result.status === "waiting-tool") {
        return await this.finish(current, race.result.status, null, lease, race.result.status === "waiting-human" ? race.result.suspension : undefined);
      }
      return await this.finish(current, "succeeded", { status: "succeeded", summary: sanitiseSummary(race.result.summary) }, lease);
    } finally {
      stopDeadline?.();
      stopMonitor?.();
      this.deps.cancellations.release(execution.id, controller);
    }
  }

  private async prepareRunner(execution: ExecutionRecord, lease: ExecutionLease, recovering: boolean) {
    if (!await this.agentIsActive(execution)) return "AGENT_UNAVAILABLE" as const;
    const proof = await this.requireCurrentExecutionAccess(execution);
    const scope = {
      executionId: execution.id, simulationGeneration: execution.simulationGeneration,
      organisationId: execution.organisationId, workspaceId: execution.workspaceId
    };
    if (recovering) {
      try { await this.deps.refreshContent?.(execution); } catch { return "TOOL_ACCESS_DENIED" as const; }
    }
    if (!this.contentCurrent(execution)) return "TOOL_ACCESS_DENIED" as const;
    const checkpoint = await this.deps.repository.latestCheckpoint(scope, "");
    if (checkpoint) {
      const parsed = this.deps.codecs.checkpoint.safeParse(checkpoint);
      const graph = execution.compositionSnapshot.graph;
      if (!parsed.success || checkpoint.executionId !== scope.executionId || checkpoint.namespace !== "" ||
          checkpoint.simulationGeneration !== scope.simulationGeneration || checkpoint.organisationId !== scope.organisationId ||
          checkpoint.workspaceId !== scope.workspaceId || checkpoint.graph.id !== graph.id || checkpoint.graph.version !== graph.version) {
        return "CHECKPOINT_REQUIRED" as const;
      }
    }
    if (recovering && !checkpoint) return "CHECKPOINT_REQUIRED" as const;
    if (recovering && await this.deps.repository.hasUnsettledModelCalls(lease)) return "RECOVERY_UNSETTLED_USAGE" as const;
    return { proof, checkpoint };
  }

  private contentCurrent(execution: ExecutionRecord, time = this.deps.clock.now().getTime()) {
    return execution.compositionSnapshot.skills.every(s => this.deps.compositions.skillAvailable?.(s) !== false) &&
      (this.deps.protectedContentCurrent?.(execution, time) ?? true);
  }

  private skillProofCurrent(execution: ExecutionRecord, proof: AuthorisationWriteProof, time?: number) {
    return this.deps.authorisationCurrent(proof,time) && execution.compositionSnapshot.skills.every(s => this.deps.compositions.skillAvailable?.(s) !== false);
  }

  private async executionAccessProof(execution: ExecutionRecord): Promise<AuthorisationWriteProof> {
    const actor = {principalId: execution.principalId, organisationId: execution.organisationId, requestId: execution.correlationId};
    const proof = await this.deps.authorisation.requireForWrite({
      ...actor, workspaceId: execution.workspaceId, action: "agent:execute",
      resource: { id: execution.agentProfileId, workspaceId: execution.workspaceId, type: "agent" }
    });
    return withSkillReadProof(proof, this.deps.authorisation, this.deps.compositions, actor, execution.workspaceId, execution.compositionSnapshot.skills);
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

  private remainingDuration(execution: ExecutionRecord): number {
    const startedAt = execution.startedAt === null ? Number.NaN : Date.parse(execution.startedAt);
    const elapsed = this.deps.clock.now().getTime() - startedAt;
    return Number.isFinite(elapsed) && elapsed >= 0 ? execution.effectiveLimits.maxDurationMs - elapsed : 0;
  }

  private async runHandler(execution: ExecutionRecord, controller: AbortController, proof: AuthorisationWriteProof,
    lease: ExecutionLease, checkpoint: ExecutionCheckpoint | null): Promise<HandlerRace> {
    const signal = controller.signal;
    const handled = await untilInterrupted(signal,
      async (): Promise<HandlerRace> => {
        if (!await this.deps.repository.isLeaseCurrent(lease)) return { kind: "lease-lost" };
        if (signal.aborted) return interruption(signal);
        if (execution.simulationGeneration !== this.deps.simulationGeneration() || !this.deps.authorisationCurrent(proof)) {
          return { kind: "authorisation-revoked" };
        }
        if (this.remainingDuration(execution) <= 0) return { kind: "timeout" };
        if (!this.contentCurrent(execution)) return { kind: "result", result: { status: "failed", code: "TOOL_ACCESS_DENIED" } };
        const result = this.deps.codecs.handlerResult.safeParse(await this.deps.handler.execute({
          execution: structuredClone(execution), signal, lease: structuredClone(lease), checkpoint,
          budget: this.modelBudget(execution, signal, lease),
          persistCheckpoint: (input) => this.persistCheckpoint(execution, signal, lease, input),
          graphAccess: async () => {
            const proof = await this.advancementProof(execution);
            if (typeof proof === "string") throw new GraphExecutionError("AUTHORIZATION_REVOKED");
            return this.deps.repository.graphAccess({
              scope: { executionId: execution.id, simulationGeneration: execution.simulationGeneration,
                organisationId: execution.organisationId, workspaceId: execution.workspaceId },
              fence: lease, authorise: (time) => !signal.aborted && this.deps.authorisationCurrent(proof, time) && this.contentCurrent(execution, time)
            });
          },
          toolLedger: executionToolLedger({
            execution, lease, signal, repository: this.deps.repository.toolInvocations, codecs: this.deps.codecs.toolLedger,
            compositions: this.deps.compositions, proof: () => this.advancementProof(execution),
            current: (generation) => generation === this.deps.simulationGeneration(),
            proofCurrent: (proof, time) => this.deps.authorisationCurrent(proof, time) && this.contentCurrent(execution, time)
          })
        }));
        return result.success ? { kind: "result", result: result.data } : { kind: "handler-failed" };
      });
    if (handled?.kind === "result" && this.remainingDuration(execution) <= 0) return { kind: "timeout" };
    return handled ?? interruption(signal);
  }

  private async persistCheckpoint(execution: ExecutionRecord, signal: AbortSignal, lease: ExecutionLease,
    input: ExecutionCheckpointInput) {
    const scope = { executionId: execution.id, simulationGeneration: execution.simulationGeneration,
      organisationId: execution.organisationId, workspaceId: execution.workspaceId };
    const current = () => this.deps.simulationGeneration() === scope.simulationGeneration;
    if (!current()) return "unavailable";
    if (signal.aborted) return signal.reason === leaseLost ? "stale_lease" : "unavailable";
    const proof = await this.advancementProof(execution);
    if (typeof proof === "string") return proof;
    if (!current()) return "unavailable";
    if (signal.aborted) return signal.reason === leaseLost ? "stale_lease" : "unavailable";
    return this.deps.repository.persistCheckpoint(scope, input, lease,
      (time) => current() && !signal.aborted && this.deps.authorisationCurrent(proof, time) && this.contentCurrent(execution, time));
  }

  private async advancementProof(execution: ExecutionRecord) {
    try {
      return await this.executionAccessProof(execution);
    } catch (error) {
      if (error instanceof AuthorisationDeniedError || error instanceof InvalidCompositionError) return "authorisation_denied" as const;
      if (error instanceof AuthorisationStateChangedError) return "stale_authorisation" as const;
      throw error;
    }
  }

  private modelBudget(execution: ExecutionRecord, signal: AbortSignal, lease: ExecutionLease): ExecutionModelBudget {
    const scope = { executionId: execution.id, simulationGeneration: execution.simulationGeneration };
    const current = () => this.deps.simulationGeneration() === scope.simulationGeneration;
    return {
      reserve: async (modelCallId, input) => {
        if (!this.deps.codecs.modelCallId.safeParse(modelCallId).success) return "invalid";
        const parsed = this.deps.codecs.allowance.safeParse(input);
        if (!parsed.success) return "invalid";
        if (!current()) return "unavailable";
        if (signal.aborted) return signal.reason === leaseLost ? "stale_lease" : "unavailable";
        const proof = await this.advancementProof(execution);
        if (typeof proof === "string") return proof;
        if (!current()) return "unavailable";
        if (signal.aborted) return signal.reason === leaseLost ? "stale_lease" : "unavailable";
        return this.deps.repository.reserveModelCall(scope, modelCallId, parsed.data,
          time => current() && !signal.aborted && this.deps.authorisationCurrent(proof, time) && this.contentCurrent(execution, time), lease);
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

  private async rejectUnowned(execution: ExecutionRecord, code: "AUTHORIZATION_REVOKED" | "AGENT_UNAVAILABLE" | "INVALID_GRAPH_STATE"): Promise<DeliveryResult> {
    const result = await this.deps.repository.rejectUnowned({
      executionId: execution.id, simulationGeneration: execution.simulationGeneration,
      expectedRevision: execution.revision, occurredAt: this.timestamp()
    }, executionFailure(code));
    assertTerminalInvocationClassification(result);
    if (result.status !== "updated") return "ignored";
    await recordExecutionTransition(this.deps.audit, result.execution);
    return "processed";
  }

  private async finish(
    execution: ExecutionRecord,
    status: ExecutionRecord["status"],
    terminalOutcome: ExecutionTerminalOutcome | null,
    fence: ExecutionLease,
    suspension?: import("@agentcontext/domain").ApprovalSuspension
  ): Promise<DeliveryResult> {
    let authorise: ExecutionWriteGuard | undefined;
    if (isSuccessfulExecutionAdvance(status)) {
      const proof = await this.advancementProof(execution);
      if (typeof proof === "string") return this.finish(execution, "failed", executionFailure("AUTHORIZATION_REVOKED"), fence);
      authorise = (commitTime) => this.deps.authorisationCurrent(proof, commitTime) && this.contentCurrent(execution, commitTime);
    }
    const result = await this.deps.repository.transition({
      executionId: execution.id,
      simulationGeneration: execution.simulationGeneration,
      expectedRevision: execution.revision,
      status,
      occurredAt: this.timestamp(),
      terminalOutcome, fence, ...(suspension && { suspension }), ...(authorise ? { authorise } : {})
    });
    assertTerminalInvocationClassification(result);
    if (result.status === "updated") {
      await recordExecutionTransition(this.deps.audit, result.execution);
      return "processed";
    }
    if (result.status === "cancellation_pending") {
      return this.finish(result.execution, "cancelled", { status: "cancelled" }, fence);
    }
    if (result.status === "stale_authorisation" && authorise) {
      return this.finish(execution, "failed", executionFailure("AUTHORIZATION_REVOKED"), fence);
    }
    if (result.status === "deadline_elapsed") {
      return this.finish(execution, "failed", executionFailure("EXECUTION_TIMEOUT"), fence);
    }
    if (result.status === "invalid_transition" && suspension) return this.finish(execution, "failed", executionFailure("INCOMPATIBLE_CHECKPOINT"), fence);
    if (result.status === "result_unavailable") return this.finish(execution, "failed", executionFailure("INVALID_GRAPH_STATE"), fence);
    if (result.status === "invocation_unresolved") {
      return this.finish(execution, "failed", executionFailure("UNRESOLVED_TOOL_INVOCATION"), fence);
    }
    if (result.status === "stale") {
      const latest = await this.deps.repository.findById(execution.id);
      if (latest?.status === "running" && latest.cancellationRequestedAt !== null) {
        return this.finish(latest, "cancelled", { status: "cancelled" }, fence);
      }
    }
    if (result.status === "stale_lease" && fence.simulationGeneration === this.deps.simulationGeneration()) return "recoverable";
    return "ignored";
  }


  private timestamp(): string {
    const now = this.deps.clock.now();
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid execution clock");
    return now.toISOString();
  }
}
