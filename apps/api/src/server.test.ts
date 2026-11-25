import { describe, expect, it } from "vitest";
import { AgentDto, ApiError, HealthResponse } from "@agentcontext/contracts";
import { buildServer } from "./server";

describe("simulated Fastify parity", () => {
  it("returns health", async () => {
    const app = buildServer();
    const response = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(response.statusCode).toBe(200);
    expect(HealthResponse.parse(response.json()).mode).toBe("simulated");
    await app.close();
  });

  it("lists and creates seeded agents", async () => {
    const app = buildServer();
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces/workspace-platform/agents",
      headers: { "x-demo-principal": "owner" }
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.length).toBeGreaterThanOrEqual(2);

    const create = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/workspace-platform/agents",
      headers: { "x-demo-principal": "owner", "content-type": "application/json" },
      payload: { name: "HTTP Investigator", archetype: "investigator" }
    });
    expect(create.statusCode).toBe(201);
    expect(AgentDto.parse(create.json().data).name).toBe("HTTP Investigator");
    await app.close();
  });

  it("returns typed 400, 403, 404 and 409 responses", async () => {
    const app = buildServer();

    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/workspace-platform/agents",
      headers: { "content-type": "application/json" },
      payload: { name: "", archetype: "investigator" }
    });
    expect(ApiError.parse(bad.json()).code).toBe("BAD_REQUEST");

    const denied = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces/workspace-restricted/agents",
      headers: { "x-demo-principal": "viewer" }
    });
    expect(ApiError.parse(denied.json()).code).toBe("FORBIDDEN");

    const missing = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces/workspace-missing/agents"
    });
    expect(ApiError.parse(missing.json()).code).toBe("NOT_FOUND");

    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/workspace-platform/agents",
      payload: { name: "Lambda Investigator", archetype: "investigator" }
    });
    expect(ApiError.parse(duplicate.json()).code).toBe("CONFLICT");
    await app.close();
  });

  it("reset restores deterministic seed", async () => {
    const app = buildServer();
    await app.inject({
      method: "POST",
      url: "/api/v1/workspaces/workspace-platform/agents",
      payload: { name: "Temporary", archetype: "workflow" }
    });
    const reset = await app.inject({ method: "POST", url: "/api/v1/demo/reset", payload: {} });
    expect(reset.statusCode).toBe(204);
    const list = await app.inject({ method: "GET", url: "/api/v1/workspaces/workspace-platform/agents" });
    expect(list.json().data).toHaveLength(2);
    await app.close();
  });
});
