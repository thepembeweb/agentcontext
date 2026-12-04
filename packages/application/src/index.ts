import type { Agent } from "@agentcontext/domain";
import type { AgentReader, AgentTransactions, AuthorisationService, IdGenerator, WorkspaceDirectory } from "@agentcontext/ports";
import type { AuditService } from "./audit";
import type { RequestActor } from "./workspaces";

export * from "./triggers";
export * from "./agent-tasks";
export * from "./task-monitoring";
export * from "./task-notifications";
export * from "./scouts";
export * from "./artifacts";
export * from "./trigger-authority";
export * from "./human-approvals";
export * from "./agent-evaluation";
export * from "./tool-policy-management";
export * from "./tool-policy-evaluation";
export * from "./permission-policy";
export * from "./agent-composition";
export * from "./agent-management";
export * from "./skill-authoring";
export * from "./model-gateway";
export { ModelInterrupted } from "./model-deadline";
export * from "./audit";
export * from "./aws-connectors";
export * from "./authentication";
export * from "./authorisation";
export * from "./workspaces";
export * from "./resource-grants";
export * from "./users";
export * from "./governance";
export * from "./knowledge";
export * from "./sources";
export * from "./ingestion";
export * from "./refinery-workflow";
export * from "./refinery";
export * from "./publication";
export * from "./retrieval";
export * from "./production-ranking";
export * from "./evaluation";
export * from "./freshness";

export class WorkspaceNotFoundError extends Error {}
export class DuplicateAgentError extends Error {}
export class InvalidAgentError extends Error {}
export class AgentNotFoundError extends Error {}
export class AgentConflictError extends Error {}

export interface CreateAgentCommand {
  workspaceId: string;
  name: string;
  archetype: Agent["archetype"];
  actor: RequestActor;
}

export class AgentService {
  constructor(
    private readonly repository: AgentReader,
    private readonly workspaces: WorkspaceDirectory,
    private readonly authorisation: AuthorisationService,
    private readonly ids: IdGenerator,
    private readonly transactions: AgentTransactions,
    private readonly audit: AuditService
  ) {}

  async list(workspaceId: string, actor: RequestActor): Promise<readonly Agent[]> {
    await this.ensureWorkspace(workspaceId);
    await this.authorisation.requireResourceScope({ ...actor, workspaceId, action: "agent:read" });
    const agents = await this.repository.listByWorkspace(workspaceId);
    const { decisions } = await this.authorisation.evaluateResources(
      { ...actor, workspaceId, action: "agent:read" },
      agents.map((agent) => ({ resource: { id: agent.id, workspaceId: agent.workspaceId, type: "agent" } }))
    );
    return agents.filter((_agent, index) => decisions[index]?.allowed);
  }

  async get(workspaceId: string, agentId: string, actor: RequestActor): Promise<Agent> {
    await this.ensureWorkspace(workspaceId);
    await this.authorisation.requireResourceScope({ ...actor, workspaceId, action: "agent:read" });
    const agent = (await this.repository.listByWorkspace(workspaceId)).find((item) => item.id === agentId);
    if (!agent) throw new AgentNotFoundError("Agent not found");
    await this.authorisation.require({
      ...actor, workspaceId, action: "agent:read", resource: { id: agent.id, workspaceId: agent.workspaceId, type: "agent" }
    });
    return agent;
  }

  async create(command: CreateAgentCommand): Promise<Agent> {
    await this.ensureWorkspace(command.workspaceId);
    const revision = await this.authorisation.require({ ...command.actor, workspaceId: command.workspaceId, action: "agent:create" });
    if (!command.name.trim()) throw new InvalidAgentError("Agent name is required");
    const name = command.name.trim();
    const agent: Agent = {
      id: this.ids.next("agent"),
      workspaceId: command.workspaceId,
      name,
      archetype: command.archetype,
      status: "draft"
    };
    const audit = this.audit.createEvent({
      organisationId: command.actor.organisationId, workspaceId: command.workspaceId, actorId: command.actor.principalId,
      action: "agent:create", resourceType: "agent", resourceId: agent.id, outcome: "success", requestId: command.actor.requestId
    });
    const result = await this.transactions.createAgent(agent, audit, revision);
    if (result === "conflict") throw new DuplicateAgentError(`Agent "${name}" already exists`);
    if (result !== "created") throw new AgentConflictError("Agent creation failed because workspace access or state changed");
    return agent;
  }

  private async ensureWorkspace(workspaceId: string): Promise<void> {
    if (!await this.workspaces.findById(workspaceId)) {
      throw new WorkspaceNotFoundError(`Workspace "${workspaceId}" was not found`);
    }
  }
}

export { ConnectorGovernance } from "./connector-governance";
export { ResourceGroups } from "./resource-groups";
export * from "./connector-migrations";
export { prepareKnowledgeMigration } from "./knowledge-migration";
export { prepareAwsMigration } from "./aws-migration";
