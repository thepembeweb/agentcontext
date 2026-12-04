import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { applyMigrations, migrationStatus, validateRecords, verifyIndexes } from "@agentcontext/adapters-mongodb";
import type { GitHubSetupStatus } from "@agentcontext/contracts/github-setup";
import { SecretFailure } from "@agentcontext/credential-management";
import { composeGitHubOnboarding } from "../src/github/onboarding";
import type { GitHubFetch } from "../src/github/transport";
import * as provider from "../src/provider";
import { clock, openFixture, testProvider } from "./fixture";

const app = { authentication: "github-installation",appId: 20,clientId: "Iv1.test",installationId: 30,accountId: 40 } as const;
const pat = { authentication: "github-fine-grained-token",userId: 50,accountId: 40 } as const;
const epoch = clock.now().getTime();
const version = ({ id,setupRevision,accessRevision }: GitHubSetupStatus) => ({ id,setupRevision,accessRevision });
const pair = generateKeyPairSync("rsa",{ modulusLength: 2048 });
const signingKey = pair.privateKey.export({ type: "pkcs1",format: "pem" }).toString();
const signingKeySha256 = createHash("sha256").update(pair.publicKey.export({ type: "spki",format: "der" })).digest("hex");
const token = () => ({ authentication: pat.authentication,token: "github_pat_"+randomBytes(24).toString("hex") });
const installation = { id: 30,app_id: 20,account: { id: 40,login: "team" },target_id: 40,target_type: "Organization",
  suspended_at: null,permissions: { metadata: "read",contents: "read" } };
const repository = (id: number) => ({ id,owner: { id: 40,login: "team" },name: "project",visibility: "private",
  private: true,default_branch: "main",archived: false });
const returned = (rows: unknown) => Response.json(rows);
type Fixture = Awaited<ReturnType<typeof openFixture>>;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise,resolve };
}
const expired = { now: () => new Date(epoch+600_001) };

