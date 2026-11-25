import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { AgentDto, ApiError, CreateAgentInput, HealthResponse } from "@agentcontext/contracts";
import { InMemoryAgentRepository, DeterministicClock, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import {
  AgentService,
  DuplicateAgentError,
  InvalidAgentError,
  WorkspaceAccessDeniedError,
  WorkspaceNotFoundError
} from "@agentcontext/application";
import type { DemoPrincipal } from "@agentcontext/domain";

export function buildServer() {
  const app = Fastify({ logger: false });
  const repository = new InMemoryAgentRepository();
  const ids = new SequentialIdGenerator();
  const clock = new DeterministicClock();
  const service = new AgentService(repository, ids);

  function principal(request: FastifyRequest): DemoPrincipal {
    const value = request.headers["x-demo-principal"];
    const header = Array.isArray(value) ? value[0] : value;
    return header === "editor" || header === "viewer" ? header : "owner";
  }

  function error(reply: FastifyReply, code: "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "INTERNAL", message: string, status: number) {
    reply.status(status).send(ApiError.parse({
      code,
      message,
      requestId: "simulated-request"
    }));
  }

  app.get("/api/v1/health", async (_request, reply) => {
    const payload = HealthResponse.parse({
      status: "ok",
      mode: "simulated",
      timestamp: clock.now().toISOString()
    });
    return reply.send(payload);
  });

  app.get<{ Params: { id: string } }>("/api/v1/workspaces/:id/agents", async (request, reply) => {
    try {
      const agents = service.list(request.params.id, principal(request));
      return reply.send({ data: agents.map((agent) => AgentDto.parse(agent)) });
    } catch (caught) {
      if (caught instanceof WorkspaceNotFoundError) return error(reply, "NOT_FOUND", caught.message, 404);
      if (caught instanceof WorkspaceAccessDeniedError) return error(reply, "FORBIDDEN", caught.message, 403);
      return error(reply, "INTERNAL", "Unexpected server error", 500);
    }
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/v1/workspaces/:id/agents", async (request, reply) => {
    const parsed = CreateAgentInput.safeParse(request.body);
    if (!parsed.success) return error(reply, "BAD_REQUEST", "Invalid create agent input", 400);
    try {
      const agent = service.create({
        workspaceId: request.params.id,
        name: parsed.data.name,
        archetype: parsed.data.archetype,
        principal: principal(request)
      });
      return reply.status(201).send({ data: AgentDto.parse(agent) });
    } catch (caught) {
      if (caught instanceof WorkspaceNotFoundError) return error(reply, "NOT_FOUND", caught.message, 404);
      if (caught instanceof WorkspaceAccessDeniedError) return error(reply, "FORBIDDEN", caught.message, 403);
      if (caught instanceof DuplicateAgentError) return error(reply, "CONFLICT", caught.message, 409);
      if (caught instanceof InvalidAgentError) return error(reply, "BAD_REQUEST", caught.message, 400);
      return error(reply, "INTERNAL", "Unexpected server error", 500);
    }
  });

  app.post("/api/v1/demo/reset", async (request, reply) => {
    if (request.body !== undefined && !(typeof request.body === "object" && request.body !== null && Object.keys(request.body).length === 0)) {
      return error(reply, "BAD_REQUEST", "Reset body must be an empty object", 400);
    }
    ids.reset();
    service.reset();
    return reply.status(204).send();
  });

  return app;
}

const isEntry = (process.argv[1]?.replaceAll("\\", "/").endsWith("/apps/api/src/server.ts") ?? false);
if (isEntry) {
  const app = buildServer();
  await app.listen({ host: "127.0.0.1", port: 3001 });
  console.log("AgentContext simulated API listening on http://127.0.0.1:3001");
}
