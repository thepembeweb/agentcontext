import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { demoPassword } from "@agentcontext/demo-runtime";
import { buildServer } from "./server";
import { rejectQaMode } from "./qa-environment";
import { createQaNamespace } from "./qa-namespace";

const env = { AGENTCONTEXT_QA_MODE: "true" };
let home: string;
let path: string;
let identity: string;
let marker: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentcontext-qa-test-"));
  path = join(home, ".agentcontext-qa");
  identity = join(path, "identity.json");
  marker = join(path, "fixture.json");
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe("isolated QA seed and inspection", () => {
  it("dry-runs without writing and initializes exactly once under concurrent requests", async () => {
    const namespace = createQaNamespace(home);
    expect(await namespace.seed(env, "full", true)).toBe("would-initialize");
    expect(await readdir(home)).toEqual([]);
    const requests = await Promise.allSettled([namespace.seed(env, "full"), namespace.seed(env, "full")]);
    expect(requests.filter(result => result.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    const before = await readFile(identity);
    expect(await namespace.seed(env, "full")).toBe("already-configured");
    expect((await readFile(identity)).equals(before)).toBe(true);
    expect(await readdir(path)).toEqual(["fixture.json", "identity.json"]);
  });

  it("reports safe expected fixtures and refuses an implicit profile change", async () => {
    const namespace = createQaNamespace(home);
    await namespace.seed(env, "full");
    const state = await namespace.inspect(env);
    expect(state).toMatchObject({ initialization: "configured", profile: { id: "full" }, locked: false });
    expect(JSON.stringify(state)).not.toMatch(/passwordHash|csrfToken|sessionToken|scrypt\$/u);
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

  it.each(['{"owner":"customer","fixtureVersion":1,"profileId":"full"}',
    '{"owner":"agentcontext-disposable-qa","fixtureVersion":2,"profileId":"full"}'])("rejects a conflicting marker without replacing it", async raw => {
    const namespace = createQaNamespace(home);
    await namespace.seed(env, "full");
    await writeFile(marker, raw);
    await expect(namespace.reset(env, "blank", true)).rejects.toThrow("ownership, profile or fixture version");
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
    await expect(namespace.reset(env, "blank", false)).rejects.toThrow("Confirm");
    await namespace.reset(env, "blank", true);
    expect((await readFile(identity)).equals(before)).toBe(true);
    expect(await readFile(normal, "utf8")).toBe("normal identity sentinel");
    expect(await namespace.inspect(env)).toMatchObject({ profile: { id: "blank" } });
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