async function setup(f: Fixture, connection: typeof app | typeof pat, send: GitHubFetch, time = clock,
  receipt = createHash("sha256").update("receipt/"+f.database).digest("hex")) {
  const managed = connection.authentication === app.authentication;
  const env = { ...process.env,SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test",CREDENTIAL_RECEIPT_KEY: receipt };
  return composeGitHubOnboarding(f.runtime,time,{ next: () => randomUUID() },env,{
    organisationId: f.database,workspaceId: managed ? null : f.actor.workspaceId,ownerId: managed ? null : f.actor.principalId,
    configurationId: "approved",connection,signingKeySha256: managed ? signingKeySha256 : null
  },async () => signingKey,send);
}
const proof = (f: Fixture) => ({ sessionToken: f.sessionToken,csrfToken: f.csrfToken });
async function interrupt(f: Fixture, request: object) {
  const child = spawn(process.execPath,["--import","tsx",fileURLToPath(new URL("./github-onboarding-crash.ts",import.meta.url))],
    { stdio: ["pipe","ignore","inherit"],windowsHide: true });
  const closed = once(child,"close");
  child.stdin.end(JSON.stringify({ ...request,database: f.database,proof: proof(f) }));
  expect((await closed)[0]).toBe(73);
}
async function independent(f: Fixture) {
  await f.db.collection("workspace_modes").updateOne({ workspaceId: f.actor.workspaceId },{ $set: { mode: "independent" } });
}
const createPat = { authentication: pat.authentication,operationId: "one",expiresAt: epoch+3600_000 };
const createApp = { authentication: app.authentication,operationId: "one" };
const noDispatch = async () => { throw Error("unexpected fixture dispatch"); };

it("correlates one authenticated installation across restart, expiry, conflicting callbacks and replays",async () => {
  const f = await openFixture();
  try {
    const send = vi.fn(async () => returned(installation));
    const authenticate = await setup(f,app,send);
    await expect(authenticate({ ...proof(f),csrfToken: "x".repeat(43) })).rejects.toMatchObject({ code: "access-denied" });
    const api = await authenticate(proof(f));
    const [a,b] = await Promise.all([api.create(createApp),api.create(createApp)]);
    expect(a).toEqual(b);
    await expect(api.create({ ...createApp,operationId: "competing" })).rejects.toMatchObject({ code: "conflict" });
    await expect(api.submit(version(a),{ authentication: app.authentication,privateKey: signingKey })).rejects.toMatchObject({ code: "invalid-request" });
    const stored = await api.submit(version(a));
    expect(stored.progress).toBe("awaiting_callback");
    await expect(api.discover(version(stored),1)).rejects.toThrow();
    const correlation = await api.beginCallback(version(stored));
    const claim = { id: a.id,installationId: app.installationId,state: correlation.state };
    const stale = await (await setup(f,app,send,expired))(proof(f));
    await expect(stale.acceptCallback(claim)).rejects.toThrow();
    await expect(api.acceptCallback({ ...claim,id: "another" })).rejects.toThrow();
    await expect(api.acceptCallback({ ...claim,installationId: 88 })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    send.mockImplementationOnce(async () => returned({ ...installation,app_id: 99 }));
    await expect(api.acceptCallback(claim)).rejects.toMatchObject({ code: "installation-inaccessible" });
    await interrupt(f,{ boundary: "callback",claim,signingKeySha256 });
    const restarted = await (await setup(f,app,send))(proof(f));
    const accepted = await restarted.acceptCallback(claim);
    await expect(api.acceptCallback(claim)).resolves.toEqual(accepted);
    const row = await f.db.collection("github_connector_setups").findOne({ id: a.id });
    expect(row?.callback.consumedAt).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(claim.state);
    const selected = await api.select({ ...version(accepted),repositoryIds: [60] });
    send.mockImplementationOnce(async () => returned(installation))
      .mockImplementationOnce(async () => Response.json({ permissions: { metadata: "read",contents: "read" },
        token: "ghs_"+"z".repeat(30),expires_at: new Date(epoch+3600_000).toISOString() },{ status: 201 }))
      .mockImplementationOnce(async () => returned({ repositories: [repository(60)] }));
    const verified = await api.verify(version(selected));
    expect(verified.progress).toBe("verified_inactive");
    const abandoned = await restarted.abandon(version(verified));
    await expect(api.acceptCallback(claim)).rejects.toThrow();
    await expect(restarted.retire(version(abandoned))).resolves.toBe("retirement-scheduled");
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
    expect(JSON.stringify(await f.db.collection("audit_events").find().toArray())).not.toContain(signingKey);
  } finally { await f.close(); }
},30_000);

it("fences personal discovery and stale verification while retaining immutable read-only evidence",async () => {
  const f = await openFixture();
  try {
    let onBranches = async () => {};
    const send = vi.fn<GitHubFetch>(async url => {
      if (url.pathname === "/user") return returned({ id: 50,login: "owner" });
      if (url.pathname === "/user/repos") return returned([repository(60),{ ...repository(80),owner: { id: 99,login: "elsewhere" } }]);
      if (url.pathname.endsWith("/branches")) { await onBranches(); return returned([{ name: "main" }]); }
      return returned(repository(60));
    });
    const api = await (await setup(f,pat,send))(proof(f));
    await expect(api.create(createPat)).rejects.toThrow();
    await independent(f);
    const a = await api.create(createPat);
    await expect(api.create({ ...createPat,expiresAt: epoch+1 })).rejects.toMatchObject({ code: "conflict" });
    await expect(api.discover(version(a),1)).rejects.toThrow();
    await expect(api.submit(version(a),{ authentication: pat.authentication,token: "ghp_"+"a".repeat(40) })).rejects.toThrow();
    const material = token();
    const stored = await api.submit(version(a),material);
    await expect(api.submit(version(a),material)).resolves.toEqual(stored);
    await expect(api.submit(version(a),token())).rejects.toMatchObject({ code: "conflict" });
    await expect(api.discover(version(stored),21)).rejects.toThrow();
    expect((await api.discover(version(stored),1)).repositories.map(r => r.id)).toEqual([60]);
    expect(await f.db.collection("github_verified_coverage").countDocuments()).toBe(0);
    await expect(api.select({ ...version(stored),repositoryIds: [60,60] })).rejects.toThrow();
    await expect(api.select({ ...version(stored),repositoryIds: Array.from({ length: 65 },(_,i) => i+1) })).rejects.toThrow();
    const races = await Promise.allSettled([1,2].map(() => api.select({ ...version(stored),repositoryIds: [60] })));
    expect(races.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const selected = await api.status(a.id);
    const entered = barrier(), release = barrier();
    onBranches = async () => { entered.resolve(); await release.promise; };
    const stale = api.verify(version(selected));
    await entered.promise;
    const changed = await api.select({ ...version(selected),repositoryIds: [60,61] });
    release.resolve();
    await expect(stale).rejects.toThrow();
    await expect(api.verify(version(changed))).rejects.toThrow();
    expect(await f.db.collection("github_verified_coverage").countDocuments()).toBe(0);
    onBranches = async () => {};
    const fresh = await api.select({ ...version(changed),repositoryIds: [60] });
    const verified = await api.verify(version(fresh));
    const evidence = await f.db.collection("github_verified_coverage").findOne({ id: a.id });
    expect(evidence).toMatchObject({ selected: [60],accessRevision: fresh.accessRevision,targets: [
      { providerResourceId: "60",region: null,capability: "read" }] });
    await expect(api.coverage(version(verified))).resolves.toMatchObject({ targets: evidence?.targets });
    const cleared = await api.select({ ...version(verified),repositoryIds: [] });
    expect(cleared.progress).toBe("selecting");
    await expect(api.coverage(version(verified))).rejects.toThrow();
    await expect(api.coverage(version(cleared))).rejects.toThrow();
    expect(await f.db.collection("github_verified_coverage").findOne({ id: a.id })).toEqual(evidence);
    expect(await f.db.collection("connector_credentials").findOne({ "binding.connectorId": a.id })).toMatchObject({ activeVersion: null });
    for (const [name,filter] of [["connector_activations",{ id: a.id }],["connector_shares",{ connectorId: a.id }],
      ["connector_credential_grants",{ connectorId: a.id }]] as const) expect(await f.db.collection(name).countDocuments(filter)).toBe(0);
    for (const name of ["github_connector_setups","github_verified_coverage","connector_credential_operations","secret_material","audit_events"]) {
      expect(JSON.stringify(await f.db.collection(name).find().toArray())).not.toContain(material.token);
    }
    send.mockImplementationOnce(async () => {
      await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { revokedAt: clock.now().toISOString() } });
      return returned({ id: 50,login: "owner" });
    });
    await expect(api.discover(version(cleared),1)).rejects.toThrow();
  } finally { await f.close(); }
},30_000);

it("keeps organisation authority and callback initiation separate from workspace ownership",async () => {
  const f = await openFixture(), other = await openFixture();
  try {
    const send = vi.fn(async () => returned(installation)), authenticate = await setup(f,app,send);
    const api = await authenticate(proof(f));
    await expect(authenticate(proof(other))).rejects.toMatchObject({ code: "access-denied" });
    const pending = await api.create(createApp);
    const competing = await Promise.allSettled([api.submit(version(pending)),api.submit(version(pending))]);
    expect(competing.some(r => r.status === "fulfilled")).toBe(true);
    expect(await f.db.collection("connector_credential_operations").countDocuments()).toBe(1);
    const issued = await api.beginCallback(version(await api.status(pending.id)));
    const claim = { id: pending.id,state: issued.state,installationId: app.installationId };
    const hash = (v: string) => createHash("sha256").update(v).digest("base64url");
    const replacementProof = { sessionToken: randomBytes(32).toString("base64url"),csrfToken: randomBytes(32).toString("base64url") };
    await f.db.collection("iam_sessions").updateOne({ id: f.second.sessionId },{ $set: {
      secretHash: hash(replacementProof.sessionToken),csrfSecretHash: hash(replacementProof.csrfToken) } });
    const replacement = await authenticate(replacementProof);
    await expect(replacement.acceptCallback(claim)).rejects.toThrow();
    const foreign = await (await setup(other,app,send))(proof(other));
    await expect(foreign.acceptCallback(claim)).rejects.toThrow();
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-member" } });
    await expect(api.acceptCallback(claim)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    const renewed = await replacement.beginCallback(version(issued.status));
    const newClaim = { ...claim,state: renewed.state };
    const replies = await Promise.allSettled([replacement.acceptCallback(newClaim),replacement.acceptCallback(newClaim)]);
    expect(replies.some(r => r.status === "fulfilled")).toBe(true);
    await expect(replacement.acceptCallback(newClaim)).resolves.toMatchObject({ installationId: app.installationId });
    expect(await f.db.collection("audit_events").countDocuments({ action: "github-setup:installation-bound" })).toBe(1);
  } finally { await f.close(); await other.close(); }
},30_000);

it("recovers an admitted PAT after process termination before its first provider write",async () => {
  const f = await openFixture();
  try {
    await independent(f);
    const api = await (await setup(f,pat,noDispatch))(proof(f));
    const row = await api.create(createPat), key = version(row), material = token();
    await interrupt(f,{ boundary: "admitted",version: key,material });
    expect(await f.db.collection("connector_credential_operations").findOne({ "command.connectorId": row.id }))
      .toMatchObject({ state: "admitted",targets: null });
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(0);
    await expect(api.reconcile(key)).resolves.toMatchObject({ progress: "awaiting_material" });
    await expect(api.submit(key,token())).rejects.toMatchObject({ code: "conflict" });
    await expect(api.submit(key,material)).resolves.toMatchObject({ progress: "selecting" });
  } finally { await f.close(); }
},30_000);

it.each(["before-write","after-write","late-write"])("recovers exact personal material across %s with the selected provider",async boundary => {
  const f = await openFixture();
  const original = provider.composeStorage, entered = barrier(), release = barrier();
  try {
    await independent(f);
    const spy = vi.spyOn(provider,"composeStorage").mockImplementationOnce(async (...args) => {
      const ports = await original(...args);
      return { ...ports,writer: async () => {
        const writer = await ports.writer();
        return { ...writer,store: async (...params: Parameters<typeof writer.store>) => {
          if (boundary === "late-write") { entered.resolve(); await release.promise; }
          if (boundary !== "before-write") await writer.store(...params);
          throw new SecretFailure("unknown-outcome");
        } };
      } };
    });
    const api = await (await setup(f,pat,noDispatch))(proof(f));
    spy.mockRestore();
    const a = await api.create(createPat), key = version(a), material = token();
    const submitting = api.submit(key,material);
    const rejected = expect(submitting).rejects.toThrow();
    const replacement = await (await setup(f,pat,noDispatch))(proof(f));
    if (boundary === "late-write") {
      await entered.promise;
      const disabled = await replacement.abandon(key);
      release.resolve(); await rejected;
      await expect(replacement.retire(version(disabled))).resolves.toBe("retirement-scheduled");
      await expect(replacement.verify(version(disabled))).rejects.toThrow();
    } else {
      await rejected;
      const wrongKey = await (await setup(f,pat,noDispatch,clock,"ab".repeat(32)))(proof(f));
      await expect(wrongKey.reconcile(key)).rejects.toThrow();
      if (boundary === "before-write") {
        await expect(replacement.reconcile(key)).resolves.toMatchObject({ progress: "awaiting_material" });
        await expect(replacement.submit(key,token())).rejects.toMatchObject({ code: "conflict" });
        await expect(replacement.submit(key,material)).resolves.toMatchObject({ progress: "selecting" });
      } else await expect(replacement.reconcile(key)).resolves.toMatchObject({ progress: "selecting" });
    }
    expect(await f.db.collection("connector_credential_operations").countDocuments()).toBe(1);
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
    await validateRecords(f.db);
  } finally { release.resolve(); vi.restoreAllMocks(); await f.close(); }
},30_000);

it("upgrades an accepted registry through 011 and detects a malformed GitHub record",async () => {
  const f = await openFixture();
  try {
    const registry = f.db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
    const initial = (await migrationStatus(f.db))!;
    await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: 11 } } });
    await f.db.collection("github_connector_setups").drop();
    await f.db.collection("github_verified_coverage").drop();
    await applyMigrations(f.runtime,clock);
    const after = (await migrationStatus(f.db))!;
    expect(after.applied.slice(0,10)).toEqual(initial.applied.slice(0,10));
    expect(after.applied.at(-1)).toMatchObject({ version: 11,checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" });
    await applyMigrations(f.runtime,clock);
    expect(await migrationStatus(f.db)).toEqual(after);
    await verifyIndexes(f.db);
    await f.db.collection("github_connector_setups").insertOne({ schemaVersion: 1 });
    await expect(validateRecords(f.db)).rejects.toMatchObject({ code: "invalid_record" });
  } finally { await f.close(); }
},30_000);
