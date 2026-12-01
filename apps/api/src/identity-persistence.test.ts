import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBootstrap, openIdentityStore } from "./bootstrap";
import { buildServer } from "./server";
import { ScryptPasswordHasher } from "./security";

const password = "Synthetic-demo-password-2026!";
const nextPassword = "Synthetic-updated-password-2026!";

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "agentcontext-identity-"));
  const path = join(directory, "identity.json");
  await createBootstrap({
    path, email: "olivia@example.test", displayName: "Olivia", password,
    clock: { now: () => new Date() }, hasher: new ScryptPasswordHasher()
  });
  return { path, directory };
}

type Server = ReturnType<typeof buildServer>;
async function login(app: Server, email: string, credential = password) {
  const response = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password: credential } });
  expect(response.statusCode).toBe(200);
  const cookies = response.headers["set-cookie"];
  const values = typeof cookies === "string" ? [cookies] : cookies ?? [];
  const cookie = values.find((value) => value.startsWith("agentcontext_session="))?.split(";")[0];
  if (!cookie) throw new Error("Missing session cookie");
  const body = response.json() as { data: { csrfToken: string } };
  return { cookie, "x-csrf-token": body.data.csrfToken };
}

describe("file-backed organisation identities", () => {
  it("persists publication restriction and audit across restart", async () => {
    const { directory, path } = await setup();
    let app: Server | undefined;
    try {
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const owner = await login(app, "olivia@example.test");
      expect((await app.inject({ method: "PATCH", url: "/api/v1/organisation/publication-policy", headers: owner,
        payload: { requireIndependentReview: true, expectedRequireIndependentReview: false } })).statusCode).toBe(200);
      await app.close();
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const restored = await login(app, "olivia@example.test");
      expect((await app.inject({ method: "GET", url: "/api/v1/organisation/publication-policy", headers: restored })).json())
        .toEqual({ data: { requireIndependentReview: true } });
      expect((await app.inject({ method: "GET", url: "/api/v1/audit/events?limit=100", headers: restored })).body)
        .toContain("organisation:publication-policy:update");
    } finally {
      if (app) await app.close();
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);

  it("defaults missing publication restriction and rejects malformed persisted policy", async () => {
    const { directory, path } = await setup();
    try {
      const store = await openIdentityStore(path);
      await store.save(await store.load());
      await store.close();
      const saved = JSON.parse(await readFile(path, "utf8")) as { organisation: { publicationPolicy?: unknown } };
      delete saved.organisation.publicationPolicy;
      await writeFile(path, JSON.stringify(saved), "utf8");
      const legacy = await openIdentityStore(path);
      expect((await legacy.load()).organisation.publicationPolicy).toEqual({ requireIndependentReview: false });
      await legacy.close();
      saved.organisation.publicationPolicy = { requireIndependentReview: "false" };
      await writeFile(path, JSON.stringify(saved), "utf8");
      await expect(openIdentityStore(path)).rejects.toThrow("invalid persistent identity state");
    } finally {
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);

  it("persists connector policy and its audit across restart", async () => {
    const { directory, path } = await setup();
    let app: Server | undefined;
    try {
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const owner = await login(app, "olivia@example.test");
      expect((await app.inject({ method: "PATCH", url: "/api/v1/organisation/connector-policy", headers: owner,
        payload: { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true } })).statusCode).toBe(200);
      await app.close();
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const restored = await login(app, "olivia@example.test");
      expect((await app.inject({ method: "GET", url: "/api/v1/organisation/connector-policy", headers: restored })).json())
        .toEqual({ data: { allowIndependentConnectors: false } });
      const audit = await app.inject({ method: "GET", url: "/api/v1/audit/events?limit=100", headers: restored });
      expect(audit.body).toContain("organisation:connector-policy:update");
      expect(audit.body).toContain("previousAllowIndependentConnectors");
    } finally {
      if (app) await app.close();
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);

  it("defaults old organisation snapshots without accepting malformed connector policies", async () => {
    const { directory, path } = await setup();
    try {
      const store = await openIdentityStore(path);
      const snapshot = await store.load();
      await store.save(snapshot);
      await store.close();
      const saved = JSON.parse(await readFile(path, "utf8")) as { organisation: { connectorPolicy?: unknown } };
      delete saved.organisation.connectorPolicy;
      await writeFile(path, JSON.stringify(saved), "utf8");
      const legacy = await openIdentityStore(path);
      expect((await legacy.load()).organisation.connectorPolicy).toEqual({ allowIndependentConnectors: true });
      const invalidWrite: Awaited<ReturnType<typeof legacy.load>> = JSON.parse(JSON.stringify(saved));
      await expect(legacy.save(invalidWrite)).rejects.toThrow();
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(saved);
      await legacy.close();
      saved.organisation.connectorPolicy = { allowIndependentConnectors: "false" };
      await writeFile(path, JSON.stringify(saved), "utf8");
      await expect(openIdentityStore(path)).rejects.toThrow("invalid persistent identity state");
    } finally {
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);

  it("persists ownership, credentials and audit across reset and server restarts", async () => {
    const { directory, path } = await setup();
    let app: Server | undefined;
    try {
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const owner = await login(app, "olivia@example.test");
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-olivia", headers: owner,
        payload: { organisationRole: "organisation-member" } })).statusCode).toBe(409);
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-olivia", headers: owner,
        payload: { displayName: "Updated Olivia" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/api/v1/auth/change-password", headers: owner,
        payload: { currentPassword: password, newPassword: nextPassword } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: owner })).statusCode).toBe(401);
      const rotated = await login(app, "olivia@example.test", nextPassword);
      const current = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: rotated });
      const lastLoginAt = (current.json() as { data: { lastLoginAt: string | null } }).data.lastLoginAt;
      expect(lastLoginAt).not.toBeNull();
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-alex", headers: rotated,
        payload: { organisationRole: "organisation-owner" } })).statusCode).toBe(200);
      const alex = await login(app, "alex@example.test");
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-olivia", headers: alex,
        payload: { organisationRole: "organisation-member" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: rotated })).statusCode).toBe(401);
      await app.close();
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const afterRestart = await login(app, "alex@example.test");
      const users = await app.inject({ method: "GET", url: "/api/v1/users", headers: afterRestart });
      expect(users.json()).toMatchObject({ data: expect.arrayContaining([
        expect.objectContaining({ id: "user-olivia", displayName: "Updated Olivia", organisationRole: "organisation-member", lastLoginAt }),
        expect.objectContaining({ id: "user-alex", organisationRole: "organisation-owner" })
      ]) });
      await login(app, "olivia@example.test", nextPassword);
      const credentialReset = await app.inject({ method: "POST", url: "/api/v1/users/user-olivia/reset-credentials",
        headers: afterRestart, payload: {} });
      expect(credentialReset.statusCode).toBe(200);
      const temporary = (credentialReset.json() as { data: { temporaryPassword: string } }).data.temporaryPassword;
      const temporarySession = await login(app, "olivia@example.test", temporary);
      expect((await app.inject({ method: "POST", url: "/api/v1/auth/change-password", headers: temporarySession,
        payload: { currentPassword: temporary, newPassword: nextPassword } })).statusCode).toBe(200);
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-olivia", headers: afterRestart,
        payload: { status: "suspended" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/api/v1/demo/reset", headers: afterRestart, payload: {expectedGeneration:1,expectedRevision:0} })).statusCode).toBe(204);
      const afterReset = await login(app, "alex@example.test");
      expect((await app.inject({ method: "GET", url: "/api/v1/users", headers: afterReset })).json()).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ id: "user-olivia", status: "suspended", organisationRole: "organisation-member" })])
      });
      const audit = await app.inject({ method: "GET", url: "/api/v1/audit/events?limit=100", headers: afterReset });
      expect(audit.body).toContain("owner-audit-2");
      expect(audit.body).toContain("owner-audit-3");
      expect(audit.body).toContain("owner-audit-4");
      expect(audit.body).toContain("previousOrganisationRole");
      expect(audit.body).toContain("suspended");
      for (const secret of [password, nextPassword, temporary, "passwordHash", "csrfSecretHash", "secretHash"]) expect(audit.body).not.toContain(secret);
      await app.close();
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      expect((await app.inject({ method: "POST", url: "/api/v1/auth/login",
        payload: { email: "olivia@example.test", password: nextPassword } })).statusCode).toBe(401);
      await login(app, "alex@example.test");
      const disk = await readFile(path, "utf8");
      expect(disk).not.toContain(password);
      expect(disk).not.toContain(nextPassword);
    } finally {
      if (app) await app.close();
      await unlink(path);
      await rmdir(directory);
    }
  }, 30000);

  it("rejects concurrent access and does not apply a failed persistent update", async () => {
    const { directory, path } = await setup();
    const app = buildServer(undefined, { identityPath: path });
    const logger = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await app.ready();
      await expect(openIdentityStore(path)).rejects.toMatchObject({ code: "EEXIST" });
      const owner = await login(app, "olivia@example.test");
      const original = await readFile(path, "utf8");
      await writeFile(path, "changed externally", "utf8");
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-alex", headers: owner,
        payload: { organisationRole: "organisation-owner" } })).statusCode).toBe(500);
      expect((await app.inject({ method: "GET", url: "/api/v1/users", headers: owner })).statusCode).toBe(500);
      expect(await readFile(path, "utf8")).toBe("changed externally");
      await writeFile(path, original, "utf8");
      const users = await app.inject({ method: "GET", url: "/api/v1/users", headers: owner });
      expect(users.json()).toMatchObject({ data: expect.arrayContaining([
        expect.objectContaining({ id: "user-alex", organisationRole: "organisation-member" })
      ]) });
    } finally {
      logger.mockRestore();
      await app.close();
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);

  it("fails closed for missing or corrupt persistent identity", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentcontext-identity-invalid-"));
    const path = join(directory, "identity.json");
    try {
      await expect(openIdentityStore(path)).rejects.toThrow("run pnpm auth:bootstrap");
      await writeFile(path, "{", "utf8");
      await expect(openIdentityStore(path)).rejects.toThrow("not valid JSON");
      expect(await readFile(path, "utf8")).toBe("{");
    } finally {
      await unlink(path);
      await rmdir(directory);
    }
  });

  it("serializes concurrent owner demotions without losing the last durable owner", async () => {
    const { directory, path } = await setup();
    let app: Server | undefined;
    try {
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const olivia = await login(app, "olivia@example.test");
      expect((await app.inject({ method: "PATCH", url: "/api/v1/users/user-alex", headers: olivia,
        payload: { organisationRole: "organisation-owner" } })).statusCode).toBe(200);
      const alex = await login(app, "alex@example.test");
      const responses = await Promise.all([
        app.inject({ method: "PATCH", url: "/api/v1/users/user-olivia", headers: olivia, payload: { organisationRole: "organisation-member" } }),
        app.inject({ method: "PATCH", url: "/api/v1/users/user-alex", headers: alex, payload: { organisationRole: "organisation-member" } })
      ]);
      expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      await app.close();
      app = buildServer(undefined, { identityPath: path });
      await app.ready();
      const stored = JSON.parse(await readFile(path, "utf8")) as { accounts: { user: { organisationRole: string; status: string } }[] };
      expect(stored.accounts.filter(({ user }) => user.organisationRole === "organisation-owner" && user.status === "active")).toHaveLength(1);
    } finally {
      if (app) await app.close();
      await unlink(path);
      await rmdir(directory);
    }
  }, 20000);
});
