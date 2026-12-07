import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, open, readFile, realpath, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { QaFixtureIdentity } from "@agentcontext/contracts";
import { demoPassword, qaFixtureStatus, qaFixtureVersion, qaOwner, qaProfile, VirtualClock, type QaProfileId, type QaRuntimeMode } from "@agentcontext/demo-runtime";
import type { PasswordHasher } from "@agentcontext/ports";
import { createBootstrap, QaInitializationId, readBootstrapIdentity } from "./bootstrap";
import { QaConfigurationError, validateQaEnvironment } from "./qa-environment";
import { ScryptPasswordHasher } from "./security";

const directoryName = ".agentcontext-qa";
const markerName = "fixture.json";
const identityName = "identity.json";
const markerOwnership = z.object({ owner: z.literal("agentcontext-disposable-qa") }).strict();
const markerSchema = QaFixtureIdentity.merge(markerOwnership).extend({
  namespaceVersion: z.literal(2), initializationId: QaInitializationId
}).strict();
const unboundMarkerSchema = QaFixtureIdentity.merge(markerOwnership);
type Marker = z.infer<typeof markerSchema>;

function safeError(message: string): never { throw new QaConfigurationError(message); }
function missing(error: unknown) { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
function samePath(left: string, right: string) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function find(path: string) {
  try { return await lstat(path); }
  catch (error) { if (missing(error)) return null; throw error; }
}

async function requirePath(path: string, directory = false, privateEntry = true) {
  const stat = await find(path);
  if (!stat) return null;
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      !samePath(await realpath(path), path)) safeError("QA namespace contains an unexpected or redirected path");
  if (privateEntry && process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
    safeError("QA namespace entries must be owned by the current user and private");
  }
  return stat;
}

async function writeMarker(path: string, marker: Marker) {
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(marker) + "\n", "utf8"); await file.sync(); }
  finally { await file.close(); }
}

async function removeIfPresent(path: string) {
  try { await unlink(path); }
  catch (error) { if (!missing(error)) throw error; }
}

