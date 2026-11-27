import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { effectiveExecutionLimits } from "@agentcontext/domain/execution";
import type {
  AgentReader, AuthorisationService, Clock, CompositionRepository, IdGenerator
} from "@agentcontext/ports";
import type { ExecutionQueue, ExecutionRepository } from "@agentcontext/ports/execution";
import type { CompositionValidator } from "./agent-composition";
import type { AuditService } from "./audit";
import type { RequestActor } from "./workspaces";

export class ExecutionNotFoundError extends Error {
  constructor() { super("Execution not found"); }
}

export class ExecutionProfileUnavailableError extends Error {
  constructor() { super("Agent is unavailable for new executions"); }
}

export class ExecutionConflictError extends Error {
  constructor(message = "Execution state changed; retry the request") { super(message); }
}

export class ExecutionDispatchError extends Error {
  constructor(readonly executionId: string) {
    super(`Execution ${executionId} was persisted but could not be published to the queue`);
  }
}

export class ExecutionCancellationRegistry {
  private readonly active = new Map<string, AbortController>();

  register(executionId: string, controller: AbortController): void {
    if (this.active.has(executionId)) throw new Error("Execution already has an active handler");
    this.active.set(executionId, controller);
  }

  request(executionId: string): void {
    this.active.get(executionId)?.abort();
  }

  release(executionId: string, controller: AbortController): void {
    if (this.active.get(executionId) === controller) this.active.delete(executionId);
  }
}

interface ExecutionServiceDependencies {
  readonly repository: ExecutionRepository;
  readonly queue: ExecutionQueue;
  readonly compositions: CompositionRepository;
  readonly validator: Pick<CompositionValidator, "pin">;
  readonly agents: AgentReader;
  readonly authorisation: AuthorisationService;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly audit: AuditService;
  readonly executionCeilings: import("@agentcontext/domain").RequestedExecutionLimits;
  readonly simulationGeneration: () => number;
  readonly cancellations: ExecutionCancellationRegistry;
}

export class ExecutionService {
  constructor(private readonly deps: ExecutionServiceDependencies) {}

  async create(actor: RequestActor, workspaceId: string, agentProfileId: string): Promise<ExecutionRecord> {
    const resource = { id: agentProfileId, workspaceId, type: "agent" as const };
    const initialProof = await this.requireExecution(actor, workspaceId, resource);
    const [agent, profile] = await Promise.all([
      this.deps.agents.listByWorkspace(workspaceId).then((agents) => agents.find((item) => item.id === agentProfileId)),
      this.deps.compositions.findProfile(workspaceId, agentProfileId)
    ]);
    if (!agent || agent.status !== "active" || !profile || profile.status !== "active" ||
        profile.organisationId !== actor.organisationId) {
      throw new ExecutionProfileUnavailableError();
    }

    const compositionSnapshot = await this.deps.validator.pin(agentProfileId, workspaceId, actor);
    if (compositionSnapshot.agentProfileId !== agentProfileId || compositionSnapshot.workspaceId !== workspaceId ||
        compositionSnapshot.organisationId !== actor.organisationId) {
      throw new ExecutionProfileUnavailableError();
    }
    const finalProof = await this.requireExecution(actor, workspaceId, resource);
    this.assertProofCurrent(initialProof.validUntil);
    this.assertProofCurrent(finalProof.validUntil);

    const simulationGeneration = this.deps.simulationGeneration();
    if (!Number.isSafeInteger(simulationGeneration) || simulationGeneration < 1) {
      throw new Error("Invalid simulated runtime generation");
    }
    const now = this.deps.clock.now();
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid execution clock");
    const createdAt = now.toISOString();
    const execution: ExecutionRecord = {
      id: this.deps.ids.next("execution"),
      organisationId: actor.organisationId,
      workspaceId,
      principalId: actor.principalId,
      agentProfileId,
      compositionSnapshot,
      status: "queued",
      createdAt,
      queuedAt: createdAt,
      startedAt: null,
      completedAt: null,
      cancellationRequestedAt: null,
      effectiveLimits: effectiveExecutionLimits(compositionSnapshot.executionLimits, this.deps.executionCeilings),
      correlationId: this.deps.ids.next("correlation"),
      simulationGeneration,
      terminalOutcome: null,
      revision: 1
    };

    if (await this.deps.repository.create(execution) !== "created") {
      throw new ExecutionConflictError("Execution identifier already exists");
    }
    await this.deps.audit.record({
      organisationId: execution.organisationId,
      workspaceId,
      actorId: actor.principalId,
      action: "execution:create",
      resourceType: "execution",
      resourceId: execution.id,
      outcome: "success",
      requestId: actor.requestId,
      metadata: { executionStatus: "queued", correlationId: execution.correlationId }
    });
    try {
      await this.deps.queue.enqueue({ executionId: execution.id, simulationGeneration });
    } catch {
      throw new ExecutionDispatchError(execution.id);
    }
    return execution;
  }

