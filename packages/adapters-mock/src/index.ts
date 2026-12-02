import type { Agent, DemoPrincipal } from "@agentcontext/domain";
import type { AgentRepository, Authorization, Clock, IdGenerator, WorkspaceRepository } from "@agentcontext/ports";

export { observedClock } from "./observed-clock";
export * from "./trigger";
export * from "./task-notifications";
export * from "./scout";
export * from "./artifact";
export * from "./approval";
export * from "./agent-evaluation";
export * from "./tool-policy";
export * from "./sessions";
export * from "./accounts";
export * from "./audit";
export * from "./identity-store";
export * from "./login-throttle";
export * from "./platform-store";
export * from "./agent-composition";
export * from "./scripted-model";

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

  async listByWorkspace(workspaceId: string): Promise<readonly Agent[]> {
    return this.agents.filter((agent) => agent.workspaceId === workspaceId).map((agent) => ({ ...agent }));
  }

  async createUnique(agent: Agent): Promise<{ created: true; agent: Agent } | { created: false }> {
    if (this.agents.some((existing) => existing.workspaceId === agent.workspaceId && existing.name.toLowerCase() === agent.name.toLowerCase())) {
      return { created: false };
    }
    const copy = { ...agent };
    this.agents.push(copy);
    return { created: true, agent: { ...copy } };
  }
}

export class InMemoryWorkspaceRepository implements WorkspaceRepository {
  async exists(workspaceId: string): Promise<boolean> {
    return workspaceId === "workspace-platform" || workspaceId === "workspace-restricted";
  }
}

export class DemoAuthorization implements Authorization {
  async allows(principal: DemoPrincipal, workspaceId: string, action: "read" | "create"): Promise<boolean> {
    if (workspaceId === "workspace-restricted" && principal !== "owner") return false;
    return action === "read" || principal !== "viewer";
  }
}

export class DemoScenarioController {
  constructor(private readonly repository: InMemoryAgentRepository, private readonly ids: SequentialIdGenerator) {}

  async reset(): Promise<void> {
    this.repository.reset();
    this.ids.reset();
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
  constructor(private readonly reserved: ReadonlySet<string> = new Set()) {}

  next(prefix: string): string {
    let id: string;
    do {
      this.sequence += 1;
      id = `${prefix}-${String(this.sequence).padStart(4, "0")}`;
    } while (this.reserved.has(id));
    return id;
  }

  reset(): void {
    this.sequence = 0;
  }
}

export { InMemoryConnectorGovernance } from "./connector-governance";
export { InMemoryResourceGroups } from "./resource-groups";
export { simulatedResources } from "./knowledge-entitlements";
