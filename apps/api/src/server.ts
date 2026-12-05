import { streamExecution } from "./execution-stream";
import Fastify from "fastify";
import { registerBusinessRoutes, registerDemoRoutes, type Dispatch } from "./routes";
import { ApiError } from "@agentcontext/contracts";
import { demoTransportContext, createDemoRuntime, SystemClock, type DemoRuntimeOptions } from "@agentcontext/demo-runtime";
import { discloseResponse, executeOperation, MAX_BODY_BYTES, operationCoordinatesExecution, operationWorkspaceScope, readSessionCookie, responseCookies } from "@agentcontext/transport";
import type { AccountRecord, Clock } from "@agentcontext/ports";
import { openIdentityStore } from "./bootstrap";
import { CryptoSessionTokenProvider, ScryptPasswordHasher } from "./security";
import { simulatedGraphHandler } from "./simulated-graph";
import { runRefineryGraph } from "@agentcontext/agent-framework";

const demoHasher = new ScryptPasswordHasher();
const demoTokens = new CryptoSessionTokenProvider();

export function buildServer(clock: Clock = new SystemClock(), options: { bootstrapOwner?: AccountRecord | null; identityPath?: string; trustedWebPort?: number } & Pick<DemoRuntimeOptions, "executionHandlerFactory" | "jiraFaults" | "beforeTraceAppend"> = {}) {
  const port = options.trustedWebPort ?? 5173;
  const trustedOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const app = Fastify({ logger: false, bodyLimit: MAX_BODY_BYTES, genReqId: () => crypto.randomUUID() });
  let identities: Awaited<ReturnType<typeof openIdentityStore>> | undefined;
  const runtime = (async () => {
    if (options.bootstrapOwner === undefined) identities = await openIdentityStore(options.identityPath);
    try {
      return await createDemoRuntime({
        clock, hasher: demoHasher, tokens: demoTokens,
        ...(options.jiraFaults && { jiraFaults: options.jiraFaults }),
        ...(options.beforeTraceAppend && { beforeTraceAppend: options.beforeTraceAppend }),
        executionHandlerFactory: options.executionHandlerFactory ?? ((catalog, tools, approvals, elapsedClock, consume, scheduler) => simulatedGraphHandler(elapsedClock, catalog, tools, scheduler, approvals, undefined, consume)),
        refineryWorkflow: (transition) => runRefineryGraph(transition, (record) => record.session.status === "awaiting-answer"),
        ...(options.bootstrapOwner ? { bootstrapOwner: options.bootstrapOwner } : {}),
        ...(identities ? { identities } : {})
      });
    } catch (error) {
      if (identities) await identities.close();
      throw error;
    }
  })();
  const streams=new AbortController();
  app.addHook("preClose",async()=>{streams.abort();await (await runtime).state.stopWorker();});
  app.addHook("onReady", async () => { await runtime; });
  app.addHook("onClose", async () => { if (identities) await identities.close(); });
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

  const dispatch: Dispatch = async (operation, request, reply) => {
        const requestData = {
          params: request.params,
          query: request.query,
          contentType: request.headers["content-type"] ?? null,
          sessionToken: readSessionCookie(request.headers.cookie),
          csrfToken: typeof request.headers["x-csrf-token"] === "string" ? request.headers["x-csrf-token"] : null,
          clientKey: request.ip,
          trustedOrigin: (!request.headers.origin || trustedOrigins.includes(request.headers.origin)) &&
            request.headers["sec-fetch-site"] !== "cross-site",
          body: typeof request.body === "string" ? request.body : undefined,
          requestId: request.id
        };
        const current = await runtime;
        const deps = demoTransportContext(current);
        if(operation==="readRunEvents" && request.headers.accept?.includes("text/event-stream")) {
          const resume=request.headers["last-event-id"];
          if(typeof resume==="string" && resume) requestData.query={after:resume};
          return streamExecution(reply,requestData,deps,streams.signal);
        }
        const prepared = operationCoordinatesExecution(operation) ? await executeOperation(operation, requestData, deps)
          : await current.run(() => executeOperation(operation, requestData, deps), operationWorkspaceScope(operation, requestData.params));
        const result = discloseResponse(prepared, request.id);
        const cookies = responseCookies(result.cookies, request.protocol === "https", true);
        if (cookies.length > 0) reply.header("set-cookie", cookies);
        reply.header("cache-control", "no-store");
        return reply.status(result.status).send(result.status === 204 ? undefined : result.body);
  };
  registerBusinessRoutes(app,dispatch,true);
  registerDemoRoutes(app,dispatch);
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
