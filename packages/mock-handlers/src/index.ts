import { http, HttpResponse } from "msw";
import { apiContract } from "@agentcontext/contracts";
import { BrowserDemoPasswordHasher, BrowserDemoTokenProvider, createDemoRuntime, demoScenarios, SystemClock, type DemoScenarioIdType } from "@agentcontext/demo-runtime";
import {
  MAX_BODY_BYTES, discloseResponse, executeOperation, operationCoordinatesExecution, operationWorkspaceScope, responseCookies, sessionCookieName, type Operation, type TransportRequest, type TransportResponse
} from "@agentcontext/transport";
import type { Clock } from "@agentcontext/ports";
import type { AuthenticationService, RefineryExecution, RefineryService, RequestActor } from "@agentcontext/application";

async function readBody(request: Request): Promise<Pick<TransportRequest, "body" | "bodyTooLarge">> {
  if (!request.body) return { body: undefined };
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return { body: body + decoder.decode() };
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return { body: undefined, bodyTooLarge: true };
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally { reader.releaseLock(); }
}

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
  return method(`*${route.path}`, async ({ request, params, cookies }) => {
    const query: Record<string, string | string[]> = {};
    for (const [key, value] of new URL(request.url).searchParams) {
      const previous = query[key];
      query[key] = previous === undefined ? value : Array.isArray(previous) ? [...previous, value] : [previous, value];
    }
    const requestId = crypto.randomUUID();
    const result = discloseResponse(await execute({
      params: Object.fromEntries(Object.entries(params).filter(([key]) => route.path.includes(`:${key}`))),
      query,
      contentType: request.headers.get("content-type"),
      sessionToken: cookies[sessionCookieName] ?? null,
      csrfToken: request.headers.get("x-csrf-token"),
      clientKey: "browser-demo",
      trustedOrigin: (!request.headers.get("origin") || request.headers.get("origin") === new URL(request.url).origin) &&
        request.headers.get("sec-fetch-site") !== "cross-site",
      ...await readBody(request),
      requestId
    }),requestId);
    const headers = new Headers();
    headers.set("cache-control", "no-store");
    for (const cookie of responseCookies(result.cookies, new URL(request.url).protocol === "https:", false)) {
      headers.append("set-cookie", cookie);
    }
    if (result.status !== 204) headers.set("content-type", "application/json");
    return result.status === 204
      ? new HttpResponse(null, { status: 204, headers })
      : new HttpResponse(JSON.stringify(result.body), {
        status: result.status,
        headers
      });
  });
}

const demoHasher = new BrowserDemoPasswordHasher();
const demoTokens = new BrowserDemoTokenProvider();

export function createMockHandlers(clock: Clock = new SystemClock()) {
  let runtime: ReturnType<typeof createDemoRuntime> | undefined;
  const getRuntime = () => {
    runtime ??= createDemoRuntime({ clock, hasher: demoHasher, tokens: demoTokens });
    return runtime;
  };
  const deps = {
    service: async () => (await getRuntime()).state.agentService,
    clock,
    mode: "mock" as const,
    reset: async (actor: { principalId: string; organisationId: string; requestId: string }) => {
      const current = await getRuntime();
      await current.state.authorisation.require({ ...actor, action: "organisation:workspace:create" });
      await current.reset();
    },
    listDemoScenarios: async (actor: { principalId: string; organisationId: string; requestId: string }) => {
      const current = await getRuntime();
      await current.state.authorisation.require({ ...actor, action: "organisation:workspace:create" });
      return { current: current.scenario, scenarios: demoScenarios };
    },
    loadDemoScenario: async (actor: { principalId: string; organisationId: string; requestId: string }, id: DemoScenarioIdType) => {
      const current = await getRuntime();
      await current.state.authorisation.require({ ...actor, action: "organisation:workspace:create" });
      await current.load(id);
    },
    authentication: async () => (await getRuntime()).state.authentication,
    workspaces: async () => (await getRuntime()).state.workspaces,
    users: async () => (await getRuntime()).state.users,
    governance: async () => (await getRuntime()).state.governance,
    grants: async () => (await getRuntime()).state.resourceGrants,
    knowledge: async () => (await getRuntime()).state.knowledge,
    publication: async () => (await getRuntime()).state.publication,
    sources: async () => (await getRuntime()).state.sources,
    investigationContext: async () => (await getRuntime()).state.investigationContext(),
    managementContext: async () => {
      const { management, authentication } = (await getRuntime()).state;
      return { service: management, authentication };
    },
    awsContext: async () => {
      const { awsConnectors, connectorGovernance, resourceGroups, migrations, authentication } = (await getRuntime()).state;
      return { service: awsConnectors, governance: connectorGovernance, resourceGroups, migrations, authentication };
    },
    ingestion: async () => (await getRuntime()).state.ingestion,
    refinery: async () => (await getRuntime()).state.refinery,
    retrieval: async () => (await getRuntime()).state.retrieval,
    evaluation: async () => (await getRuntime()).state.evaluation,
    freshness: async () => (await getRuntime()).state.freshness,
    runIngestion: async (workspaceId: string, id: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>) => {
      const current = await getRuntime();
      return current.runIngestion(workspaceId, id, (state) => authenticate(state.authentication));
    },
    runRefinery: async (workspaceId: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>,
      prepare: (service: RefineryService, actor: RequestActor) => Promise<RefineryExecution>) => {
      const current = await getRuntime();
      return current.runRefinery(workspaceId, (state) => authenticate(state.authentication), prepare);
    }
  };
  return (Object.keys(apiContract) as Operation[]).map((operation) => {
    const route = apiContract[operation];
    return createContractHandler(route, async (request) => {
      const current = await getRuntime();
      return operationCoordinatesExecution(operation) ? executeOperation(operation, request, deps)
        : current.run(() => executeOperation(operation, request, deps), operationWorkspaceScope(operation, request.params));
    });
  });
}

export const mockHandlers = createMockHandlers();
