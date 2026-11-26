import Fastify from "fastify";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { createDemoRuntime, demoScenarios, SystemClock, type DemoScenarioIdType } from "@agentcontext/demo-runtime";
import { executeOperation, MAX_BODY_BYTES, readSessionCookie, responseCookies, type Operation } from "@agentcontext/transport";
import type { AccountRecord, Clock } from "@agentcontext/ports";
import { openIdentityStore } from "./bootstrap";
import { CryptoSessionTokenProvider, ScryptPasswordHasher } from "./security";

const demoHasher = new ScryptPasswordHasher();
const demoTokens = new CryptoSessionTokenProvider();

export function buildServer(clock: Clock = new SystemClock(), options: { bootstrapOwner?: AccountRecord | null; identityPath?: string } = {}) {
  const app = Fastify({ logger: false, bodyLimit: MAX_BODY_BYTES, genReqId: () => crypto.randomUUID() });
  let identities: Awaited<ReturnType<typeof openIdentityStore>> | undefined;
  const runtime = (async () => {
    if (options.bootstrapOwner === undefined) identities = await openIdentityStore(options.identityPath);
    try {
      return await createDemoRuntime({
        clock, hasher: demoHasher, tokens: demoTokens,
        ...(options.bootstrapOwner ? { bootstrapOwner: options.bootstrapOwner } : {}),
        ...(identities ? { identities } : {})
      });
    } catch (error) {
      if (identities) await identities.close();
      throw error;
    }
  })();
  app.addHook("onReady", async () => { await runtime; });
  app.addHook("onClose", async () => { if (identities) await identities.close(); });
  const deps = {
    service: async () => (await runtime).state.agentService,
    clock,
    mode: "simulated" as const,
    reset: async (actor: { principalId: string; organisationId: string; requestId: string }) => {
      const current = await runtime;
      await current.state.authorisation.require({ ...actor, action: "organisation:workspace:create" });
      await current.reset();
    },
    listDemoScenarios: async (actor: { principalId: string; organisationId: string; requestId: string }) => {
      const current = await runtime;
      await current.state.authorisation.require({ ...actor, action: "organisation:workspace:create" });
      return { current: current.scenario, scenarios: demoScenarios };
    },
    loadDemoScenario: async (actor: { principalId: string; organisationId: string; requestId: string }, id: DemoScenarioIdType) => {
      const current = await runtime;
      await current.state.authorisation.require({ ...actor, action: "organisation:workspace:create" });
      await current.load(id);
    },
    authentication: async () => (await runtime).state.authentication,
    workspaces: async () => (await runtime).state.workspaces,
    users: async () => (await runtime).state.users,
    governance: async () => (await runtime).state.governance,
    grants: async () => (await runtime).state.resourceGrants
  };

  app.removeContentTypeParser("application/json");
  app.removeContentTypeParser("text/plain");
  app.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => done(null, body));
  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode : 500;
    const clientError = status !== 500;
    if (!clientError) console.error("Unexpected Fastify error", request.id, error);
    return reply.status(status).send(ApiError.parse({
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : clientError ? "BAD_REQUEST" : "INTERNAL",
      message: error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
        ? "Request body must be valid JSON"
        : status === 413 ? "Request body is too large"
        : status === 415 ? "Content type must be application/json"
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
        const requestData = {
          params: request.params,
          query: request.query,
          contentType: request.headers["content-type"] ?? null,
          sessionToken: readSessionCookie(request.headers.cookie),
          csrfToken: typeof request.headers["x-csrf-token"] === "string" ? request.headers["x-csrf-token"] : null,
          clientKey: request.ip,
          trustedOrigin: (!request.headers.origin || ["http://localhost:5173", "http://127.0.0.1:5173"].includes(request.headers.origin)) &&
            request.headers["sec-fetch-site"] !== "cross-site",
          body: typeof request.body === "string" ? request.body : undefined,
          requestId: request.id
        };
        const current = await runtime;
        const result = await current.run(() => executeOperation(operation, requestData, deps));
        const cookies = responseCookies(result.cookies, request.protocol === "https", true);
        if (cookies.length > 0) reply.header("set-cookie", cookies);
        reply.header("cache-control", "no-store");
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
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try { await app.close(); }
    catch (error) { console.error("Could not close the simulated API", error); process.exitCode = 1; }
  };
  process.on("SIGINT", () => { void shutdown(); });
  process.on("SIGTERM", () => { void shutdown(); });
}
