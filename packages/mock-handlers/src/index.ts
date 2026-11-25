import { http, HttpResponse } from "msw";
import { apiContract } from "@agentcontext/contracts";
import { AgentService } from "@agentcontext/application";
import {
  DemoAuthorization, DemoScenarioController, InMemoryAgentRepository,
  InMemoryWorkspaceRepository, DeterministicClock, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import { executeOperation, type Operation } from "@agentcontext/transport";
import type { Clock } from "@agentcontext/ports";

export function createMockHandlers(clock: Clock = new DeterministicClock()) {
  const repository = new InMemoryAgentRepository();
  const ids = new SequentialIdGenerator();
  const scenario = new DemoScenarioController(repository, ids);
  const deps = {
    service: new AgentService(repository, new InMemoryWorkspaceRepository(), new DemoAuthorization(), ids),
    clock,
    mode: "mock" as const,
    reset: () => scenario.reset()
  };
  return (Object.keys(apiContract) as Operation[]).map((operation) => {
    const route = apiContract[operation];
    const handler = route.method === "GET" ? http.get : http.post;
    return handler(`*${route.path}`, async ({ request, params }) => {
      const result = await executeOperation(operation, {
        params: Object.fromEntries(Object.entries(params).filter(([key]) => route.path.includes(`:${key}`))),
        principal: request.headers.get("x-demo-principal"),
        body: route.method === "POST" ? await request.text() : undefined,
        requestId: crypto.randomUUID()
      }, deps);
      return result.status === 204
        ? new HttpResponse(null, { status: 204 })
        : new HttpResponse(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" }
        });
    });
  });
}

export const mockHandlers = createMockHandlers();
