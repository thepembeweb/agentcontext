import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiContract } from "@agentcontext/contracts";
import type { LightMyRequestResponse } from "fastify";
import { demoPassword } from "@agentcontext/demo-runtime";
import { createBootstrap, openIdentityStore, readBootstrapIdentity } from "./bootstrap";
import { ScryptPasswordHasher } from "./security";
import { buildServer } from "./server";
import { rejectQaMode } from "./qa-environment";
import { createQaNamespace } from "./qa-namespace";

const account = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, userInfo: () => ({ ...os.userInfo(), homedir: account.home }) };
});

const env = { AGENTCONTEXT_QA_MODE: "true" };
let home: string;
let path: string;
let identity: string;
let marker: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentcontext-qa-test-"));
  account.home = home;
  path = join(home, ".agentcontext-qa");
  identity = join(path, "identity.json");
  marker = join(path, "fixture.json");
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

async function readMarker() {
  return JSON.parse(await readFile(marker, "utf8")) as { owner: string; fixtureVersion: number; initializationId: string; namespaceVersion: number; profileId: string };
}

describe("isolated QA seed and inspection", () => {
  it("dry-runs without writing and initializes exactly once under concurrent requests", async () => {
    const namespace = createQaNamespace(home);
    expect(await namespace.seed(env, "full", true)).toBe("would-initialize");
    expect(await readdir(home)).toEqual([]);
    const requests = await Promise.allSettled([namespace.seed(env, "full"), namespace.seed(env, "full")]);
    expect(requests.filter(result => result.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    const before = await readFile(identity);
    const initial = await readMarker();
    expect(initial).toMatchObject({ namespaceVersion: 2, initializationId: expect.any(String) });
    expect(await namespace.seed(env, "full")).toBe("already-configured");
    expect(await readMarker()).toEqual(initial);
    expect((await readFile(identity)).equals(before)).toBe(true);
    await expect(readBootstrapIdentity(identity, initial.initializationId)).resolves.toMatchObject({
      accounts: [{ user: { email: "qa-owner@example.test" } }]
    });
    await expect(readBootstrapIdentity(identity)).rejects.toThrow("invalid persistent identity state");
    expect(await readdir(path)).toEqual(["fixture.json", "identity.json"]);
  });

  it("reports safe expected fixtures and refuses an implicit profile change", async () => {
    const namespace = createQaNamespace(home);
    await namespace.seed(env, "full");
    const state = await namespace.inspect(env);
    expect(state).toMatchObject({ initialization: "configured", profile: { id: "full" }, locked: false });
    expect(JSON.stringify(state)).not.toMatch(/passwordHash|csrfToken|sessionToken|initializationId|scrypt\$/u);
    expect(JSON.stringify(state)).not.toContain(demoPassword);
    await expect(namespace.seed(env, "blank")).rejects.toThrow("differs from the prepared profile");
    await expect(namespace.inspect({ ...env, AGENTCONTEXT_QA_PROFILE: "unknown" })).rejects.toThrow("Unknown QA profile");
  });

  it("publishes no marker or identity after interrupted preparation and permits a retry", async () => {
    const namespace = createQaNamespace(home, { hash: async () => { throw new Error("interrupted"); }, verify: async () => false });
    await expect(namespace.seed(env, "full")).rejects.toThrow("interrupted");
    expect(await readdir(home)).toEqual([]);
    expect(await createQaNamespace(home).seed(env, "full")).toBe("initialized");
  });

  it.each([{ owner: "customer" }, { fixtureVersion: 2 }])("rejects a conflicting marker without replacing it", async patch => {
    const namespace = createQaNamespace(home);
    await namespace.seed(env, "full");
    const raw = JSON.stringify({ ...await readMarker(), ...patch });
    await writeFile(marker, raw);
    await expect(namespace.reset(env, "blank", true)).rejects.toThrow("QA namespace ownership");
    expect(await readFile(marker, "utf8")).toBe(raw);
  });
});

describe("QA environment and reset isolation", () => {
  it("preserves normal and isolated identity bytes through a confirmed profile replacement", async () => {
    const normal = join(home, ".agentcontext", "bootstrap.json");
    await mkdir(join(home, ".agentcontext"));
    await writeFile(normal, "normal identity sentinel");
    const namespace = createQaNamespace(home);
    await expect(namespace.reset(env, "blank", true)).rejects.toThrow("existing marked namespace");
    await namespace.seed(env, "full");
    const before = await readFile(identity);
    const initial = await readMarker();
    await expect(namespace.reset(env, "blank", false)).rejects.toThrow("Confirm");
    await namespace.reset(env, "blank", true);
    expect((await readFile(identity)).equals(before)).toBe(true);
    expect(await readFile(normal, "utf8")).toBe("normal identity sentinel");
    expect(await namespace.inspect(env)).toMatchObject({ profile: { id: "blank" } });
    expect(await readMarker()).toEqual({ ...initial, profileId: "blank" });
  });

  it("refuses unmarked data and directory redirection", async () => {
    const outside = join(home, "ordinary");
    await mkdir(outside);
    const sentinel = join(outside, "sentinel");
    await writeFile(sentinel, "ordinary data");
    await symlink(outside, path, process.platform === "win32" ? "junction" : "dir");
    const namespace = createQaNamespace(home);
    await expect(namespace.reset(env, "blank", true)).rejects.toThrow("redirected path");
    expect(await readFile(sentinel, "utf8")).toBe("ordinary data");
    await unlink(path);
    await mkdir(path, { mode: 0o700 });
    await expect(namespace.seed(env, "full")).rejects.toThrow("marker or identity is missing");
    expect(await readdir(path)).toEqual([]);
  });

  it("refuses reset with a held QA lease or identity lock", async () => {
    const namespace = createQaNamespace(home);
    await namespace.seed(env, "full");
    const active = await namespace.openRuntime(env, "mock");
    try {
      await expect(namespace.reset(env, "blank", true)).rejects.toThrow("locked");
      expect(await namespace.inspect(env)).toMatchObject({ locked: true });
    } finally { await active.release(); }
    await writeFile(identity + ".lock", "identity lock", { mode: 0o600 });
    await expect(namespace.reset(env, "blank", true)).rejects.toThrow("identity is locked");
    expect(await namespace.inspect(env)).toMatchObject({ profile: { id: "full" } });
  });

  it.each([{ NODE_ENV: "production" }, { AWS_ACCEPTANCE_RUN_ID: "fixture" }, { GITHUB_ACCEPTANCE_DATABASE: "fixture" },
    { AGENTCONTEXT_BOOTSTRAP_PATH: "bootstrap.json" }, { OPENAI_API_KEY: "synthetic-canary" }, { AWS_PROFILE: "synthetic-canary" },
    { MONGODB_URI: "mongodb://localhost/qa" }, { JIRA_BASE_URL: "https://example.test" }])(
    "rejects incompatible configuration before creating any state", async patch => {
      await expect(createQaNamespace(home).seed({ ...env, ...patch }, "full")).rejects.toThrow();
      expect(await readdir(home)).toEqual([]);
    }
  );

  it("rejects implicit activation, invalid production compositions and alternate identity inputs", async () => {
    await expect(createQaNamespace(home).seed({}, "full")).rejects.toThrow("Explicit QA mode");
    expect(() => rejectQaMode(env)).toThrow("does not support QA mode");
    expect(() => buildServer(undefined, { environment: { ...env, NODE_ENV: "production" } })).toThrow("local development");
    expect(() => buildServer(undefined, { environment: env, identityPath: identity })).toThrow("isolated built-in");
    expect(await readdir(home)).toEqual([]);
  });
});


describe("QA initialization binding", () => {
  it("rejects a normal bootstrap with identical fixture identity fields at every QA entry point", async () => {
    const namespace = createQaNamespace();
    await namespace.seed(env, "full");
    const initial = await readMarker();
    const normal = join(home, ".agentcontext", "bootstrap.json");
    const sentinel = join(home, "ordinary-data.txt");
    await createBootstrap({ path: normal, email: "qa-owner@example.test", displayName: "QA Owner",
      password: "synthetic-unrelated-bootstrap", clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
      hasher: new ScryptPasswordHasher() });
    await writeFile(sentinel, "ordinary development data");
    const original = await readFile(normal);
    await copyFile(normal, identity);

    for (const operation of [
      () => namespace.inspect(env),
      () => namespace.seed(env, "full"),
      () => namespace.seed(env, "full", true),
      () => namespace.reset(env, "blank", true),
      () => namespace.openRuntime(env, "simulated")
    ]) {
      await expect(operation()).rejects.toThrow("initialization binding");
    }
    const server = buildServer(undefined, { environment: env });
    try { await expect(server.ready()).rejects.toThrow("initialization binding"); }
    finally { await server.close().catch(() => {}); }

    expect((await readFile(identity)).equals(original)).toBe(true);
    expect((await readFile(normal)).equals(original)).toBe(true);
    expect(await readFile(sentinel, "utf8")).toBe("ordinary development data");
    expect(await readMarker()).toEqual(initial);
    expect(await readdir(home)).not.toContain(".agentcontext-qa.lock");
  });

  it("rechecks the initialization binding while opening the locked identity store", async () => {
    const namespace = createQaNamespace();
    await namespace.seed(env, "minimal");
    const secondHome = join(home, "second-account");
    await mkdir(secondHome, { mode: 0o700 });
    await createQaNamespace(secondHome).seed(env, "minimal");
    const active = await namespace.openRuntime(env, "simulated");
    try {
      await copyFile(join(secondHome, ".agentcontext-qa", "identity.json"), identity);
      await expect(openIdentityStore(active.identityPath, active.initializationId)).rejects.toThrow("initialization binding");
      expect(await readdir(path)).toEqual(["fixture.json", "identity.json"]);
    } finally { await active.release(); }
    await expect(namespace.openRuntime(env, "mock")).rejects.toThrow("initialization binding");
  });

  it("fails closed for legacy markers and rejects a different or missing initialization ID", async () => {
    const namespace = createQaNamespace();
    await namespace.seed(env, "minimal");
    const markerData = await readMarker();
    const before = await readFile(identity);
    for (const [patch, error] of [
      [{ initializationId: undefined, namespaceVersion: undefined }, "Legacy QA namespace"],
      [{ initializationId: undefined }, "initialization binding"],
      [{ initializationId: "3ccb9e6b-4e7c-47f3-86db-6bbcb5695376" }, "initialization binding"]
    ] as const) {
      const raw = JSON.stringify({ ...markerData, ...patch });
      await writeFile(marker, raw);
      await expect(namespace.seed(env, "minimal")).rejects.toThrow(error);
      await expect(namespace.reset(env, "full", true)).rejects.toThrow(error);
      expect(await readFile(marker, "utf8")).toBe(raw);
      expect((await readFile(identity)).equals(before)).toBe(true);
    }
  });

  it("preserves the binding through Scrypt sign-in, account and policy changes, reset and restart", async () => {
    const namespace = createQaNamespace();
    await namespace.seed(env, "minimal");
    const initial = await readMarker();
    const ownerEmail = "qa-owner@example.test";
    const successorEmail = "qa-successor@example.test";
    const ownerPassword = "Synthetic-R01-owner-change!";
    const successorPassword = "Synthetic-R01-successor-change!";
    let server = buildServer(undefined, { environment: env });
    function authenticated(response: LightMyRequestResponse) {
      expect(response.statusCode).toBe(200);
      const { user, csrfToken } = apiContract.login.responses[200].parse(response.json()).data;
      const session = response.cookies.find(cookie => cookie.name === "agentcontext_session");
      if (!session) throw new Error("Missing authenticated session cookie");
      return { user, headers: { cookie: session.name + "=" + session.value, "x-csrf-token": csrfToken } };
    }
    const login = async (email: string, password: string) =>
      authenticated(await server.inject({ method: "POST", url: apiContract.login.path, payload: { email, password } }));
    const change = async (session: ReturnType<typeof authenticated>, currentPassword: string, newPassword: string) =>
      authenticated(await server.inject({ method: "POST", url: apiContract.changePassword.path, headers: session.headers,
        payload: { currentPassword, newPassword } }));
    const update = (session: ReturnType<typeof authenticated>, id: string, payload: Record<string, string>) =>
      server.inject({ method: "PATCH", url: apiContract.updateUser.path.replace(":id", id), headers: session.headers, payload });

    try {
      const owner = await login(ownerEmail, demoPassword);
      const changed = await change(owner, demoPassword, ownerPassword);
      expect((await update(changed, owner.user.id, { displayName: "Renamed QA Owner" })).statusCode).toBe(200);
      const daniel = await login("daniel@example.test", demoPassword);
      const invited = await server.inject({ method: "POST", url: apiContract.addMember.path.replace(":id", "workspace-platform"),
        headers: daniel.headers, payload: { email: successorEmail, role: "viewer" } });
      expect(invited.statusCode).toBe(201);
      const invite = apiContract.addMember.responses[201].parse(invited.json()).data;
      if (!invite.temporaryPassword) throw new Error("Missing synthetic invitation password");
      const successor = await login(successorEmail, invite.temporaryPassword);
      await change(successor, invite.temporaryPassword, successorPassword);
      expect((await update(changed, successor.user.id, { organisationRole: "organisation-owner" })).statusCode).toBe(200);
      const promoted = await login(successorEmail, successorPassword);
      expect((await update(promoted, owner.user.id, { organisationRole: "organisation-member" })).statusCode).toBe(200);
      const policy = await server.inject({ method: "PATCH", url: apiContract.updateOrganisationPublicationPolicy.path,
        headers: promoted.headers, payload: { expectedRequireIndependentReview: false, requireIndependentReview: true } });
      expect(policy.statusCode).toBe(200);
      expect(await namespace.inspect(env)).toMatchObject({ initialization: "configured", locked: true });
    } finally { await server.close(); }

    // There is no IAM email update endpoint. Exercise the supported persisted shape with a different email.
    const active = await namespace.openRuntime(env, "simulated");
    const store = await openIdentityStore(active.identityPath, active.initializationId);
    const changedEmail = "renamed-qa@example.test";
    try {
      const snapshot = await store.load();
      const original = snapshot.accounts.find(item => item.user.id === "user-olivia");
      if (!original) throw new Error("Missing QA owner record");
      original.user.email = changedEmail;
      await store.save(snapshot);
    } finally {
      await store.close();
      await active.release();
    }

    expect(await namespace.seed(env, "minimal")).toBe("already-configured");
    const persisted = await readFile(identity);
    await namespace.reset(env, "blank", true);
    expect((await readFile(identity)).equals(persisted)).toBe(true);
    expect(await readMarker()).toEqual({ ...initial, profileId: "blank" });

    server = buildServer(undefined, { environment: env });
    try {
      const restored = await login(changedEmail, ownerPassword);
      expect(restored.user).toMatchObject({ displayName: "Renamed QA Owner", organisationRole: "organisation-member" });
      const successor = await login(successorEmail, successorPassword);
      expect(successor.user.organisationRole).toBe("organisation-owner");
      const policy = await server.inject({ url: apiContract.getOrganisationPublicationPolicy.path, headers: successor.headers });
      expect(policy.statusCode).toBe(200);
      expect(policy.json()).toEqual({ data: { requireIndependentReview: true } });
    } finally { await server.close(); }
  }, 30000);
});
