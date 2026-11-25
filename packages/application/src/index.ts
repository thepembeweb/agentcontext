import type { Agent, DemoPrincipal } from "@agentcontext/domain";
import type { AgentRepository, Authorization, IdGenerator, WorkspaceRepository } from "@agentcontext/ports";

export class WorkspaceNotFoundError extends Error {}
export class WorkspaceAccessDeniedError extends Error {}
export class DuplicateAgentError extends Error {}
export class InvalidAgentError extends Error {}

export interface CreateAgentCommand {
  workspaceId: string;
  name: string;
  archetype: Agent["archetype"];
  principal: DemoPrincipal;
}

export class AgentService {
  constructor(
    private readonly repository: AgentRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly authorization: Authorization,
    private readonly ids: IdGenerator
  ) {}

  async list(workspaceId: string, principal: DemoPrincipal): Promise<readonly Agent[]> {
    await this.ensureWorkspace(workspaceId);
    await this.ensureAccess(workspaceId, principal, "read");
    return this.repository.listByWorkspace(workspaceId);
  }

  async create(command: CreateAgentCommand): Promise<Agent> {
    await this.ensureWorkspace(command.workspaceId);
    await this.ensureAccess(command.workspaceId, command.principal, "create");
    if (!command.name.trim()) throw new InvalidAgentError("Agent name is required");
    const name = command.name.trim();
    const result = await this.repository.createUnique({
      id: this.ids.next("agent"),
      workspaceId: command.workspaceId,
      name,
      archetype: command.archetype,
      status: "draft"
    });
    if (!result.created) throw new DuplicateAgentError(`Agent "${name}" already exists`);
    return result.agent;
  }

  private async ensureWorkspace(workspaceId: string): Promise<void> {
    if (!await this.workspaces.exists(workspaceId)) {
      throw new WorkspaceNotFoundError(`Workspace "${workspaceId}" was not found`);
    }
  }

  private async ensureAccess(workspaceId: string, principal: DemoPrincipal, action: "read" | "create"): Promise<void> {
    if (!await this.authorization.allows(principal, workspaceId, action)) {
      throw new WorkspaceAccessDeniedError("The demo principal cannot perform this action in this workspace");
    }
  }
}
