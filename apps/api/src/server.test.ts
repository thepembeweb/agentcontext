import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupServer } from "msw/node";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { createContractHandler, createMockHandlers } from "@agentcontext/mock-handlers";
import { demoPassword } from "@agentcontext/demo-runtime";
import { buildServer } from "./server";

type Operation = keyof typeof apiContract;
interface RequestOptions {
  id?: string;
  agentId?: string;
  memberId?: string;
  grantId?: string;
  query?: string;
  principal?: string;
  body?: string;
  contentType?: string;
  cookie?: string;
  csrf?: string;
  origin?: string;
}
interface HttpResult { status: number; body: unknown; cookies: string[] }
type Send = (operation: Operation, options?: RequestOptions) => Promise<HttpResult>;
const owner = "owner";

describe("MSW contract handler factory", () => {
  it.each(["GET", "POST", "PUT", "PATCH", "DELETE"])("preserves %s requests", async (method) => {
    const handler = createContractHandler({ method, path: "/test/:id" }, async (request) => ({
      status: 200,
      body: { params: request.params, query: request.query, body: request.body ?? null }
    }));
    const server = setupServer(handler);
    server.listen({ onUnhandledRequest: "error" });
    try {
      const response = await fetch("http://agentcontext.test/test/item?tag=one&tag=two", {
        method,
        ...(method === "GET" ? {} : { body: "{\"value\":1}" })
      });
      expect(await response.json()).toEqual({
        params: { id: "item" },
        query: { tag: ["one", "two"] },
        body: method === "GET" ? null : "{\"value\":1}"
      });
    } finally {
      server.close();
    }
  });

  it("rejects unsupported methods", () => {
    expect(() => createContractHandler({ method: "HEAD", path: "/test" }, async () => ({ status: 200, body: null })))
      .toThrow("Unsupported HTTP method: HEAD");
  });
});

function url(operation: Operation, id = "workspace-platform", agentId = "agent-lambda-investigator",
  memberId = "membership-workspace-platform-daniel", grantId = "grant-taylor-deny", query = "") {
  return apiContract[operation].path.replace(":id", encodeURIComponent(id)).replace(":agentId", encodeURIComponent(agentId))
    .replace(":memberId", encodeURIComponent(memberId)).replace(":grantId", encodeURIComponent(grantId)) + query;
}

