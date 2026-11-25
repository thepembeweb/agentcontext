import { http, HttpResponse } from "msw";
import { apiContract } from "@agentcontext/contracts";
import { AgentService } from "@agentcontext/application";
import {
  DemoAuthorization, DemoScenarioController, InMemoryAgentRepository,
  InMemoryWorkspaceRepository, DeterministicClock, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import { executeOperation, type Operation, type TransportRequest, type TransportResponse } from "@agentcontext/transport";
import type { Clock } from "@agentcontext/ports";

export function createContractHandler(
  route: { method: string; path: string },
  execute: (request: TransportRequest) => Promise<TransportResponse>
) {
  let method;
  switch (route.method) {
    case "GET": method = http.get; break;
    case "POST": method = http.post; break;
    case "PUT": method = http.put; break;
    case "PATCH": method = http.patch; break;
    case "DELETE": method = http.delete; break;
    default: throw new Error(`Unsupported HTTP method: ${route.method}`);
  }
  return method(`*${route.path}`, async ({ request, params }) => {
    const query: Record<string, string | string[]> = {};
    for (const [key, value] of new URL(request.url).searchParams) {
      const previous = query[key];
      query[key] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [previous, value];
    }
    const result = await execute({
      params: Object.fromEntries(Object.entries(params).filter(([key]) => route.path.includes(`:${key}`))),
      query,
      principal: request.headers.get("x-demo-principal"),
      body: request.body === null ? undefined : await request.text(),
      requestId: crypto.randomUUID()
    });
    return result.status === 204
      ? new HttpResponse(null, { status: 204 })
      : new HttpResponse(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" }
      });
  });
}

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
    return createContractHandler(route, (request) => executeOperation(operation, request, deps));
  });
}

export const mockHandlers = createMockHandlers();
