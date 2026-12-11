import { streamExecution } from "./execution-stream";
import Fastify from "fastify";
import { registerBusinessRoutes, registerDemoRoutes, type Dispatch } from "./routes";
import { ApiError } from "@agentcontext/contracts";
import { demoTransportContext, createDemoRuntime, SystemClock, type DemoRuntimeOptions } from "@agentcontext/demo-runtime";
import { discloseResponse, executeOperation, MAX_BODY_BYTES, operationCoordinatesExecution, operationWorkspaceScope, readSessionCookie, responseCookies } from "@agentcontext/transport";
import type { AccountRecord, Clock } from "@agentcontext/ports";
import { openIdentityStore } from "./bootstrap";
import { createQaNamespace } from "./qa-namespace";
import { QaConfigurationError, qaPorts, validateQaEnvironment } from "./qa-environment";
import { CryptoSessionTokenProvider, ScryptPasswordHasher } from "./security";
import { simulatedGraphHandler } from "./simulated-graph";
import { runRefineryGraph } from "@agentcontext/agent-framework";

const demoHasher = new ScryptPasswordHasher();
const demoTokens = new CryptoSessionTokenProvider();

export function buildServer(clock: Clock = new SystemClock(), options: { bootstrapOwner?: AccountRecord | null; identityPath?: string; trustedWebPort?: number; environment?: NodeJS.ProcessEnv } & Pick<DemoRuntimeOptions, "executionHandlerFactory" | "jiraFaults" | "beforeTraceAppend"> = {}) {
  const env = options.environment ?? process.env;
  const qaEnabled = env.AGENTCONTEXT_QA_MODE !== undefined && env.AGENTCONTEXT_QA_MODE !== "false";
  if (qaEnabled) {
    validateQaEnvironment(env, "simulated");
    if (options.bootstrapOwner !== undefined || options.identityPath !== undefined || options.executionHandlerFactory !== undefined)
      throw new QaConfigurationError("QA requires the isolated built-in Simulated composition");
  }
  const port = qaEnabled ? qaPorts(env).web : options.trustedWebPort ?? 5173;
  const trustedOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  const app = Fastify({ logger: false, bodyLimit: MAX_BODY_BYTES, genReqId: () => crypto.randomUUID() });
  let identities: Awaited<ReturnType<typeof openIdentityStore>> | undefined;
  let qa: Awaited<ReturnType<ReturnType<typeof createQaNamespace>["openRuntime"]>> | undefined;
  const closeIdentity = async () => {
    try { if (identities) await identities.close(); }
    finally { if (qa) { const lease = qa; qa = undefined; await lease.release(); } }
  };
  const runtime = (async () => {
    try {
      if (qaEnabled) qa = await createQaNamespace().openRuntime(env, "simulated");
      if (options.bootstrapOwner === undefined) {
        identities = await openIdentityStore(qa?.identityPath ?? options.identityPath, qa?.initializationId);
      }
      return await createDemoRuntime({
        clock, hasher: demoHasher, tokens: demoTokens,
        ...(qa && { qaProfileId: qa.profileId }),
        ...(options.jiraFaults && { jiraFaults: options.jiraFaults }),
        ...(options.beforeTraceAppend && { beforeTraceAppend: options.beforeTraceAppend }),
        executionHandlerFactory: options.executionHandlerFactory ?? ((catalog, tools, approvals, elapsedClock, consume, scheduler) => simulatedGraphHandler(elapsedClock, catalog, tools, scheduler, approvals, undefined, consume)),
        refineryWorkflow: (transition) => runRefineryGraph(transition, (record) => record.session.status === "awaiting-answer"),
        ...(options.bootstrapOwner ? { bootstrapOwner: options.bootstrapOwner } : {}),
        ...(identities ? { identities } : {})
      });
    } catch (error) {
      await closeIdentity();
      if (qaEnabled && !(error instanceof QaConfigurationError))
        throw new QaConfigurationError("QA Simulated preparation failed. Check the fixture profile and current isolated identity policy");
      throw error;
    }
  })();
  const streams=new AbortController();
  app.addHook("preClose",async()=>{streams.abort();await (await runtime).state.stopWorker();});
  app.addHook("onReady", async () => { await runtime; });
  app.addHook("onClose", closeIdentity);
  app.removeContentTypeParser("application/json");
  app.removeContentTypeParser("text/plain");
  app.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => done(null, body));
  app.setErrorHandler((error, request, reply) => {
    const statusCode = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
    const status = typeof statusCode === "number" && statusCode >= 400 && statusCode < 500 ? statusCode : 500;
    const clientError = status !== 500;
    if (!clientError) console.error("Unexpected Fastify error", request.id, error);
    return reply.status(status).send(ApiError.parse({
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : clientError ? "BAD_REQUEST" : "INTERNAL",
      message: error instanceof Error && "code" in error && error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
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
  registerDemoRoutes(app,dispatch,qaEnabled);
  return app;
}

export async function startSimulatedServer(env = process.env) {
  const app = buildServer(undefined, { environment: env });
  const port = env.AGENTCONTEXT_QA_MODE === "true" ? qaPorts(env).api : 3001;
  try { await app.listen({ host: "127.0.0.1", port }); }
  catch (error) { await app.close().catch(() => {}); throw error; }
  console.log("AgentContext simulated API listening on http://127.0.0.1:" + port);
  return app;
}

const isEntry = process.argv[1]?.replaceAll("\\", "/").endsWith("/apps/api/src/server.ts") ?? false;
if (isEntry) {
  const app = await startSimulatedServer();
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
