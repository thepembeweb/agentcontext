import { createServer, type ServerOptions } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PersistenceError } from "@agentcontext/adapters-mongodb";
import {
  ApiError, atlassianFixtureConsentPath, atlassianManagementBodyLimit, atlassianManagementContract, atlassianManagementPath,
  type ApiErrorType, type AtlassianManagementCommand, type AtlassianManagementOutcome
} from "@agentcontext/contracts";
import { atlassianOpaqueState, type AtlassianOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { SecretFailure } from "@agentcontext/credential-management";
import type { IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import { credentialSessionProof } from "../session-proof";
import { boundedBody } from "../workload-channel-io";
import type { composeAtlassianOnboarding } from "./onboarding";
import { AtlassianFailure } from "./transport";

type Workload = Awaited<ReturnType<typeof composeAtlassianOnboarding>>;
type Management = Awaited<ReturnType<Workload["authenticate"]>>;
const contract = atlassianManagementContract;

class Rejection extends Error {
  constructor(readonly status: number, readonly code: ApiErrorType["code"], message: string) { super(message); }
}

function checked<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new Rejection(400, "BAD_REQUEST", "Invalid Atlassian management request");
  return result.data;
}

async function operate(api: Management, command: AtlassianManagementCommand, signal?: AbortSignal): Promise<AtlassianManagementOutcome> {
  switch (command.operation) {
    case "prepare-jira-task":
    case "request-jira-task-approval":
    case "inspect-jira-task":
    case "resolve-jira-task-approval":
    case "dispatch-jira-task":
      if (!api.jiraTask) throw new Rejection(503, "INTERNAL", "Foreground Jira Tasks are unavailable");
      return { kind: "jira-task", result: await api.jiraTask(command, signal) };
    case "create": return { kind: "setup", setup: await api.create({ operationId: command.operationId, profile: command.profile }) };
    case "continue-callback": return { kind: "setup", setup: await api.continueCallback({ handle: command.handle }) };
    case "discover-sites": {
      const { operation: _operation, ...version } = command;
      return { kind: "sites", result: await api.discoverSites(version) };
    }
    case "inspect-account": {
      const { operation: _operation, ...version } = command;
      return { kind: "account", result: await api.inspectAccount(version) };
    }
    case "discover-resources": {
      const { operation: _operation, page, ...version } = command;
      return { kind: "resources", result: await api.discoverResources(version, page) };
    }
    case "select-site": {
      const { operation: _operation, accountId, ...selection } = command;
      return { kind: "setup", setup: await api.selectSite(selection, accountId) };
    }
    case "select-resources": {
      const { operation: _operation, ...selection } = command;
      return { kind: "setup", setup: await api.selectResources(selection) };
    }
    default: {
      const { operation, ...version } = command;
      switch (operation) {
        case "begin": return { kind: "authorization", result: await api.begin(version) };
        case "recover": return { kind: "setup", setup: await api.recover(version) };
        case "verify": return { kind: "setup", setup: await api.verify(version) };
        case "retire": return { kind: "setup", setup: await api.retire(version) };
        case "recover-retirement": return { kind: "setup", setup: await api.recoverRetirement(version) };
        case "abandon": return { kind: "setup", setup: await api.abandon(version) };
        case "activate":
          if (!api.operational) throw new Rejection(503, "INTERNAL", "Protected activation is unavailable");
          await api.operational.activate(version);
          return { kind: "setup", setup: await api.status({ id: version.id }) };
      }
    }
  }
}

function rejection(error: unknown) {
  if (error instanceof Rejection) return error;
  if (error instanceof PersistenceError) {
    if (error.code === "not_found") return new Rejection(404, "NOT_FOUND", "The Atlassian enrollment is unavailable");
    if (error.code === "invalid_input") return new Rejection(400, "BAD_REQUEST", "Invalid enrollment request");
    if (["conflict", "write_conflict", "duplicate"].includes(error.code)) {
      return new Rejection(409, "CONFLICT", "The enrollment changed. Refresh its current status before continuing.");
    }
  }
  if (error instanceof AtlassianFailure) {
    switch (error.code) {
      case "authority-denied": return new Rejection(403, "FORBIDDEN", "Current Atlassian authority did not permit the operation");
      case "invalid-configuration": return new Rejection(400, "BAD_REQUEST", "The request does not match the enrollment configuration");
      case "rate-limited": return new Rejection(429, "TOO_MANY_REQUESTS", "The provider limited the request");
      case "refresh-storage-pending": return new Rejection(409, "CONFLICT", "Credential storage is uncertain. Inspect recovery status before proceeding.");
      case "unknown-refresh-exchange": return new Rejection(409, "CONFLICT", "The refresh outcome is unknown. Check recovery status.");
      case "expired-credential":
      case "reauthorization-required": return new Rejection(409, "CONFLICT", "The credential requires recovery or fresh consent");
      case "account-mismatch":
      case "site-inaccessible":
      case "project-inaccessible":
      case "space-inaccessible":
      case "page-inaccessible":
      case "insufficient-scope":
      case "product-inaccessible":
      case "permission-unconfirmed": return new Rejection(403, "FORBIDDEN", "Atlassian could not verify the requested account, site or resource");
    }
  }
  return new Rejection(503, "INTERNAL", "The protected Atlassian workload could not complete the request");
}

const [routePrefix, routeSuffix] = atlassianManagementPath.split(":id") as [string, string];

export function matchesAtlassianManagementPath(path: string) {
  return path.startsWith(routePrefix) && path.endsWith(routeSuffix) &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(path.slice(routePrefix.length, -routeSuffix.length));
}

function sessionCookie(request: IncomingMessage) {
  const prefix = "agentcontext_session=";
  const matches = (request.headers.cookie ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(prefix));
  return matches.length === 1 ? matches[0]!.slice(prefix.length) : undefined;
}

export function createAtlassianManagementHandler(input: {
  organisationId: string; ids: IdGenerator; workload: Workload; fixtureAuthorizationCode: string | ((profile: AtlassianOAuthProfile) => string)
}) {
  const { workload } = input;
  if (!workload.browser) throw new Error("Atlassian browser management requires a deterministic credential fixture");
  const browser = workload.browser, callback = new URL(browser.redirectUri);
  const fixtureCode = input.fixtureAuthorizationCode;
  const codeValid = (value: string) => /^[A-Za-z0-9_-]{1,128}$/u.test(value);
  const pendingConsent = new Map<string, { profile: AtlassianOAuthProfile; expiresAt: number }>();
  if ((typeof fixtureCode === "string" && !codeValid(fixtureCode)) || callback.pathname === atlassianFixtureConsentPath) {
    throw new Error("Invalid deterministic Atlassian consent configuration");
  }

  async function redirectCallback(reply: ServerResponse, query: string) {
    let fragment = "atlassian-return-error";
    try {
      const { continuation, workspaceId } = await browser.stageCallback(input.organisationId, query);
      fragment = "atlassian-return?" + new URLSearchParams({ workspace: workspaceId, ...continuation }).toString();
    } catch {
      // Callback request values may contain an authorization code. Never include them in a body or log.
    }
    reply.writeHead(303, { location: callback.origin + "/#" + fragment }).end();
  }

  async function handle(request: IncomingMessage, reply: ServerResponse) {
    reply.setHeader("cache-control", "no-store");
    reply.setHeader("referrer-policy", "no-referrer");
    reply.setHeader("x-content-type-options", "nosniff");
    const raw = request.url;
    if (!raw?.startsWith("/") || raw.startsWith("//") || raw.includes("#") || request.headers.host !== callback.host) {
      reply.writeHead(404).end();
      return;
    }
    const url = new URL(raw, callback.origin);
    if (url.origin !== callback.origin || raw.split("?")[0] !== url.pathname) {
      reply.writeHead(404).end();
      return;
    }
    if (request.method === "GET" && url.pathname === callback.pathname) {
      await redirectCallback(reply, url.search.slice(1));
      return;
    }

    if (request.method === "GET" && url.pathname === atlassianFixtureConsentPath) {
      const state = atlassianOpaqueState.safeParse(url.searchParams.get("state"));
      const decision = url.searchParams.get("decision");
      if (!state.success || [...url.searchParams].length !== (decision === null ? 1 : 2)) {
        reply.writeHead(400).end();
        return;
      }
      if (decision === "allow" || decision === "decline") {
        const pending = pendingConsent.get(state.data);
        if (typeof fixtureCode !== "string" && (!pending || pending.expiresAt <= browser.now())) {
          reply.writeHead(303, { location: callback.origin + "/#atlassian-return-error" }).end();
          return;
        }
        pendingConsent.delete(state.data);
        const code = typeof fixtureCode === "string" ? fixtureCode : fixtureCode(pending!.profile);
        if (!codeValid(code)) { reply.writeHead(503).end(); return; }
        const result = decision === "allow" ? { code } : { error: "access_denied" };
        await redirectCallback(reply, new URLSearchParams({ state: state.data, ...result }).toString());
        return;
      }
      if (decision !== null) { reply.writeHead(400).end(); return; }
      // State has a fixed base64url alphabet. Keep code generation in the worker.
      reply.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'" })
        .end('<!doctype html><html lang="en"><meta charset="utf-8"><title>Atlassian fixture consent</title>' +
          '<main><h1>Atlassian fixture consent</h1><p>Continue with the deterministic Atlassian account and the requested profile.</p>' +
          '<form><input type="hidden" name="state" value="' + state.data + '">' +
          '<button name="decision" value="allow">Allow</button> <button name="decision" value="decline">Decline</button></form></main></html>');
      return;
    }

    const write = request.method === "POST";
    if (!matchesAtlassianManagementPath(url.pathname) || !write && request.method !== "GET") {
      reply.writeHead(404).end();
      return;
    }

    const requestId = input.ids.next("atlassian-management-request");
    try {
      const origin = request.headers.origin;
      if ((write || origin !== undefined) && origin !== callback.origin || request.headers["sec-fetch-site"] === "cross-site") {
        throw new Rejection(403, "FORBIDDEN", "Untrusted request origin");
      }
      const sessionToken = sessionCookie(request);
      if (!credentialSessionProof.shape.sessionToken.safeParse(sessionToken).success || sessionToken === undefined) {
        throw new Rejection(401, "UNAUTHORIZED", "Session required");
      }
      const workspaceId = url.pathname.slice(routePrefix.length, -routeSuffix.length);
      const params = checked(contract.listAtlassianSetups.pathParams, { id: workspaceId });
      let response;
      if (write) {
        if (url.search) throw new Rejection(400, "BAD_REQUEST", "Unexpected operation query");
        if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
          throw new Rejection(415, "UNSUPPORTED_MEDIA_TYPE", "Content type must be application/json");
        }
        if (Number(request.headers["content-length"]) > atlassianManagementBodyLimit) {
          throw new Rejection(413, "PAYLOAD_TOO_LARGE", "Atlassian management request is too large");
        }
        const proof = credentialSessionProof.safeParse({ sessionToken, csrfToken: request.headers["x-csrf-token"] });
        if (!proof.success) throw new Rejection(403, "FORBIDDEN", "Invalid request proof");
        const body = await boundedBody(request, atlassianManagementBodyLimit).catch(() => {
          throw new Rejection(400, "BAD_REQUEST", "Invalid or oversized Atlassian management request");
        });
        const command = checked(contract.operateAtlassianSetup.body, body);
        const api = await workload.authenticate(input.organisationId, params.id, proof.data);
        const cancellation = new AbortController();
        reply.once("close", () => cancellation.abort());
        const data = await operate(api, command, cancellation.signal);
        if (data.kind === "authorization" && data.result.authorizationUrl) {
          const state = checked(atlassianOpaqueState, new URL(data.result.authorizationUrl).searchParams.get("state"));
          if (typeof fixtureCode !== "string") {
            const now = browser.now();
            for (const [key, pending] of pendingConsent) if (pending.expiresAt <= now) pendingConsent.delete(key);
            if (pendingConsent.size >= 1024 || data.result.expiresAt === null) {
              throw new Rejection(503, "INTERNAL", "Deterministic consent is temporarily unavailable");
            }
            pendingConsent.set(state, { profile: data.result.setup.profile, expiresAt: data.result.expiresAt });
          }
          const url = new URL(atlassianFixtureConsentPath, callback.origin);
          url.searchParams.set("state", state);
          data.result.authorizationUrl = url.href;
        }
        response = contract.operateAtlassianSetup.responses[200].parse({ data });
      } else {
        if ([...url.searchParams].length !== new Set(url.searchParams.keys()).size) {
          throw new Rejection(400, "BAD_REQUEST", "Duplicate management query parameter");
        }
        const query = checked(contract.listAtlassianSetups.query, Object.fromEntries(url.searchParams));
        const api = await workload.readManagement(input.organisationId, params.id, { sessionToken });
        response = contract.listAtlassianSetups.responses[200].parse({ data: await api.list(query) });
      }
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
    } catch (error) {
      const failure = error instanceof SecretFailure && error.code === "access-denied"
        ? write ? new Rejection(403, "FORBIDDEN", "Invalid request proof") : new Rejection(401, "UNAUTHORIZED", "Session required")
        : rejection(error);
      const body = ApiError.parse({ code: failure.code, message: failure.message, requestId });
      reply.writeHead(failure.status, { "content-type": "application/json" }).end(JSON.stringify(body));
    }
  }

  return (request: IncomingMessage, reply: ServerResponse) => { void handle(request, reply).catch(() => reply.destroy()); };
}

/** Same-origin edge target for an explicitly installed deterministic credential workload. */
export function createAtlassianManagementHttps(input: {
  tls: ServerOptions; organisationId: string; ids: IdGenerator; workload: Workload; fixtureAuthorizationCode: string | ((profile: AtlassianOAuthProfile) => string)
}) {
  return createServer({ ...input.tls, minVersion: "TLSv1.2", requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 },
    createAtlassianManagementHandler(input));
}
