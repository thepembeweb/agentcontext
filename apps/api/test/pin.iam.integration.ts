import { expect, it, vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import type { ResourceGrant } from "@agentcontext/domain";
import { IamPlatform, IamState } from "@agentcontext/adapters-mongodb";
import { clock, event } from "../../../packages/adapters-mongodb/test/fixtures";
import { openDurableIam } from "../src/durable-iam";
import type { PermissionPin } from "../src/current-iam";
import { fixture, identity, latch, options, org } from "./iam-fixture";
import { login } from "./iam-conformance";

async function knowledgeFixture() {
  const f = await fixture();
  try {
    const headers = await login(f.app);
    const created = await f.app.inject({ method: "POST", url: apiContract.createWorkspace.path, headers,
      payload: { type: "knowledge", name: "Pin integrity", description: "" } });
    const ws = apiContract.createWorkspace.responses[201].parse(created.json()).data.id;
    const actor = await identity(f, headers.cookie, ws);
    const scope = {
      resource: { workspaceId: ws, type: "knowledge-document" as const, id: "doc" },
      parentResource: { workspaceId: ws, type: "knowledge-collection" as const, id: "collection" },
      sourceResource: { workspaceId: ws, type: "knowledge-source" as const, id: "source" }
    };
    const disclose = () => f.host.current.disclose(actor, "knowledge:update", async () => ({ scope, value: "fixture document" }));
    return { ...f, actor, scope, headers, ws, disclose };
  } catch (error) { await f.close(); throw error; }
}
type Fixture = Awaited<ReturnType<typeof knowledgeFixture>>;

// Pause the real repository read immediately before it reaches MongoDB. No production hooks or sleeps.
async function duringRead<T>(collection: "iam_memberships" | "iam_changes", run: () => Promise<T>, change: () => void) {
  const entered = latch(), resume = latch();
  const { list, one } = IamState.prototype;
  function intercept<R>(name: string, read: () => Promise<R>) {
    if (name !== collection) return read();
    entered.release();
    return resume.wait.then(read);
  }
  const hook = collection === "iam_changes"
    ? vi.spyOn(IamState.prototype, "list").mockImplementation(function<K extends Parameters<typeof list>[0]>(
      this: IamState, name: K, filter: Parameters<typeof list>[1]
    ) { return intercept(name, () => list.bind(this)(name, filter)); })
    : vi.spyOn(IamState.prototype, "one").mockImplementation(function<K extends Parameters<typeof one>[0]>(
      this: IamState, name: K, filter: Parameters<typeof one>[1]
    ) { return intercept(name, () => one.bind(this)(name, filter)); });
  try {
    const pending = run();
    await Promise.race([entered.wait, pending.then(() => { throw new Error("Expected repository read"); })]);
    change();
    resume.release();
    return await pending;
  } finally { resume.release(); hook.mockRestore(); }
}

async function grantChange(f: Fixture, id: string, ref: typeof f.scope[keyof typeof f.scope],
  action: "knowledge:read" | "knowledge:update", operation: "add" | "remove", role?: "owner" | "viewer") {
  const grant: ResourceGrant = { id, workspaceId: f.ws, resourceId: ref.id, resourceType: ref.type,
    effect: "deny", actions: [action], expiresAt: null, subjectType: role ? "workspace-role" : "user",
    subjectId: role ?? f.actor.principalId, createdBy: f.actor.principalId, createdAt: clock.now().toISOString() };
  const audit = { ...event(id+"-"+operation), organisationId: org, workspaceId: f.ws, actorId: f.actor.principalId,
    action: "resource-grant:"+operation, resourceType: "resource-grant", resourceId: id, metadata: {} };
  await f.runtime.transaction("pin-fixture-grant", async tx => {
    const state = new IamState(tx, org), platform = new IamPlatform(state), revision = await state.revision();
    if (operation === "add") expect(await platform.addGrant(grant, audit, revision)).toBe("created");
    else expect(await platform.removeGrant(f.ws, id, audit, revision)).toBe("updated");
  });
}

it("captures attribution at admission and freezes all evaluated proof fields", async () => {
  const f = await knowledgeFixture();
  try {
    const actor = structuredClone(f.actor), scope = structuredClone(f.scope);
    const held = latch(), entered = latch();
    const pending = f.host.current.disclose(f.actor, "knowledge:update", async () => {
      entered.release(); await held.wait;
      return { scope: f.scope, value: "fixture document" };
    });
    for (const key of Object.keys(actor) as (keyof typeof actor)[]) f.actor[key] = "discarded-input";
    try {
      await Promise.race([entered.wait, pending]);
      Object.assign(f.actor, { workspaceId: "released-workspace", principalId: "released-principal" });
    } finally { held.release(); }
    const result = await pending;
    expect(result.value).toBe("fixture document");
    expect(result.pin).toMatchObject({ actor, scope, role: "owner", action: "knowledge:update" });
    const expected = structuredClone(result.pin);
    Object.assign(f.actor, { sessionId: "released-session" });
    for (const ref of Object.values(f.scope)) ref.id = "discarded-scope";
    for (const item of [result.pin, result.pin.actor, result.pin.scope, ...Object.values(result.pin.scope)]) {
      expect(Object.isFrozen(item)).toBe(true);
      expect(Reflect.set(item, Object.keys(item)[0]!, "changed")).toBe(false);
    }
    expect(result.pin).toEqual(expected);
    expect(Object.isFrozen(f.actor)).toBe(false);
    expect(Object.isFrozen(f.scope.sourceResource)).toBe(false);
  } finally { await f.close(); }
});

it("keeps the captured session after logout even when its input object is reused", async () => {
  const f = await knowledgeFixture();
  try {
    expect((await f.app.inject({ method: "POST", url: apiContract.logout.path, headers: f.headers, payload: {} })).statusCode).toBe(204);
    const fresh = await login(f.app);
    const active = await identity(f, fresh.cookie, f.ws);
    const resolver = vi.fn(async () => ({ scope: f.scope, value: true }));
    const result = f.host.current.disclose(f.actor, "knowledge:update", resolver);
    f.actor.sessionId = active.sessionId;
    await expect(result).rejects.toThrow("not_found");
    expect(resolver).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("evaluates and returns the same three nested references across the first membership read", async () => {
  const f = await knowledgeFixture();
  try {
    const scope = structuredClone(f.scope);
    const result = await duringRead("iam_memberships", f.disclose, () => {
      for (const ref of Object.values(f.scope)) ref.id = "discarded-scope";
    });
    expect(result.pin.scope).toEqual(scope);
    expect(result.value).toBe("fixture document");
  } finally { await f.close(); }
});

it.each(["resource", "parentResource", "sourceResource"] as const)("keeps an original %s restriction", async key => {
  const f = await knowledgeFixture();
  try {
    await grantChange(f, "restriction", f.scope[key], key === "sourceResource" ? "knowledge:read" : "knowledge:update", "add");
    await expect(duringRead("iam_memberships", f.disclose, () => { f.scope[key].id = "discarded-scope"; })).rejects.toThrow("not_found");
    expect(await f.db.collection("iam_grants").countDocuments({ workspaceId: f.ws })).toBe(1);
  } finally { await f.close(); }
});

it("reads stable historical evidence through a fresh host and excludes unrelated grant changes", async () => {
  const f = await knowledgeFixture();
  try {
    const { pin } = await f.disclose();
    expect(pin.revision).toBe(3);
    for (const operation of ["add", "remove"] as const) {
      await grantChange(f, "source-read", f.scope.sourceResource, "knowledge:read", operation, "owner");
      await grantChange(f, "source-update", f.scope.sourceResource, "knowledge:update", operation);
      await grantChange(f, "other-role", f.scope.resource, "knowledge:update", operation, "viewer");
      if (operation === "add") await expect(f.disclose()).rejects.toThrow("not_found");
    }
    expect((await f.disclose()).value).toBe("fixture document");
    const other = await openDurableIam(f.config, options);
    try {
      const original = structuredClone(pin);
      const supplied = structuredClone(pin);
      const rows = await duringRead("iam_changes", () => other.current.changesSince(supplied), () => {
        Object.assign(supplied.actor, { organisationId: "unused", workspaceId: "unused", principalId: "unused", sessionId: "unused" });
        Object.assign(supplied, { role: "viewer", action: "knowledge:read", revision: 1, validUntil: 1 });
        for (const ref of Object.values(supplied.scope)) Object.assign(ref, { id: "unused" });
      });
      expect(rows.map(row => [row.revision, row.operation, row.resourceId])).toEqual([
        [pin.revision+1, "resource-grant:add", "source"], [pin.revision+4, "resource-grant:remove", "source"]
      ]);
      expect(await other.current.changesSince(pin)).toEqual(rows);
      expect(pin).toEqual(original);
      expect(await f.db.collection("iam_changes").countDocuments({ organisationId: org, revision: { $gt: pin.revision } })).toBe(6);
      expect(await f.db.collection("iam_grants").countDocuments({ workspaceId: f.ws })).toBe(0);
    } finally { await other.close(); }
  } finally { await f.close(); }
});

it("pins the history interval before admission and keeps individual logouts session-scoped", async () => {
  const f = await knowledgeFixture();
  try {
    const { pin } = await f.disclose();
    const second = await login(f.app);
    const logout = (headers: typeof second) => f.app.inject({ method: "POST", url: apiContract.logout.path, headers, payload: {} });
    expect((await logout(second)).statusCode).toBe(204);
    expect(await f.host.current.changesSince(pin)).toEqual([]);
    expect((await f.disclose()).value).toBe("fixture document");
    expect((await logout(f.headers)).statusCode).toBe(204);
    const supplied = structuredClone(pin);
    const pending = f.host.current.changesSince(supplied);
    Object.assign(supplied, { revision: pin.revision+2 });
    Object.assign(supplied.actor, { sessionId: "released-session", principalId: "released-principal", workspaceId: "released-workspace" });
    expect((await pending).map(row => [row.revision, row.sessionId, row.operation])).toEqual([
      [pin.revision+2, pin.actor.sessionId, "logout"]
    ]);
    expect(await f.db.collection("iam_changes").countDocuments({ organisationId: org, revision: { $gt: pin.revision } })).toBe(2);
    await expect(f.disclose()).rejects.toThrow("not_found");
  } finally { await f.close(); }
});

it("rejects malformed, foreign and unsupported history pins and invalid disclosure permissions", async () => {
  const f = await knowledgeFixture();
  try {
    const { pin } = await f.disclose();
    const badScope = (overrides: object) => ({ ...pin, scope: { ...pin.scope, ...overrides } });
    const invalid = [
      null, { ...pin, actor: { workspaceId: f.ws } }, { ...pin, actor: { ...pin.actor, organisationId: "foreign" } },
      { ...pin, revision: 0 }, { ...pin, revision: 1.5 }, { ...pin, revision: pin.revision+1 }, { ...pin, role: "unknown" },
      { ...pin, action: "made-up" }, { ...pin, action: "agent:read" }, { ...pin, validUntil: Infinity },
      badScope({ resource: { ...f.scope.resource, id: "" } }), badScope({ resource: { ...f.scope.resource, type: "unknown" } }),
      badScope({ resource: { ...f.scope.resource, workspaceId: "foreign" } }), badScope({ parentResource: undefined }),
      badScope({ parentResource: f.scope.sourceResource }), badScope({ sourceResource: { ...f.scope.sourceResource, workspaceId: "foreign" } })
    ];
    for (const candidate of invalid) {
      await expect(async () => f.host.current.changesSince(candidate as PermissionPin)).rejects.toThrow("invalid_input");
    }
    const resolve = vi.fn(async () => ({ scope: f.scope, value: true }));
    await expect(f.host.current.disclose(f.actor, "made-up" as PermissionPin["action"], resolve)).rejects.toThrow("invalid_input");
    await expect(f.host.current.disclose({ ...f.actor, organisationId: "foreign" }, "knowledge:update", resolve)).rejects.toThrow("not_found");
    expect(resolve).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