for (const mode of ["mock", "simulated"] as const) {
  describe(`${mode} HTTP contract`, () => {
    let send: Send;
    let close: () => Promise<void>;
    let failClock = false;
    let timestamp = "2026-11-25T19:53:57.589Z";
    const clock = { now: () => {
      if (failClock) throw new Error("Injected clock failure");
      return new Date(timestamp);
    } };
    beforeEach(async () => {
      failClock = false;
      timestamp = "2026-11-25T19:53:57.589Z";
      if (mode === "mock") {
        const server = setupServer(...createMockHandlers(clock));
        server.listen({ onUnhandledRequest: "error" });
        send = async (operation, options = {}) => {
          const response = await fetch(`http://agentcontext.test${url(operation, options.id, options.agentId, options.memberId, options.grantId, options.query)}`, {
            method: apiContract[operation].method,
            headers: {
              ...(options.principal ? { "x-demo-principal": options.principal } : {}),
              cookie: options.cookie ?? "agentcontext_session=invalid",
              ...(options.csrf ? { "x-csrf-token": options.csrf } : {}),
              ...(options.origin ? { origin: options.origin } : {}),
              ...(options.body !== undefined ? { "content-type": options.contentType ?? "application/json" } : {})
            },
            ...(options.body !== undefined ? { body: options.body } : {})
          });
          return {
            status: response.status, body: response.status === 204 ? null : await response.json() as unknown,
            cookies: response.headers.getSetCookie()
          };
        };
        close = async () => { server.close(); };
      } else {
        const app = buildServer(clock, { bootstrapOwner: null });
        send = async (operation, options = {}) => {
          const response = await app.inject({
            method: apiContract[operation].method,
            url: url(operation, options.id, options.agentId, options.memberId, options.grantId, options.query),
            headers: {
              ...(options.principal ? { "x-demo-principal": options.principal } : {}),
              cookie: options.cookie ?? "agentcontext_session=invalid",
              ...(options.csrf ? { "x-csrf-token": options.csrf } : {}),
              ...(options.origin ? { origin: options.origin } : {}),
              ...(options.body !== undefined ? { "content-type": options.contentType ?? "application/json" } : {})
            },
            ...(options.body !== undefined ? { payload: options.body } : {})
          });
          const cookies = response.headers["set-cookie"];
          return {
            status: response.statusCode, body: response.statusCode === 204 ? null : response.json() as unknown,
            cookies: typeof cookies === "string" ? [cookies] : cookies ?? []
          };
        };
        close = () => app.close();
      }
    });
    afterEach(async () => { await close(); });

    async function checkResponse(operation: Operation, expected: number, options?: RequestOptions) {
      let actual = options;
      if (options?.principal && !options.cookie && ["owner", "editor", "viewer"].includes(options.principal)) {
        const name = options.principal === "owner" ? (operation === "resetDemo" ? "olivia" : "daniel")
          : options.principal === "editor" ? "alex" : "jordan";
        const login = await send("login", { body: JSON.stringify({ email: `${name}@example.test`, password: demoPassword }) });
        expect(login.status).toBe(200);
        actual = { ...options, ...session(login) };
      }
      const response = await send(operation, actual);
      expect(response.status).toBe(expected);
      const schemas: Record<number, { parse: (value: unknown) => unknown }> = apiContract[operation].responses;
      expect(schemas[response.status], `${operation} returned undeclared ${response.status}`).toBeDefined();
      schemas[response.status]?.parse(response.body);
      return response;
    }

    async function check(operation: Operation, expected: number, options?: RequestOptions) {
      return (await checkResponse(operation, expected, options)).body;
    }

    function session(response: HttpResult) {
      const cookie = response.cookies.find((value) => value.startsWith("agentcontext_session="))?.split(";")[0];
      const data = response.body as { data: { csrfToken: string } };
      if (!cookie || !data.data.csrfToken) throw new Error("Missing session cookies");
      return { cookie, csrf: data.data.csrfToken };
    }

    it("covers every contract operation and verifies health mode", async () => {
      const coverage = [
        "health", "login", "logout", "currentUser", "changePassword", "listAgents", "getAgent", "createAgent", "resetDemo",
        "listWorkspaces", "createWorkspace", "getWorkspace", "updateWorkspace", "archiveWorkspace",
        "listMembers", "addMember", "updateMember", "removeMember",
        "listUsers", "getUser", "updateUser", "revokeUserSessions", "resetUserCredentials",
        "getPermissions", "listResourceGrants", "createResourceGrant", "deleteResourceGrant", "evaluatePermission",
        "governanceOverview", "listAuditEvents", "getAuditEvent", "listDemoScenarios", "loadDemoScenario"
      ] satisfies Operation[];
      expect(coverage.sort()).toEqual(Object.keys(apiContract).sort());
      expect(await check("health", 200)).toMatchObject({ status: "ok", mode });
      await check("listAgents", 200, { principal: owner });
      await check("getAgent", 200, { principal: owner });
      await check("createAgent", 201, { principal: owner, body: JSON.stringify({ name: "Coverage", archetype: "workflow" }) });
      await check("resetDemo", 204, { principal: owner, body: "{}" });
      const loginResponse = await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      });
      expect(loginResponse.body).toMatchObject({ data: { user: { lastLoginAt: "2026-11-25T19:53:57.589Z" } } });
      const loggedIn = session(loginResponse);
      expect(await check("currentUser", 200, loggedIn)).toMatchObject({
        data: { lastLoginAt: "2026-11-25T19:53:57.589Z" }
      });
      const changed = session(await checkResponse("changePassword", 200, {
        ...loggedIn, body: JSON.stringify({ currentPassword: demoPassword, newPassword: "synthetic-new-password" })
      }));
      await check("logout", 204, { ...changed, body: "{}" });
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      await check("listWorkspaces", 200, admin);
      const workspace = await check("createWorkspace", 201, {
        ...admin, body: JSON.stringify({ name: "Coverage workspace", description: "", type: "agent" })
      }) as { data: { id: string } };
      const context = { ...admin, id: workspace.data.id };
      await check("getWorkspace", 200, context);
      await check("updateWorkspace", 200, { ...context, body: JSON.stringify({ name: "Updated workspace", description: "Updated" }) });
      await check("listMembers", 200, context);
      const added = await check("addMember", 201, { ...context, body: JSON.stringify({ email: "alex@example.test", role: "viewer" }) }) as
        { data: { membership: { id: string } } };
      await check("updateMember", 204, { ...context, memberId: added.data.membership.id, body: JSON.stringify({ role: "editor" }) });
      await check("removeMember", 204, { ...context, memberId: added.data.membership.id });
      await check("archiveWorkspace", 200, { ...context, body: "{}" });
      await check("listUsers", 200, admin);
      await check("getUser", 200, { ...admin, id: "user-alex" });
      await check("updateUser", 200, { ...admin, id: "user-alex", body: JSON.stringify({ displayName: "Alex Updated" }) });
      await check("revokeUserSessions", 204, { ...admin, id: "user-alex", body: "{}" });
      await check("resetUserCredentials", 200, { ...admin, id: "user-alex", body: "{}" });
      await check("governanceOverview", 200, admin);
      const events = await check("listAuditEvents", 200, admin) as { data: { items: { id: string }[] } };
      const event = events.data.items[0];
      if (!event) throw new Error("Expected an audit event");
      await check("getAuditEvent", 200, { ...admin, id: event.id });
      const workspaceOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: "synthetic-new-password" })
      }));
      await check("getPermissions", 200, workspaceOwner);
      await check("listResourceGrants", 200, workspaceOwner);
      const grant = await check("createResourceGrant", 201, { ...workspaceOwner, body: JSON.stringify({
        resourceType: "agent", resourceId: "agent-lambda-investigator", subjectType: "user", subjectId: "user-jordan",
        actions: ["agent:read"], effect: "deny", expiresAt: null
      }) }) as { data: { id: string } };
      await check("evaluatePermission", 200, { ...workspaceOwner, body: JSON.stringify({
        userId: "user-jordan", resourceType: "agent", resourceId: "agent-lambda-investigator", action: "agent:read"
      }) });
      await check("deleteResourceGrant", 204, { ...workspaceOwner, grantId: grant.data.id });
      await check("listDemoScenarios", 200, admin);
      await check("loadDemoScenario", 204, { ...admin, id: "healthy", body: "{}" });
    }, 30000);

    it("protects scenario controls and restores the selected scenario deterministically", async () => {
      const login = async (email: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email, password: demoPassword })
      }));
      const admin = await login("olivia@example.test");
      const viewer = await login("jordan@example.test");
      const inventory = await check("listDemoScenarios", 200, admin) as { data: { current: string; scenarios: { id: string }[] } };
      expect(inventory.data.current).toBe("healthy");
      expect(inventory.data.scenarios).toHaveLength(7);
      await check("listDemoScenarios", 401);
      await check("listDemoScenarios", 403, viewer);
      await check("loadDemoScenario", 403, { ...viewer, id: "healthy", body: "{}" });
      await check("loadDemoScenario", 403, { cookie: admin.cookie, id: "healthy", body: "{}" });
      await check("loadDemoScenario", 400, { ...admin, id: "healthy", body: "{" });
      await check("loadDemoScenario", 400, { ...admin, id: "healthy", body: "{\"extra\":true}" });
      await check("loadDemoScenario", 404, { ...admin, id: "unknown", body: "{}" });
      await check("loadDemoScenario", 204, { ...admin, id: "new-organisation", body: "{}" });
      await check("currentUser", 401, admin);
      await check("currentUser", 401, viewer);
      const fresh = await login("olivia@example.test");
      expect(await check("listDemoScenarios", 200, fresh)).toMatchObject({ data: { current: "new-organisation" } });
      expect(await check("listWorkspaces", 200, fresh)).toMatchObject({ data: [] });
      await check("createWorkspace", 201, { ...fresh, body: JSON.stringify({ name: "Transient", type: "agent", description: "" }) });
      await check("resetDemo", 204, { ...fresh, body: "{}" });
      const reset = await login("olivia@example.test");
      expect(await check("listDemoScenarios", 200, reset)).toMatchObject({ data: { current: "new-organisation" } });
      expect(await check("listWorkspaces", 200, reset)).toMatchObject({ data: [] });
      await check("loadDemoScenario", 204, { ...reset, id: "healthy", body: "{}" });
      const restored = await login("olivia@example.test");
      expect((await check("listWorkspaces", 200, restored) as { data: unknown[] }).data).toHaveLength(5);
    }, 30000);

    it("enforces account management, owner safeguards, session revocation and credential reset", async () => {
      const admin = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const alex = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      await check("listUsers", 403, alex);
      expect(await check("updateUser", 200, { ...alex, id: "user-alex", body: JSON.stringify({ displayName: "Alex Profile" }) }))
        .toMatchObject({ data: { displayName: "Alex Profile" } });
      await check("updateUser", 403, { ...alex, id: "user-jordan", body: JSON.stringify({ displayName: "Other" }) });
      await check("updateUser", 403, { ...alex, id: "user-alex", body: JSON.stringify({ organisationRole: "organisation-owner" }) });
      await check("updateUser", 409, { ...admin, id: "user-olivia", body: JSON.stringify({ status: "disabled" }) });
      await check("updateUser", 409, { ...admin, id: "user-olivia", body: JSON.stringify({ organisationRole: "organisation-member" }) });
      await check("updateUser", 409, { ...admin, id: "user-daniel", body: JSON.stringify({ status: "suspended" }) });
      await check("resetUserCredentials", 409, { ...admin, id: "user-daniel", body: "{}" });
      await check("revokeUserSessions", 204, { ...admin, id: "user-alex", body: "{}" });
      await check("currentUser", 401, alex);
      const reset = await check("resetUserCredentials", 200, { ...admin, id: "user-alex", body: "{}" }) as { data: { temporaryPassword: string } };
      await check("login", 401, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) });
      const replacement = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "alex@example.test", password: reset.data.temporaryPassword })
      }));
      await check("listAgents", 403, replacement);
      await check("changePassword", 200, { ...replacement, body: JSON.stringify({
        currentPassword: reset.data.temporaryPassword, newPassword: "synthetic-replacement-password"
      }) });
      const listed = JSON.stringify(await check("listUsers", 200, admin));
      const audit = JSON.stringify(await check("listAuditEvents", 200, admin));
      for (const secret of [
        demoPassword, reset.data.temporaryPassword, "synthetic-replacement-password", "passwordHash",
        admin.cookie.slice("agentcontext_session=".length), admin.csrf,
        replacement.cookie.slice("agentcontext_session=".length), replacement.csrf
      ]) {
        expect(listed).not.toContain(secret);
        expect(audit).not.toContain(secret);
      }
      await check("updateUser", 200, { ...admin, id: "user-alex", body: JSON.stringify({ status: "disabled" }) });
      await check("login", 401, { body: JSON.stringify({ email: "alex@example.test", password: "synthetic-replacement-password" }) });
    }, 30000);

    it("allows transferring organisation ownership while revoking changed users' sessions", async () => {
      const admin = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const alex = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      await check("updateUser", 200, { ...admin, id: "user-alex", body: JSON.stringify({ organisationRole: "organisation-owner" }) });
      await check("currentUser", 401, alex);
      const replacement = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "alex@example.test", password: demoPassword }) }));
      await check("updateUser", 200, { ...replacement, id: "user-olivia", body: JSON.stringify({ organisationRole: "organisation-member" }) });
      await check("currentUser", 401, admin);
      await check("listUsers", 200, replacement);
      await check("updateUser", 409, { ...replacement, id: "user-alex", body: JSON.stringify({ status: "suspended" }) });
    }, 20000);

    it("authorises grants and audit access with explicit-deny precedence", async () => {
      const admin = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "olivia@example.test", password: demoPassword }) }));
      const daniel = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "daniel@example.test", password: demoPassword }) }));
      const jordan = session(await checkResponse("login", 200, { body: JSON.stringify({ email: "jordan@example.test", password: demoPassword }) }));
      await check("listResourceGrants", 403, admin);
      await check("listResourceGrants", 403, jordan);
      await check("listAuditEvents", 403, daniel);
      const input = {
        resourceType: "agent", resourceId: "agent-lambda-investigator", subjectType: "user", subjectId: "user-jordan",
        actions: ["agent:read"], effect: "deny", expiresAt: null
      };
      await check("createResourceGrant", 403, { cookie: daniel.cookie, body: JSON.stringify(input) });
      const grant = await check("createResourceGrant", 201, { ...daniel, body: JSON.stringify(input) }) as { data: { id: string } };
      expect(await check("evaluatePermission", 200, { ...daniel, body: JSON.stringify({
        userId: "user-jordan", resourceType: "agent", resourceId: "agent-lambda-investigator", action: "agent:read"
      }) })).toMatchObject({ data: { allowed: false, reasonCode: "EXPLICIT_DENY" } });
      await check("getAgent", 403, jordan);
      await check("deleteResourceGrant", 404, { ...daniel, id: "workspace-cloud", grantId: grant.data.id });
      await check("deleteResourceGrant", 204, { ...daniel, grantId: grant.data.id });
      await check("getAgent", 200, jordan);
      const events = await check("listAuditEvents", 200, { ...admin, query: "?action=resource-grant%3Aadd&limit=1" }) as
        { data: { items: { action: string }[]; total: number } };
      expect(events.data.total).toBe(1);
      expect(events.data.items[0]?.action).toBe("resource-grant:add");
      await check("listAuditEvents", 400, { ...admin, query: "?limit=0" });
    }, 30000);

    it("allows organisation administration without granting resource access and protects the last owner", async () => {
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      await check("getWorkspace", 200, admin);
      await check("listMembers", 200, admin);
      await check("listAgents", 403, admin);
      await check("removeMember", 409, admin);
      await check("addMember", 201, { ...admin, body: JSON.stringify({ email: "olivia@example.test", role: "viewer" }) });
      await check("listAgents", 200, admin);
      await check("addMember", 409, { ...admin, body: JSON.stringify({ email: "olivia@example.test", role: "viewer" }) });
      await check("updateWorkspace", 400, { ...admin, body: JSON.stringify({ name: "", description: "" }) });
      await check("getWorkspace", 404, { ...admin, id: "missing-workspace" });
    }, 20000);

    it("classifies workspace access and restricts audit reads to the authorised workspace", async () => {
      const admin = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      const daniel = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      const jordan = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "jordan@example.test", password: demoPassword })
      }));
      expect(await check("listWorkspaces", 200, admin)).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({
          id: "workspace-platform", access: { membershipRole: null, canAdminister: true, canAccessResources: false, permissions: expect.any(Array) }
        })])
      });
      expect(await check("listWorkspaces", 200, daniel)).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({
          id: "workspace-platform", access: expect.objectContaining({ membershipRole: "owner", canAccessResources: true })
        })])
      });
      const events = await check("listAuditEvents", 200, { ...daniel, query: "?workspaceId=workspace-platform" }) as
        { data: { items: { id: string; workspaceId: string | null }[] } };
      expect(events.data.items.length).toBeGreaterThan(0);
      expect(events.data.items.every((event) => event.workspaceId === "workspace-platform")).toBe(true);
      const event = events.data.items[0];
      if (!event) throw new Error("Missing workspace audit event");
      await check("getAuditEvent", 200, { ...daniel, id: event.id, query: "?workspaceId=workspace-platform" });
      await check("getAuditEvent", 403, { ...daniel, id: event.id });
      await check("getAuditEvent", 404, { ...daniel, id: event.id, query: "?workspaceId=workspace-cloud" });
      await check("listAuditEvents", 403, { ...daniel, query: "?workspaceId=workspace-checkout" });
      await check("listAuditEvents", 403, { ...jordan, query: "?workspaceId=workspace-platform" });
      await check("listAuditEvents", 200, admin);
    }, 30000);

    it("authenticates, enforces CSRF, rotates sessions and rejects temporary-password reuse", async () => {
      await check("currentUser", 401);
      const loggedIn = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "temporary@example.test", password: demoPassword })
      }));
      expect(await check("currentUser", 200, loggedIn)).toMatchObject({ data: { status: "invited", mustChangePassword: true } });
      const password = JSON.stringify({ currentPassword: demoPassword, newPassword: "synthetic-new-password" });
      await check("changePassword", 403, { cookie: loggedIn.cookie, csrf: "forged", body: password });
      await check("logout", 403, { cookie: loggedIn.cookie, body: "{}" });
      await check("logout", 403, { ...loggedIn, body: "{}", origin: "https://attacker.example" });
      const changed = session(await checkResponse("changePassword", 200, { ...loggedIn, body: password }));
      await check("currentUser", 401, loggedIn);
      expect(await check("currentUser", 200, changed)).toMatchObject({ data: { status: "active", mustChangePassword: false } });
      await check("login", 401, { body: JSON.stringify({ email: "temporary@example.test", password: demoPassword }) });
      await check("logout", 204, { ...changed, body: "{}" });
      await check("currentUser", 401, changed);
    }, 20000);

    it("expires sessions at their deadline and rejects viewer membership changes", async () => {
      const jordan = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "jordan@example.test", password: demoPassword })
      }));
      await check("addMember", 403, { ...jordan, body: JSON.stringify({ email: "alex@example.test", role: "owner" }) });
      await check("updateMember", 403, { ...jordan, body: JSON.stringify({ role: "viewer" }) });
      await check("removeMember", 403, jordan);
      await check("listMembers", 403, { ...jordan, id: "workspace-restricted" });
      timestamp = "2026-11-26T03:53:57.588Z";
      await check("currentUser", 200, jordan);
      timestamp = "2026-11-26T03:53:57.589Z";
      await check("currentUser", 401, jordan);
      await check("listAgents", 401, jordan);
    }, 20000);

    it("sets and clears session cookies with runtime-appropriate protections", async () => {
      const response = await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      });
      const sessionCookie = response.cookies.find((cookie) => cookie.startsWith("agentcontext_session="));
      const csrfCookie = response.cookies.find((cookie) => cookie.startsWith("agentcontext_csrf="));
      expect(sessionCookie).toContain("Path=/");
      expect(sessionCookie).toContain("SameSite=Strict");
      expect(sessionCookie).toContain("Max-Age=28800");
      expect(sessionCookie?.includes("HttpOnly")).toBe(mode === "simulated");
      expect(csrfCookie).toContain("SameSite=Strict");
      expect(csrfCookie).not.toContain("HttpOnly");
      const cleared = await checkResponse("logout", 204, { ...session(response), body: "{}" });
      expect(cleared.cookies).toHaveLength(2);
      for (const cookie of cleared.cookies) expect(cookie).toContain("Max-Age=0");
    }, 20000);

    it("uses generic login failures, rejects suspended users, and throttles", async () => {
      const wrong = await check("login", 401, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
      const missing = await check("login", 401, { body: JSON.stringify({ email: "unknown@example.test", password: "wrong" }) });
      expect(ApiError.parse(wrong).message).toBe(ApiError.parse(missing).message);
      await check("login", 401, { body: JSON.stringify({ email: "suspended@example.test", password: demoPassword }) });
      await check("login", 401, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
      await check("login", 401, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
      await check("login", 429, { body: JSON.stringify({ email: "daniel@example.test", password: "wrong" }) });
    }, 20000);

    it("ignores forged role headers, filters denied agents and blocks guessed identifiers", async () => {
      await check("listAgents", 401, { principal: "owner", cookie: "agentcontext_session=invalid" });
      const taylor = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "taylor@example.test", password: demoPassword })
      }));
      const agents = await check("listAgents", 200, { ...taylor, principal: "owner" }) as { data: { id: string }[] };
      expect(agents.data.map((item) => item.id)).not.toContain("agent-lambda-investigator");
      await check("getAgent", 403, { ...taylor, principal: "owner" });
      await check("getAgent", 403, { ...taylor, id: "workspace-restricted", agentId: "agent-restricted-auditor", principal: "owner" });
      await check("createAgent", 403, {
        ...taylor, principal: "owner", body: JSON.stringify({ name: "Escalation", archetype: "workflow" })
      });
    }, 20000);

    it("creates and reads workspace-scoped state, then resets ids and seed", async () => {
      const initial = await check("listAgents", 200, { principal: owner }) as { data: { id: string }[] };
      const body = JSON.stringify({ name: "New Agent", archetype: "workflow" });
      const first = await check("createAgent", 201, { principal: owner, body }) as { data: { id: string; workspaceId: string } };
      expect(first.data.workspaceId).toBe("workspace-platform");
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(initial.data.length + 1);
      await check("resetDemo", 204, { principal: owner, body: "{}" });
      expect((await check("listAgents", 200, { principal: owner }) as { data: unknown[] }).data).toHaveLength(initial.data.length);
      const second = await check("createAgent", 201, { principal: owner, body }) as { data: { id: string } };
      expect(second.data.id).toBe(first.data.id);
    });

    it("rejects missing and invalid identities on protected operations", async () => {
      for (const operation of ["listAgents", "createAgent", "resetDemo"] as const) {
        for (const identity of [undefined, "invalid"]) {
          const options = { ...(identity ? { principal: identity } : {}), ...(operation === "listAgents" ? {} : { body: "{}" }) };
          expect(ApiError.parse(await check(operation, 401, options)).code).toBe("UNAUTHORIZED");
        }
      }
    });

    it("distinguishes read, create and reset permissions", async () => {
      const login = async (name: string) => session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: `${name}@example.test`, password: demoPassword })
      }));
      const viewer = await login("jordan");
      const editor = await login("alex");
      const workspaceOwner = await login("daniel");
      await check("listAgents", 200, viewer);
      await check("listAgents", 403, { ...viewer, id: "workspace-restricted" });
      await check("createAgent", 403, { ...viewer, body: JSON.stringify({ name: "Denied", archetype: "workflow" }) });
      await check("createAgent", 201, { ...editor, body: JSON.stringify({ name: "Editor", archetype: "workflow" }) });
      await check("resetDemo", 403, { ...editor, body: "{}" });
      expect((await check("listAgents", 200, workspaceOwner) as { data: unknown[] }).data).toHaveLength(3);
      expect((await check("listAgents", 200, { ...workspaceOwner, id: "workspace-restricted" }) as { data: unknown[] }).data).toHaveLength(1);
    });

    it("returns missing workspace and duplicate errors", async () => {
      const credentials = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      await check("listAgents", 404, { ...credentials, id: "missing" });
      await check("createAgent", 404, { ...credentials, id: "missing", body: JSON.stringify({ name: "Test", archetype: "workflow" }) });
      await check("createAgent", 409, { ...credentials, body: JSON.stringify({ name: "lambda investigator", archetype: "workflow" }) });
    });

    it("rejects invalid and malformed JSON consistently", async () => {
      const agentOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      const organisationOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      for (const operation of ["createAgent", "resetDemo"] as const) {
        const credentials = operation === "createAgent" ? agentOwner : organisationOwner;
        expect(ApiError.parse(await check(operation, 400, { ...credentials, body: "{" })).message).toBe("Request body must be valid JSON");
        expect(ApiError.parse(await check(operation, 400, { ...credentials, body: "" })).message).toBe("Request body must be valid JSON");
        await check(operation, 400, { ...credentials, body: "null" });
        await check(operation, 400, { ...credentials, body: "[]" });
      }
      await check("createAgent", 400, { ...agentOwner, body: JSON.stringify({ name: "", archetype: "workflow" }) });
      await check("resetDemo", 400, { ...organisationOwner, body: JSON.stringify({ extra: true }) });
    });

    it("distinguishes unsupported media types and oversized requests", async () => {
      const agentOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "daniel@example.test", password: demoPassword })
      }));
      const organisationOwner = session(await checkResponse("login", 200, {
        body: JSON.stringify({ email: "olivia@example.test", password: demoPassword })
      }));
      for (const operation of ["createAgent", "resetDemo"] as const) {
        const credentials = operation === "createAgent" ? agentOwner : organisationOwner;
        expect(ApiError.parse(await check(operation, 415, {
          ...credentials, body: "{}", contentType: "application/xml"
        })).code).toBe("UNSUPPORTED_MEDIA_TYPE");
        expect(ApiError.parse(await check(operation, 413, {
          ...credentials, body: `"${"x".repeat(1024 * 1024)}"`
        })).code).toBe("PAYLOAD_TOO_LARGE");
        expect(ApiError.parse(await check(operation, 413, {
          ...credentials, body: "x".repeat(1024 * 1024 + 1), contentType: "application/xml"
        })).code).toBe("PAYLOAD_TOO_LARGE");
      }
    });

    it("returns request-specific ids and validates internal errors", async () => {
      const first = ApiError.parse(await check("listAgents", 401));
      const second = ApiError.parse(await check("listAgents", 401));
      expect(first.requestId).not.toBe(second.requestId);
      failClock = true;
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(ApiError.parse(await check("health", 500)).code).toBe("INTERNAL");
        expect(log).toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    if (mode === "mock") {
      it("fails closed for unhandled requests", async () => {
        await expect(fetch("http://agentcontext.test/api/v1/unhandled")).rejects.toThrow();
      });
    }
  });
}
