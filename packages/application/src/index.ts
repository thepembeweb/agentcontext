import type { Agent, DemoPrincipal } from "@agentcontext/domain";
import type { AgentRepository, IdGenerator } from "@agentcontext/ports";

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
    private readonly ids: IdGenerator
  ) {}

  reset(): void {
    this.repository.reset();
  }

  list(workspaceId: string, principal: DemoPrincipal): readonly Agent[] {
    this.ensureWorkspace(workspaceId);
    this.ensureAccess(workspaceId, principal);
    return this.repository.listByWorkspace(workspaceId);
  }

  create(command: CreateAgentCommand): Agent {
    this.ensureWorkspace(command.workspaceId);
    this.ensureAccess(command.workspaceId, command.principal);
    if (!command.name.trim()) throw new InvalidAgentError("Agent name is required");
    const name = command.name.trim();
    if (this.repository.findByName(command.workspaceId, name)) {
      throw new DuplicateAgentError(`Agent "${name}" already exists`);
    }
    return this.repository.create({
      id: this.ids.next("agent"),
      workspaceId: command.workspaceId,
      name,
      archetype: command.archetype,
      status: "draft"
    });
  }

  health(): { status: "ok" } {
    return { status: "ok" };
  }

  private ensureWorkspace(workspaceId: string): void {
    if (!this.repository.workspaceExists(workspaceId)) {
      throw new WorkspaceNotFoundError(`Workspace "${workspaceId}" was not found`);
    }
  }

  private ensureAccess(workspaceId: string, principal: DemoPrincipal): void {
    const allowed =
      workspaceId === "workspace-platform" ||
      (workspaceId === "workspace-restricted" && principal === "owner");
    if (!allowed) throw new WorkspaceAccessDeniedError("The demo principal cannot access this workspace");
  }
}
