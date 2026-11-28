import { describe, expect, it } from "vitest";
import { AgentDto, ApiError, CreateAgentInput, apiContract } from "./index";
import { openApiDocument as generatedDocument } from "./openapi";

describe("Milestone 0 contracts", () => {
  it("validates an agent DTO", () => {
    expect(AgentDto.parse({
      id: "agent-1",
      workspaceId: "workspace-platform",
      name: "Lambda Investigator",
      archetype: "investigator",
      status: "active"
    }).id).toBe("agent-1");
  });

  it("rejects invalid create input", () => {
    expect(CreateAgentInput.safeParse({ name: "", archetype: "investigator" }).success).toBe(false);
  });

  it("validates typed errors", () => {
    expect(ApiError.parse({
      code: "NOT_FOUND",
      message: "Workspace not found",
      requestId: "req-test"
    }).code).toBe("NOT_FOUND");
  });

  it("generates OpenAPI for all operations", () => {
    for (const [id, route] of Object.entries(apiContract)) {
      const path = route.path.replace(/:([\w]+)/g, "{$1}");
      const method = route.method.toLowerCase() as Lowercase<typeof route.method>;
      expect(generatedDocument.paths[path]?.[method]?.operationId).toBe(id);
    }
    expect(generatedDocument.paths["/api/v1/health"]?.get).toBeDefined();
    expect(generatedDocument.paths["/api/v1/workspaces/{id}/agents"]?.get).toBeDefined();
    expect(generatedDocument.paths["/api/v1/workspaces/{id}/agents"]?.post).toBeDefined();
    expect(generatedDocument.paths["/api/v1/demo/reset"]?.post).toBeDefined();
    expect(generatedDocument.paths["/api/v1/demo/scenarios"]?.get).toBeDefined();
    expect(generatedDocument.paths["/api/v1/demo/scenarios/{id}/load"]?.post).toBeDefined();
  });

});
