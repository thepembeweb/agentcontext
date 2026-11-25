import { describe, expect, it } from "vitest";
import { AgentService, DuplicateAgentError, WorkspaceAccessDeniedError, WorkspaceNotFoundError } from "./index";
import { InMemoryAgentRepository } from "@agentcontext/adapters-mock";

const ids = { next: (prefix: string) => `${prefix}-test-1` };

describe("AgentService", () => {
  it("lists deterministic seeded agents", () => {
    const repository = new InMemoryAgentRepository();
    const service = new AgentService(repository, ids);
    expect(service.list("workspace-platform", "owner").map((agent) => agent.id)).toEqual([
      "agent-lambda-investigator",
      "agent-checkout-knowledge"
    ]);
  });

  it("creates and reflects a subsequent read", () => {
    const repository = new InMemoryAgentRepository();
    const service = new AgentService(repository, ids);
    service.create({
      workspaceId: "workspace-platform",
      name: "New Investigator",
      archetype: "investigator",
      principal: "owner"
    });
    expect(service.list("workspace-platform", "owner").some((agent) => agent.name === "New Investigator")).toBe(true);
  });

  it("rejects duplicate names", () => {
    const service = new AgentService(new InMemoryAgentRepository(), ids);
    expect(() => service.create({
      workspaceId: "workspace-platform",
      name: "Lambda Investigator",
      archetype: "investigator",
      principal: "owner"
    })).toThrow(DuplicateAgentError);
  });

  it("returns consistent access and missing workspace errors", () => {
    const service = new AgentService(new InMemoryAgentRepository(), ids);
    expect(() => service.list("workspace-restricted", "viewer")).toThrow(WorkspaceAccessDeniedError);
    expect(() => service.list("workspace-missing", "owner")).toThrow(WorkspaceNotFoundError);
  });

  it("reset restores the seed", () => {
    const service = new AgentService(new InMemoryAgentRepository(), ids);
    service.create({ workspaceId: "workspace-platform", name: "Temporary", archetype: "workflow", principal: "owner" });
    service.reset();
    expect(service.list("workspace-platform", "owner")).toHaveLength(2);
  });
});
