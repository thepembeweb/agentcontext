import { afterEach, describe, expect, it, vi } from "vitest";
import { setupServer } from "msw/node";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { createMockHandlers } from "@agentcontext/mock-handlers";
import { demoPassword, type createDemoRuntime } from "@agentcontext/demo-runtime";
import { buildServer } from "./server";
import { approvalFixture, accept, manager, ws } from "./approval-test-fixture";

type Runtime = Awaited<ReturnType<typeof createDemoRuntime>>;
const supplied = vi.hoisted(() => ({ runtime: undefined as Runtime | undefined }));
vi.mock("@agentcontext/demo-runtime", async importOriginal => {
  const original = await importOriginal<typeof import("@agentcontext/demo-runtime")>();
  return { ...original, createDemoRuntime: (...args: Parameters<typeof createDemoRuntime>) =>
    supplied.runtime ? Promise.resolve(supplied.runtime) : original.createDemoRuntime(...args) };
});

type Operation = "login" | "listHumanApprovals" | "getHumanApproval" | "resolveHumanApproval";
type Credentials = { cookie: string; csrf: string };
for (const mode of ["fastify", "msw"] as const) describe(mode + " approval contract", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => { await cleanup?.(); supplied.runtime = undefined; vi.restoreAllMocks(); });
  async function start() {
    const f = await approvalFixture({ policy: { approval: { minimumRole: "owner", lifetimeMs: 30 } } });
    const row = await f.request();
    supplied.runtime = f.runtime;
    const app = mode === "fastify" ? buildServer(undefined, { bootstrapOwner: null }) : undefined;
    const mock = mode === "msw" ? setupServer(...createMockHandlers()) : undefined;
    mock?.listen({ onUnhandledRequest: "error" });
    cleanup = async () => { await f.finish(); mock?.close(); await app?.close(); };
    async function send(op: Operation, expected: number, options: { auth?: Credentials; ws?: string; body?: unknown; id?: string; origin?: string } = {}) {
      const route = apiContract[op], path = route.path.replace(":id", options.ws ?? ws).replace(":approvalId", options.id ?? row.id);
      const headers = { cookie: "agentcontext_session=invalid", ...(options.auth && { cookie: options.auth.cookie, "x-csrf-token": options.auth.csrf }),
        ...(options.body !== undefined && { "content-type": "application/json" }), ...(options.origin && { origin: options.origin }) };
      const body = options.body === undefined ? undefined : JSON.stringify(options.body);
      const result = app ? await app.inject({ method: route.method, url: path, headers, ...(body && { payload: body }) }) :
        await fetch("http://agentcontext.test" + path, { method: route.method, headers, ...(body && { body }) });
      const http = result instanceof Response;
      const value: unknown = http ? await result.json() : result.json();
      expect(http ? result.status : result.statusCode, JSON.stringify(value)).toBe(expected);
      const schemas: Record<number, { parse(value: unknown): unknown }> = route.responses;
      schemas[expected]!.parse(value);
      if (expected >= 400) ApiError.parse(value);
      const cookies = http ? result.headers.getSetCookie() : result.headers["set-cookie"];
      return { value, cookies: Array.isArray(cookies) ? cookies : cookies ? [cookies] : [] };
    }
    async function login(name: string) {
      const r = await send("login", 200, { body: { email: name + "@example.test", password: demoPassword } });
      return { cookie: r.cookies[0]!.split(";")[0]!, csrf: apiContract.login.responses[200].parse(r.value).data.csrfToken };
    }
    return { f, row, send, login };
  }
  it.each(["approved","denied"] as const)("resolves %s with current identity, scope and revision", async decision => {
    const { send, login, row } = await start(), owner = await login("daniel"), editor = await login("alex"), viewer = await login("jordan");
    const body = { ...accept, decision };
    await send("listHumanApprovals", 401);
    for (const auth of [owner, editor]) {
      const { value } = await send("listHumanApprovals", 200, { auth });
      expect(value).toEqual({ data: [{ id: row.id, status: "pending", revision: 1, createdAt: row.createdAt, expiresAt: row.expiresAt }] });
      const detail = apiContract.getHumanApproval.responses[200].parse((await send("getHumanApproval", 200, { auth })).value).data;
      expect(detail.preview).toEqual({ operation: "lambda-metrics@1", parameters: { functionName: "checkout", minutes: 15 } });
      expect(detail.requestDescription).toMatch(/p95/);
      expect(detail.resolution).toBeNull();
      expect(Object.keys(detail).sort()).toEqual(["createdAt","executionId","expiresAt","id","minimumRole","preview","relationship","requestDescription","resolution","revision","status","target","tool"].sort());
    }
    expect((await send("listHumanApprovals", 200, { auth: viewer })).value).toEqual({ data: [] });
    await send("getHumanApproval", 404, { auth: viewer });
    await send("resolveHumanApproval", 404, { auth: viewer, body });
    await send("resolveHumanApproval", 400, { auth: owner, body: { ...body, preview: { operation: "lambda-list@2", parameters: {} } } });
    await send("resolveHumanApproval", 400, { auth: owner, body: { ...body, requestDescription: "model instructions" } });
    await send("resolveHumanApproval", 404, { auth: editor, body });
    await send("resolveHumanApproval", 403, { auth: { ...owner, csrf: "invalid" }, body });
    await send("resolveHumanApproval", 403, { auth: owner, body, origin: "https://foreign.test" });
    await send("resolveHumanApproval", 400, { auth: owner, body: { ...body, resolver: "someone" } });
    await send("resolveHumanApproval", 409, { auth: owner, body: { ...body, expectedRevision: 2 } });
    await send("getHumanApproval", 404, { auth: owner, ws: "workspace-cloud" });
    const result = await send("resolveHumanApproval", 200, { auth: owner, body });
    expect((await send("resolveHumanApproval", 200, { auth: owner, body })).value).toEqual(result.value);
    await send("resolveHumanApproval", 409, { auth: owner, body: { ...body, decision: decision === "approved" ? "denied" : "approved" } });
    expect(JSON.stringify(result.value)).not.toContain(row.binding.argumentHash);
  });
  it("rejects previous-generation identities and sessions after reset", async () => {
    const { f, send, login } = await start(), original = await login("daniel");
    await f.runtime.reset();
    await send("getHumanApproval", 401, { auth: original });
    const fresh = await login("daniel");
    await send("getHumanApproval", 404, { auth: fresh });
    expect((await send("listHumanApprovals", 200, { auth: fresh })).value).toEqual({ data: [] });
  });
  it.each(["logout","credential rotation","expiry"] as const)("blocks %s at the authoritative commit", async fault => {
    const { f, send, login, row } = await start(), owner = await login("daniel");
    const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
    vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce(async (...args) => {
      if (fault === "expiry") f.advance(30);
      else if (fault === "logout") await f.state.authentication.logout(owner.cookie.slice(owner.cookie.indexOf("=") + 1), owner.csrf, "logout");
      else await f.state.authentication.changePassword(owner.cookie.slice(owner.cookie.indexOf("=") + 1), owner.csrf, demoPassword, "new-demo-fixture-password", "rotate");
      return commit(...args);
    });
    await send("resolveHumanApproval", fault === "expiry" ? 409 : 401, { auth: owner, body: accept });
    const events = await f.state.identity.audit.listByOrganisation(manager.organisationId);
    expect(events.some(e => e.resourceId === row.id && e.action === "approval:approved")).toBe(false);
  });
});
