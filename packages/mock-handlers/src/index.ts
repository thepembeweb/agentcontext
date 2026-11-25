import { http, HttpResponse } from "msw";
import { AgentDto, ApiError, CreateAgentInput } from "@agentcontext/contracts";
import {
  AgentService,
  DuplicateAgentError,
  InvalidAgentError,
  WorkspaceAccessDeniedError,
  WorkspaceNotFoundError
} from "@agentcontext/application";
import { InMemoryAgentRepository, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { DemoPrincipal } from "@agentcontext/domain";

const repository = new InMemoryAgentRepository();
const ids = new SequentialIdGenerator();
export const mockAgentService = new AgentService(repository, ids);

export function resetMockState(): void {
  ids.reset();
  mockAgentService.reset();
}

function principal(request: Request): DemoPrincipal {
  const value = request.headers.get("x-demo-principal");
  return value === "editor" || value === "viewer" ? value : "owner";
}

function error(code: "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT", message: string, requestId = "msw-request") {
  const parsed = ApiError.parse({ code, message, requestId });
  return HttpResponse.json(parsed, { status: code === "BAD_REQUEST" ? 400 : code === "FORBIDDEN" ? 403 : code === "NOT_FOUND" ? 404 : 409 });
}

export const mockHandlers = [
  http.get("*/api/v1/health", () => {
    return HttpResponse.json({
      status: "ok",
      mode: "mock",
      timestamp: "2026-11-25T19:53:57.589Z"
    });
  }),

  http.get("*/api/v1/workspaces/:id/agents", ({ params, request }) => {
    const workspaceId = String(params.id);
    try {
      const agents = mockAgentService.list(workspaceId, principal(request)).map((agent) => AgentDto.parse(agent));
      return HttpResponse.json({ data: agents });
    } catch (errorValue) {
      if (errorValue instanceof WorkspaceNotFoundError) return error("NOT_FOUND", errorValue.message);
      if (errorValue instanceof WorkspaceAccessDeniedError) return error("FORBIDDEN", errorValue.message);
      throw errorValue;
    }
  }),

  http.post("*/api/v1/workspaces/:id/agents", async ({ params, request }) => {
    const workspaceId = String(params.id);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error("BAD_REQUEST", "Request body must be valid JSON");
    }

    const parsed = CreateAgentInput.safeParse(body);
    if (!parsed.success) {
      return error("BAD_REQUEST", "Invalid create agent input", "msw-request");
    }

    try {
      const agent = mockAgentService.create({
        workspaceId,
        name: parsed.data.name,
        archetype: parsed.data.archetype,
        principal: principal(request)
      });
      return HttpResponse.json({ data: AgentDto.parse(agent) }, { status: 201 });
    } catch (errorValue) {
      if (errorValue instanceof WorkspaceNotFoundError) return error("NOT_FOUND", errorValue.message);
      if (errorValue instanceof WorkspaceAccessDeniedError) return error("FORBIDDEN", errorValue.message);
      if (errorValue instanceof DuplicateAgentError) return error("CONFLICT", errorValue.message);
      if (errorValue instanceof InvalidAgentError) return error("BAD_REQUEST", errorValue.message);
      throw errorValue;
    }
  }),

  http.post("*/api/v1/demo/reset", async ({ request }) => {
    const body = await request.json().catch(() => null);
    if (body !== null && (typeof body !== "object" || body === null || Object.keys(body).length !== 0)) {
      return error("BAD_REQUEST", "Reset body must be an empty object");
    }
    resetMockState();
    return new HttpResponse(null, { status: 204 });
  })
];
