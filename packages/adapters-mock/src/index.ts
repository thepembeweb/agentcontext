import type { Agent } from "@agentcontext/domain";
import type { AgentRepository, Clock, IdGenerator } from "@agentcontext/ports";

export const SeededAgents: readonly Agent[] = [
  {
    id: "agent-lambda-investigator",
    workspaceId: "workspace-platform",
    name: "Lambda Investigator",
    archetype: "investigator",
    status: "active"
  },
  {
    id: "agent-checkout-knowledge",
    workspaceId: "workspace-platform",
    name: "Checkout Knowledge",
    archetype: "knowledge",
    status: "active"
  },
  {
    id: "agent-restricted-auditor",
    workspaceId: "workspace-restricted",
    name: "Restricted Auditor",
    archetype: "investigator",
    status: "draft"
  }
];

export class InMemoryAgentRepository implements AgentRepository {
  private agents: Agent[] = [];

  constructor() {
    this.reset();
  }

  reset(): void {
    this.agents = SeededAgents.map((agent) => ({ ...agent }));
  }

  workspaceExists(workspaceId: string): boolean {
    return workspaceId === "workspace-platform" || workspaceId === "workspace-restricted";
  }

  listByWorkspace(workspaceId: string): readonly Agent[] {
    return this.agents.filter((agent) => agent.workspaceId === workspaceId).map((agent) => ({ ...agent }));
  }

  findByName(workspaceId: string, name: string): Agent | undefined {
    return this.agents.find(
      (agent) => agent.workspaceId === workspaceId && agent.name.toLowerCase() === name.toLowerCase()
    );
  }

  create(agent: Agent): Agent {
    const copy = { ...agent };
    this.agents.push(copy);
    return { ...copy };
  }
}

export class DeterministicClock implements Clock {
  constructor(private readonly timestamp = "2026-11-25T19:53:57.589Z") {}

  now(): Date {
    return new Date(this.timestamp);
  }
}

export class SequentialIdGenerator implements IdGenerator {
  private sequence = 0;

  next(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${String(this.sequence).padStart(4, "0")}`;
  }

  reset(): void {
    this.sequence = 0;
  }
}
