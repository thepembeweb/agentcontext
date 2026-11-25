import type { Agent, DemoPrincipal } from "@agentcontext/domain";

export interface AgentRepository {
  listByWorkspace(workspaceId: string): Promise<readonly Agent[]>;
  /** Atomically insert only if the case-insensitive name is unique within the workspace. */
  createUnique(agent: Agent): Promise<{ created: true; agent: Agent } | { created: false }>;
}

export interface WorkspaceRepository {
  exists(workspaceId: string): Promise<boolean>;
}

export interface Authorization {
  allows(principal: DemoPrincipal, workspaceId: string, action: "read" | "create"): Promise<boolean>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(prefix: string): string;
}
