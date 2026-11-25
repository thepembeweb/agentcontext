import Fastify from "fastify";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { AgentService } from "@agentcontext/application";
import {
  DemoAuthorization, DemoScenarioController, InMemoryAgentRepository,
  InMemoryWorkspaceRepository, DeterministicClock, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import { executeOperation, type Operation } from "@agentcontext/transport";
import type { Clock } from "@agentcontext/ports";

export function buildServer(clock: Clock = new DeterministicClock()) {
  const app = Fastify({ logger: false, genReqId: () => crypto.randomUUID() });
  const repository = new InMemoryAgentRepository();
  const ids = new SequentialIdGenerator();
  const scenario = new DemoScenarioController(repository, ids);
  const deps = {
    service: new AgentService(repository, new InMemoryWorkspaceRepository(), new DemoAuthorization(), ids),
    clock,
    mode: "simulated" as const,
    reset: () => scenario.reset()
  };

  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => done(null, body));
  app.setErrorHandler((error, request, reply) => {
    const clientError = error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500;
    if (!clientError) console.error("Unexpected Fastify error", request.id, error);
    return reply.status(clientError ? 400 : 500).send(ApiError.parse({
      code: clientError ? "BAD_REQUEST" : "INTERNAL",
      message: error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
        ? "Request body must be valid JSON"
        : clientError ? "Invalid request" : "Unexpected server error",
      requestId: request.id
    }));
  });

  for (const operation of Object.keys(apiContract) as Operation[]) {
    const route = apiContract[operation];
    app.route({
      method: route.method,
      url: route.path,
      handler: async (request, reply) => {
        const header = request.headers["x-demo-principal"];
        const result = await executeOperation(operation, {
          params: request.params,
          query: request.query,
          principal: typeof header === "string" ? header : null,
          body: typeof request.body === "string" ? request.body : undefined,
          requestId: request.id
        }, deps);
        return reply.status(result.status).send(result.status === 204 ? undefined : result.body);
      }
    });
  }
  return app;
}

const isEntry = process.argv[1]?.replaceAll("\\", "/").endsWith("/apps/api/src/server.ts") ?? false;
if (isEntry) {
  const app = buildServer();
  await app.listen({ host: "127.0.0.1", port: 3001 });
  console.log("AgentContext simulated API listening on http://127.0.0.1:3001");
}
