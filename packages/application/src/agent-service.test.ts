import { describe, expect, it } from "vitest";
import { AgentService, DuplicateAgentError, WorkspaceAccessDeniedError, WorkspaceNotFoundError } from "./index";
import { DemoAuthorization, InMemoryAgentRepository, InMemoryWorkspaceRepository, SequentialIdGenerator } from "@agentcontext/adapters-mock";

function createService() {
  const repository = new InMemoryAgentRepository();
  return new AgentService(repository, new InMemoryWorkspaceRepository(), new DemoAuthorization(), new SequentialIdGenerator());
}

describe("AgentService", () => {
  it("lists deterministic seeded agents", async () => {
    expect((await createService().list("workspace-platform", "owner")).map((agent) => agent.id)).toEqual([
      "agent-lambda-investigator", "agent-checkout-knowledge"
    ]);
  });

  it("creates and reflects a subsequent read", async () => {
    const service = createService();
    await service.create({ workspaceId: "workspace-platform", name: "New Investigator", archetype: "investigator", principal: "owner" });
    expect((await service.list("workspace-platform", "owner")).some((agent) => agent.name === "New Investigator")).toBe(true);
  });

  it("atomically rejects concurrent duplicate names", async () => {
    const service = createService();
    const command = { workspaceId: "workspace-platform", name: "New Agent", archetype: "investigator" as const, principal: "owner" as const };
    const results = await Promise.allSettled([service.create(command), service.create({ ...command, name: "new agent" })]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof DuplicateAgentError)).toHaveLength(1);
  });

  it("denies missing workspace and unauthorized operations", async () => {
    const service = createService();
    await expect(service.list("workspace-restricted", "viewer")).rejects.toBeInstanceOf(WorkspaceAccessDeniedError);
    await expect(service.list("workspace-missing", "owner")).rejects.toBeInstanceOf(WorkspaceNotFoundError);
    await expect(service.create({ workspaceId: "workspace-platform", name: "Denied", archetype: "workflow", principal: "viewer" })).rejects.toBeInstanceOf(WorkspaceAccessDeniedError);
  });
});