  async get(actor: RequestActor, workspaceId: string, executionId: string): Promise<ExecutionRecord> {
    const execution = await this.deps.repository.findById(executionId);
    if (!execution || execution.workspaceId !== workspaceId || execution.organisationId !== actor.organisationId) {
      throw new ExecutionNotFoundError();
    }
    const resource = { id: execution.agentProfileId, workspaceId, type: "agent" as const };
    const request = { ...actor, workspaceId, action: "agent:read" as const, resource };
    const initial = await this.deps.authorisation.evaluateWithValidity(request);
    if (!initial.decision.allowed) throw new ExecutionNotFoundError();
    const current = await this.deps.repository.findById(executionId);
    if (!current || current.workspaceId !== workspaceId || current.organisationId !== actor.organisationId) {
      throw new ExecutionNotFoundError();
    }
    const final = await this.deps.authorisation.evaluateWithValidity(request);
    if (!final.decision.allowed) throw new ExecutionNotFoundError();
    if (initial.revision !== final.revision) throw new ExecutionConflictError("Access changed; retry the request");
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || (final.validUntil !== null && now >= final.validUntil)) {
      throw new ExecutionNotFoundError();
    }
    return current;
  }

  async list(actor: RequestActor, workspaceId: string): Promise<readonly ExecutionRecord[]> {
    await this.deps.authorisation.requireResourceScope({ ...actor, workspaceId, action: "agent:read" });
    const executions = await this.deps.repository.listByWorkspace(workspaceId);
    const resources = executions.map((execution) => ({
      resource: { id: execution.agentProfileId, workspaceId, type: "agent" as const }
    }));
    const first = await this.deps.authorisation.evaluateResources({ ...actor, workspaceId, action: "agent:read" }, resources);
    const final = await this.deps.authorisation.evaluateResources({ ...actor, workspaceId, action: "agent:read" }, resources);
    if (first.revision !== final.revision) throw new ExecutionConflictError("Access changed; retry the request");
    return executions.filter((_execution, index) => final.decisions[index]?.allowed === true);
  }

  async cancel(actor: RequestActor, workspaceId: string, executionId: string): Promise<ExecutionRecord> {
    let execution = await this.deps.repository.findById(executionId);
    if (!execution || execution.workspaceId !== workspaceId || execution.organisationId !== actor.organisationId) {
      throw new ExecutionNotFoundError();
    }
    const resource = { id: execution.agentProfileId, workspaceId, type: "agent" as const };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const proof = await this.requireExecution(actor, workspaceId, resource);
      this.assertProofCurrent(proof.validUntil);
      const now = this.deps.clock.now();
      if (!Number.isFinite(now.getTime())) throw new Error("Invalid execution clock");
      const result = await this.deps.repository.requestCancellation({
        executionId, simulationGeneration: execution.simulationGeneration,
        expectedRevision: execution.revision, requestedAt: now.toISOString()
      });
      if (result.status === "updated" || result.status === "unchanged") {
        if (result.execution.status === "running" && result.execution.cancellationRequestedAt !== null) {
          this.deps.cancellations.request(executionId);
        }
        if (result.status === "updated") {
          await this.deps.audit.record({
            organisationId: result.execution.organisationId,
            workspaceId,
            actorId: actor.principalId,
            action: "execution:cancel",
            resourceType: "execution",
            resourceId: executionId,
            outcome: "success",
            requestId: actor.requestId,
            metadata: {
              executionStatus: result.execution.status,
              correlationId: result.execution.correlationId
            }
          });
        }
        return result.execution;
      }
      if (result.status === "stale") {
        const latest = await this.deps.repository.findById(executionId);
        if (!latest || latest.workspaceId !== workspaceId || latest.organisationId !== actor.organisationId) {
          throw new ExecutionNotFoundError();
        }
        execution = latest;
        continue;
      }
      if (result.status === "not_found") throw new ExecutionNotFoundError();
      if (result.status === "wrong_generation") throw new ExecutionConflictError("Runtime was reset");
      throw new ExecutionConflictError();
    }
    throw new ExecutionConflictError();
  }

  async recoverQueued(): Promise<number> {
    const generation = this.deps.simulationGeneration();
    const queued = await this.deps.repository.listRecoverableQueued(generation);
    for (const execution of queued) {
      try {
        await this.deps.queue.enqueue({ executionId: execution.id, simulationGeneration: generation });
      } catch {
        throw new ExecutionDispatchError(execution.id);
      }
    }
    return queued.length;
  }

  private async requireExecution(
    actor: RequestActor,
    workspaceId: string,
    resource: { id: string; workspaceId: string; type: "agent" }
  ) {
    return this.deps.authorisation.requireForWrite({
      ...actor, workspaceId, action: "agent:execute", resource
    });
  }

  private assertProofCurrent(validUntil: number | null): void {
    if (validUntil === null) return;
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || now >= validUntil) throw new ExecutionConflictError("Execution access expired; retry the request");
  }
}
