import { createServer, type ServerOptions } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, githubManagementContract as contract, githubProtectedBodyLimit, type GitHubManagement } from "@agentcontext/contracts";
import { githubCallback, githubId } from "@agentcontext/contracts/github-setup";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError } from "@agentcontext/application";
import type { z } from "zod";
import type { IdGenerator } from "@agentcontext/ports";
import { GitHubManagementHttpError as Rejection, type githubManagementContext } from "./management";

type Operation = keyof typeof contract;
const operations = Object.keys(contract) as Operation[];
const connectorPart = /^[a-zA-Z0-9_.-]{1,128}$/u;

function operationFor(method: string | undefined, pathname: string) {
  for (const key of operations) {
    const { method: expectedMethod, path } = contract[key];
    if (method !== expectedMethod) continue;
    if (pathname === path) return { key, params: {} };
    const [before, after] = path.split(":connectorId");
    if (!before || after === undefined || !pathname.startsWith(before) || !pathname.endsWith(after)) continue;
    const connectorId = pathname.slice(before.length, pathname.length - after.length);
    if (connectorPart.test(connectorId)) return { key, params: { connectorId } };
  }
  return null;
}

async function boundedBody(request: IncomingMessage) {
  const declared = Number(request.headers["content-length"]);
  if (declared > githubProtectedBodyLimit) throw new Rejection(413, "PAYLOAD_TOO_LARGE", "GitHub setup request is too large");
  const buffer = Buffer.alloc(githubProtectedBodyLimit);
  let count = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk) || count + chunk.length > buffer.length) {
        throw new Rejection(413, "PAYLOAD_TOO_LARGE", "GitHub setup request is too large");
      }
      chunk.copy(buffer, count);
      count += chunk.length;
    }
    return buffer.toString("utf8", 0, count);
  } finally { buffer.fill(0); }
}

function queryOf(url: URL) {
  const query: Record<string, string | string[]> = Object.create(null);
  for (const [name, value] of url.searchParams) {
    const prior = query[name];
    query[name] = prior === undefined ? value : Array.isArray(prior) ? [...prior, value] : [prior, value];
  }
  return query;
}

function callback(response: ServerResponse, origin: string, url: URL) {
  const state = githubCallback.shape.state.safeParse(url.searchParams.get("state"));
  const id = url.searchParams.get("installation_id");
  const parsed = githubId.safeParse(id && /^\d+$/u.test(id) ? Number(id) : null);
  // A top-level redirect may omit the Strict session cookie. Only the subsequent same-origin POST consumes state.
  const fragment = url.searchParams.getAll("state").length === 1 && url.searchParams.getAll("installation_id").length === 1 &&
    parsed.success && state.success ? new URLSearchParams({ state: state.data, installation_id: String(parsed.data) }).toString() : "";
  response.writeHead(303, { location: origin + "/#github-installation?" + fragment }).end();
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new Rejection(400, "BAD_REQUEST", "Invalid GitHub setup request");
  return result.data;
}

function json(body: string): unknown {
  try { return JSON.parse(body) as unknown; }
  catch { throw new Rejection(400, "BAD_REQUEST", "Invalid JSON request"); }
}

function session(request: IncomingMessage) {
  const prefix = "agentcontext_session=";
  const values = (request.headers.cookie ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(prefix));
  return values.length === 1 ? values[0]!.slice(prefix.length) : null;
}

async function apply(service: GitHubManagement, matched: NonNullable<ReturnType<typeof operationFor>>, url: URL, body: unknown) {
  const query = queryOf(url);
  const connectorId = () => parse(contract.inspectGitHubSetup.pathParams, matched.params).connectorId;
  switch (matched.key) {
    case "listGitHubSetups": return service.list(parse(contract.listGitHubSetups.query, query));
    case "createGitHubSetup": return service.create(parse(contract.createGitHubSetup.query, query), parse(contract.createGitHubSetup.body, body));
    case "inspectGitHubSetup": return service.inspect(parse(contract.inspectGitHubSetup.query, query), connectorId());
    case "operateGitHubSetup": return service.operate(parse(contract.operateGitHubSetup.query, query), connectorId(), parse(contract.operateGitHubSetup.body, body));
    case "submitGitHubPat": return service.submitPat(parse(contract.submitGitHubPat.query, query).workspaceId, connectorId(),
      parse(contract.submitGitHubPat.body, body));
  }
}

function safeFailure(error: unknown) {
  if (error instanceof Rejection) return error;
  if (error instanceof PlatformNotFoundError) return new Rejection(404, "NOT_FOUND", error.message);
  if (error instanceof PlatformConflictError) return new Rejection(409, "CONFLICT", error.message);
  if (error instanceof PlatformInvalidInputError) return new Rejection(400, "BAD_REQUEST", error.message);
  return new Rejection(500, "INTERNAL", "GitHub management failed");
}

/** Bind this listener only to the credential workload. Route its fixed paths from the HTTPS edge. */
export function createGitHubManagementHttps(input: {
  tls: ServerOptions; origin: string; ids: IdGenerator; context: ReturnType<typeof githubManagementContext>;
}) {
  const publicOrigin = new URL(input.origin);
  if (publicOrigin.protocol !== "https:" || publicOrigin.origin !== input.origin) throw new Error("Invalid protected browser origin");

  async function dispatch(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    const url = new URL(request.url ?? "/", publicOrigin);
    if (url.origin !== publicOrigin.origin || request.headers.host !== publicOrigin.host) { response.writeHead(404).end(); return; }
    if (request.method === "GET" && url.pathname === "/github/setup") {
      callback(response, publicOrigin.origin, url);
      return;
    }
    const matched = operationFor(request.method, url.pathname);
    if (!matched) { response.writeHead(404).end(); return; }
    const requestId = input.ids.next("github-management-request");
    const write = request.method === "POST";
    const csrf = request.headers["x-csrf-token"];
    const contentType = request.headers["content-type"] ?? null;
    let result;
    try {
      const trustedOrigin = (write ? request.headers.origin === publicOrigin.origin :
        !request.headers.origin || request.headers.origin === publicOrigin.origin) && request.headers["sec-fetch-site"] !== "cross-site";
      if (!trustedOrigin) throw new Rejection(403, "FORBIDDEN", "Untrusted request origin");
      if (write && contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        throw new Rejection(415, "UNSUPPORTED_MEDIA_TYPE", "Content type must be application/json");
      }
      if (write && (typeof csrf !== "string" || !/^[\w-]{43}$/u.test(csrf))) {
        throw new Rejection(403, "FORBIDDEN", "Invalid request proof");
      }
      const sessionToken = session(request);
      if (!sessionToken) throw new Rejection(401, "UNAUTHORIZED", "Session required");
      const { service } = await input.context({ sessionToken, csrfToken: typeof csrf === "string" ? csrf : null }, write);
      const data = await apply(service, matched, url, write ? json(await boundedBody(request)) : undefined);
      const status = matched.key === "createGitHubSetup" ? 201 : 200;
      const schemas: Record<number, z.ZodTypeAny> = contract[matched.key].responses;
      result = { status, body: schemas[status]!.parse({ data }) as unknown };
    } catch (error) {
      const { status, code, message } = safeFailure(error);
      result = { status, body: ApiError.parse({ code, message, requestId }) };
    }
    response.writeHead(result.status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(result.body));
  }
  return createServer({ ...input.tls, minVersion: "TLSv1.2", requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 },
    (request, response) => { void dispatch(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }); });
}