/** Paths come from the OS account. The home and hasher parameters are internal test seams. */
export function createQaNamespace(home = userInfo().homedir, hasher: PasswordHasher = new ScryptPasswordHasher()) {
  const accountHome = resolve(home);
  const namespace = join(accountHome, directoryName);
  const lockPath = join(accountHome, directoryName + ".lock");
  const markerPath = join(namespace, markerName);
  const identityPath = join(namespace, identityName);
  const identityLock = identityPath + ".lock";

  async function read(): Promise<Marker | null> {
    if (!await requirePath(accountHome, true, false)) safeError("QA account home is unavailable");
    if (!await requirePath(namespace, true)) return null;
    if (!await requirePath(markerPath) || !await requirePath(identityPath)) safeError("QA namespace marker or identity is missing");
    let value: unknown;
    try { value = JSON.parse(await readFile(markerPath, "utf8")) as unknown; }
    catch { return safeError("QA namespace marker is invalid"); }
    const marker = markerSchema.safeParse(value);
    if (!marker.success) {
      if (unboundMarkerSchema.safeParse(value).success) {
        return safeError("Legacy QA namespace has no identity binding. See the QA seed operator guide before recreating it");
      }
      return safeError("QA namespace ownership, profile, fixture version or initialization binding is invalid");
    }
    try { await readBootstrapIdentity(identityPath, marker.data.initializationId); }
    catch { return safeError("QA identity is invalid or its initialization binding does not match the namespace"); }
    return marker.data;
  }

  async function lease() {
    let handle: FileHandle;
    try { handle = await open(lockPath, "wx", 0o600); }
    catch { return safeError("QA namespace is locked or unavailable. Stop the QA runtime before retrying"); }
    const stat = await handle.stat();
    try { await handle.writeFile(String(process.pid) + "\n"); await handle.sync(); }
    catch (error) { await handle.close(); await removeIfPresent(lockPath); throw error; }
    return async () => {
      await handle.close();
      const current = await requirePath(lockPath);
      if (!current || current.dev !== stat.dev || current.ino !== stat.ino) safeError("QA namespace lock changed");
      await unlink(lockPath);
    };
  }

  async function firstSeed(profileId: QaProfileId) {
    const staging = await mkdtemp(join(accountHome, directoryName + "-init-"));
    const identity = join(staging, identityName);
    const marker = join(staging, markerName);
    const initializationId = randomUUID();
    let published = false;
    try {
      await createBootstrap({ email: qaOwner.email, displayName: qaOwner.displayName, password: demoPassword,
        path: identity, clock: new VirtualClock(new Date(qaOwner.createdAt)), hasher, qaInitializationId: initializationId });
      await writeMarker(marker, { owner: "agentcontext-disposable-qa", fixtureVersion: qaFixtureVersion,
        namespaceVersion: 2, profileId, initializationId });
      if (await find(namespace)) safeError("QA namespace appeared during initialization");
      await rename(staging, namespace);
      published = true;
    } finally {
      if (!published) { await removeIfPresent(identity); await removeIfPresent(marker); await rmdir(staging); }
    }
  }

  function requireProfile(marker: Marker, selected?: QaProfileId, mode?: QaRuntimeMode) {
    if (selected && selected !== marker.profileId) safeError("QA profile differs from the prepared profile. Use pnpm qa:reset to change it");
    if (mode && !qaProfile(marker.profileId).modes.includes(mode)) safeError("Selected QA profile is unavailable in this runtime");
  }

  return {
    async inspect(env: NodeJS.ProcessEnv) {
      const selected = validateQaEnvironment(env);
      const marker = await read();
      const locked = !!await requirePath(lockPath) || !!(marker && await requirePath(identityLock));
      if (!marker) return { namespace, initialization: "missing" as const, locked };
      requireProfile(marker, selected);
      const profile = qaProfile(marker.profileId);
      return { namespace, initialization: "configured" as const, locked, profile,
        expectedFixtures: profile.modes.map(mode => qaFixtureStatus(marker.profileId, mode, profile.baseScenarioId)) };
    },
    async seed(env: NodeJS.ProcessEnv, profileId: QaProfileId, dryRun = false) {
      const selected = validateQaEnvironment(env);
      if (selected && selected !== profileId) safeError("QA profile selection conflicts with the command");
      const existing = await read();
      if (existing) requireProfile(existing, profileId);
      if (dryRun) return existing ? "already-configured" : "would-initialize";
      const release = await lease();
      try {
        const latest = await read();
        if (latest) { requireProfile(latest, profileId); return "already-configured"; }
        await firstSeed(profileId);
        return "initialized";
      } finally { await release(); }
    },
    async reset(env: NodeJS.ProcessEnv, profileId: QaProfileId, confirmed: boolean) {
      const selected = validateQaEnvironment(env);
      if (!confirmed) safeError("Confirm replacement of QA operational fixtures before resetting");
      if (selected && selected !== profileId) safeError("QA profile selection conflicts with the command");
      if (!await read()) safeError("QA reset requires an existing marked namespace");
      const release = await lease();
      try {
        const marker = await read();
        if (!marker) return safeError("QA namespace changed during reset");
        if (await requirePath(identityLock)) return safeError("QA identity is locked. Stop the QA runtime before resetting");
        const temporary = markerPath + "." + randomUUID() + ".tmp";
        try { await writeMarker(temporary, { ...marker, profileId }); await rename(temporary, markerPath); }
        finally { await removeIfPresent(temporary); }
      } finally { await release(); }
    },
    async openRuntime(env: NodeJS.ProcessEnv, mode: QaRuntimeMode) {
      const selected = validateQaEnvironment(env, mode);
      const existing = await read();
      if (!existing) return safeError("QA namespace is uninitialized. Run pnpm qa:seed --profile full");
      requireProfile(existing, selected, mode);
      const release = await lease();
      try {
        const marker = await read();
        if (!marker) return safeError("QA namespace changed during startup");
        requireProfile(marker, selected, mode);
        if (await requirePath(identityLock)) return safeError("QA identity is locked. Stop the QA runtime before restarting");
        return { profileId: marker.profileId, identityPath, initializationId: marker.initializationId, release };
      } catch (error) { await release(); throw error; }
    }
  };
}
