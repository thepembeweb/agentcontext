import { http, HttpResponse } from "msw";
import { apiContract, QaProfileId } from "@agentcontext/contracts";
import { demoTransportContext, BrowserDemoPasswordHasher, BrowserDemoTokenProvider, createDemoRuntime, SystemClock } from "@agentcontext/demo-runtime";
import {
  MAX_BODY_BYTES, discloseResponse, executeOperation, operationCoordinatesExecution, operationWorkspaceScope, responseCookies, sessionCookieName, type Operation, type TransportRequest, type TransportResponse
} from "@agentcontext/transport";
import type { Clock } from "@agentcontext/ports";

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

function handlersFor(getRuntime: () => ReturnType<typeof createDemoRuntime>) {
  return (Object.keys(apiContract) as Operation[]).map((operation) => {
    const route = apiContract[operation];
    return createContractHandler(route, async (request) => {
      const current = await getRuntime();
      const deps = demoTransportContext(current);
      return operationCoordinatesExecution(operation) ? executeOperation(operation, request, deps)
        : current.run(() => executeOperation(operation, request, deps), operationWorkspaceScope(operation, request.params));
    });
  });
}

export function createMockHandlers(clock: Clock = new SystemClock()) {
  let runtime: ReturnType<typeof createDemoRuntime> | undefined;
  return handlersFor(() => runtime ??= createDemoRuntime({ clock, hasher: demoHasher, tokens: demoTokens }));
}

export async function createQaMockHandlers(profile: unknown) {
  const qaProfileId = QaProfileId.parse(profile);
  const runtime = createDemoRuntime({ clock: new SystemClock(), hasher: demoHasher, tokens: demoTokens, qaProfileId });
  await runtime;
  return handlersFor(() => runtime);
}

export const mockHandlers = createMockHandlers();
