import type { Agent } from "@agentcontext/domain";

export interface AgentRepository {
  reset(): void;
  workspaceExists(workspaceId: string): boolean;
  listByWorkspace(workspaceId: string): readonly Agent[];
  findByName(workspaceId: string, name: string): Agent | undefined;
  create(agent: Agent): Agent;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(prefix: string): string;
}
