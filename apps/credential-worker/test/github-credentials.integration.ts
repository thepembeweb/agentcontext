import { createHash, createPublicKey, generateKeyPairSync, randomUUID, verify as verifySignature } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { IamState, MongoExecutionStore, MongoExecutionTools, MongoGraphState, PersistenceError, validateRecords } from "@agentcontext/adapters-mongodb";
import { githubRepositoryCheckTool, type GitHubSetupStatus } from "@agentcontext/contracts/github-setup";
import { canonicalJson, sha256 } from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { composeGitHubCredentialWorkload } from "../src/github/onboarding";
import type { GitHubFetch } from "../src/github/transport";
import { clock,openChild,openFixture,testProvider } from "./fixture";

type Fixture = Awaited<ReturnType<typeof openFixture>>;
const now = clock.now().getTime();
const apiDeadline = { deadline: now+30_000 };
const app = { authentication: "github-installation",appId: 20,clientId: "Iv1.test",installationId: 30,accountId: 40 } as const;
const pat = { authentication: "github-fine-grained-token",userId: 50,accountId: 40 } as const;
const patMaterial = (character: string) => ({ authentication: pat.authentication,token: "github_pat_"+character.repeat(40) });
function keyPair() {
  const pair = generateKeyPairSync("rsa",{ modulusLength: 2048 });
  return pair.privateKey.export({ type: "pkcs1",format: "pem" }).toString();
}
const oldKey = keyPair(), newKey = keyPair();
const publicKey = (key: string) => createPublicKey(key);
const keyHash = (key: string) => createHash("sha256").update(publicKey(key).export({ type: "spki",format: "der" })).digest("hex");
const receiptKey = (database: string) => createHash("sha256").update("github-runtime/"+database).digest("hex");
const repo = (id: number) => ({ id,owner: { id: 40,login: "team" },name: "repo"+id,visibility: "private",
  private: true,default_branch: "main",archived: false });
const installation = { id: 30,app_id: 20,account: { id: 40,login: "team" },target_id: 40,target_type: "Organization",
  suspended_at: null,permissions: { metadata: "read",contents: "read" } };
function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait,release };
}
const version = ({ id,setupRevision,accessRevision }: GitHubSetupStatus) => ({ id,setupRevision,accessRevision });

function githubFixture() {
  const requests: string[] = [], posts: number[][] = [];
  const tokens = new Map<string,number[]>();
  let signingKey = oldKey, acceptedPat = patMaterial("a").token;
  let suspend = false, transfer = false, grantExtra = false, isPublic = false;
  let intercept = async (_path: string) => {};
  const send: GitHubFetch = async (url,options) => {
    const path = url.pathname;
    requests.push(path);
    await intercept(path);
    expect(url.protocol+ "//"+url.host).toBe("https://api.github.com");
    expect(options.redirect).toBe("error");
    const auth = new Headers(options.headers).get("authorization")?.slice(7) ?? "";
    if (path.startsWith("/app/installations/")) {
      const [header,payload,signature] = auth.split(".");
      if (!header || !payload || !signature) throw Error("invalid fixture JWT");
      expect(JSON.parse(Buffer.from(header,"base64url").toString())).toEqual({ alg: "RS256",typ: "JWT" });
      expect(JSON.parse(Buffer.from(payload,"base64url").toString())).toEqual({ iss: app.clientId,iat: now/1000-60,exp: now/1000+480 });
      expect(verifySignature("RSA-SHA256",Buffer.from(header+"."+payload),publicKey(signingKey),Buffer.from(signature,"base64url"))).toBe(true);
      if (!path.endsWith("access_tokens")) return Response.json({ ...installation,suspended_at: suspend ? clock.now().toISOString() : null });
      const body = JSON.parse(String(options.body)) as { repository_ids: number[]; permissions: unknown };
      expect(body.permissions).toEqual({ metadata: "read",contents: "read" });
      posts.push(body.repository_ids);
      const token = "ghs_"+String(posts.length).padStart(30,"0");
      const ids = grantExtra ? [...body.repository_ids,62] : body.repository_ids;
      tokens.set(token,ids);
      return Response.json({ token,expires_at: new Date(now+3600_000).toISOString(),permissions: body.permissions,
        repositories: ids.map(id => ({ id })), repository_selection: "selected" },{ status: 201 });
    }
    const record = (id: number) => ({ ...repo(id),...(transfer && { owner: { id: 99,login: "elsewhere" } }),
      ...(isPublic && { private: false,visibility: "public" }) });
    if (path === "/installation/repositories") {
      const repositories = tokens.get(auth)?.map(record);
      return repositories ? Response.json({ repositories,total_count: repositories.length }) : new Response(null,{ status: 401 });
    }
    if (auth !== acceptedPat) return new Response(null,{ status: 401 });
    if (path === "/user") return Response.json({ id: pat.userId,login: "owner" });
    if (path === "/user/repos") return Response.json([record(60),record(61)]);
    if (path.endsWith("/branches")) return Response.json([{ name: "main" }]);
    return Response.json(record(Number(path.split("repo").at(-1))));
  };
  return { send,requests,posts,rotateKey: () => { signingKey = newKey; },rotatePat: () => { acceptedPat = patMaterial("b").token; },
    suspend: (state: boolean) => { suspend = state; },transfer: (state: boolean) => { transfer = state; },
    grantExtra: (state: boolean) => { grantExtra = state; },public: (state: boolean) => { isPublic = state; },
    intercept: (work: typeof intercept) => { intercept = work; } };
}

async function workload(f: Fixture, send: GitHubFetch, personal = false, privateKey = oldKey, runtime = f.runtime) {
  const env = { ...process.env,SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test",
    CREDENTIAL_RECEIPT_KEY: receiptKey(f.database) };
  const worker = await composeGitHubCredentialWorkload(runtime,clock,{ next: () => randomUUID() },env,{
    organisationId: f.database,workspaceId: personal ? f.actor.workspaceId : null,ownerId: personal ? f.actor.principalId : null,
    configurationId: "approved",connection: personal ? pat : app,signingKeySha256: personal ? null : keyHash(privateKey)
  },async () => privateKey,send);
  const manage = await worker.authenticate({ sessionToken: f.sessionToken,csrfToken: f.csrfToken });
  return { ...worker,manage };
}

type Management = Awaited<ReturnType<typeof workload>>["manage"];
async function pending(manage: Management, personal: boolean) {
  const created = await manage.create(personal ? { authentication: pat.authentication,operationId: "create",expiresAt: now+3600_000 } :
    { authentication: app.authentication,operationId: "create" });
  let ready = await manage.submit(version(created),personal ? patMaterial("a") : undefined);
  if (!personal) {
    const callback = await manage.beginCallback(version(ready));
    ready = await manage.acceptCallback({ id: ready.id,state: callback.state,installationId: app.installationId });
  }
  const selected = await manage.select({ ...version(ready),repositoryIds: personal ? [60] : [61,60] });
  return manage.verify(version(selected));
}

async function admitted(f: Fixture, connectorId: string, repositoryId = 60, credentialRevision = 1, personal = false) {
  const actor = f.actor, tool = githubRepositoryCheckTool, args = { repositoryId }, resource = { id: String(repositoryId) };
  const { organisationId,workspaceId,principalId } = actor, scope = { organisationId,workspaceId };
  const base = executionFixture(), ts = clock.now().toISOString();
  const e = { ...base,...scope,id: randomUUID(),principalId,compositionSnapshot: { ...base.compositionSnapshot,...scope,
    tools: [{ tool,connectorId }],connectorBindings: [{ connectorId,mode: personal ? "independent" as const : "managed" as const,
      resourceIds: [resource.id],requiredCapabilities: ["read"] }] } };
  const policy = { approvalRequired: false,validUntil: now+60_000 };
  const store = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({ role: "owner",revision: 1,validUntil: policy.validUntil }) },
    clock,{ next: () => randomUUID() });
  await f.db.collection("exec_definitions").updateOne({ ...scope,kind: "tool","value.id": tool.id,"value.version": tool.version },
    { $setOnInsert: { ...scope,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: principalId,createdAt: ts,name: "Repository check",
      description: "",status: "active",inputSchema: { id: "github-repository-check-input",version: 1 },
      outputSchema: { id: "github-repository-check-output",version: 1 },capabilities: ["external-read"],
      sideEffect: "read-only",timeoutMs: 5000,maxAttempts: 1 } } },{ upsert: true });
  expect(await store.create(e)).toBe("created");
  const lease = await store.acquireLease(e.id,"worker",30_000);
  if (lease.status !== "acquired") throw Error("fixture lease not acquired");
  await store.transition(lease.lease,1,"running",null);
  const graph = e.compositionSnapshot.graph;
  expect(await new MongoGraphState(store,lease.lease).persistCheckpoint({ id: "parent",parentId: null,namespace: "",graph,formatVersion: 1,pendingWrites: [],
    state: { format: 1,checkpoint: { v: 4,id: "parent",ts,channel_versions: {},versions_seen: {},channel_values: { data: {
      format: 1,graph: { ...graph },executionId: e.id,steps: 2,turn: 1,messages: [],
      outcome: { kind: "tool-calls",calls: [{ id: "proposal",modelCallId: "turn-1",tool,arguments: args }] },edge: null,finished: false
    } } },metadata: { source: "loop",step: 2,parents: {} },newVersions: {} } })).toBe("persisted");
  const gateway = new MongoExecutionTools(store,lease.lease,async () => policy);
  const argumentsHash = await sha256(canonicalJson(args));
  const occurrence = { namespace: "",nodeId: "tools",occurrence: "turn-1",ordinal: 0 };
  const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1",organisationId,workspaceId,e.id,1,graph.id,graph.version,"","tools","turn-1",0]));
  await gateway.ensureIntent({ tool,connectorId,resource,invocationId,idempotencyKey: await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash),
    argumentsHash,occurrence,effect: "read-only",argumentHashAlgorithm: "sha256-json-v1",checkpointId: "parent",maxAttempts: 1 });
  const claim = await gateway.claim(invocationId,1);
  if (claim.status !== "admitted") throw Error("fixture attempt not admitted");
  return { gateway,input: { ...actor,connectorId,arguments: args,receipt: claim.receipt,credentialRevision },store };
}

it("enrolls current inactive coverage atomically and reuses the exact canonical receipt after restart",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const { manage } = await workload(f,provider.send);
    const stale = await pending(manage,false);
    await f.db.collection("iam_organisations").updateOne({ id: f.database },{ $inc: { revision: 1 } });
    await expect(manage.enrollWorkspace({ ...version(stale),workspaceId: f.actor.workspaceId,repositoryIds: [60] })).rejects.toThrow();
    const selected = await manage.select({ ...version(stale),repositoryIds: [61,60] });
    const status = await manage.verify(version(selected));
    const evidence = { id: status.id,accessRevision: status.accessRevision };
    const historic = await f.db.collection("github_verified_coverage").findOne(evidence);
    const query = { ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] };
    await expect(manage.enrollWorkspace({ ...query,workspaceId: "outside" })).rejects.toThrow();
    await expect(manage.enrollWorkspace({ ...query,repositoryIds: [62] })).rejects.toThrow();
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-member" } });
    await expect(manage.enrollWorkspace(query)).rejects.toThrow();
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-owner" } });
    await f.db.collection("workspace_modes").updateOne({ workspaceId: f.actor.workspaceId },{ $set: { mode: "independent" } });
    await expect(manage.enrollWorkspace(query)).rejects.toThrow();
    await f.db.collection("workspace_modes").updateOne({ workspaceId: f.actor.workspaceId },{ $set: { mode: "managed" } });
    const [a,b] = await Promise.all([manage.enrollWorkspace(query),manage.enrollWorkspace(query)]);
    expect(a).toEqual(b);
    await expect(manage.enrollWorkspace({ ...query,repositoryIds: [61] })).rejects.toMatchObject({ code: "conflict" });
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: status.id })).toBe(1);
    expect(await f.db.collection("connector_activations").countDocuments({ id: status.id })).toBe(1);
    expect(await manage.status(status.id)).toMatchObject({ progress: "enrolled" });
    expect(await f.db.collection("github_verified_coverage").findOne(evidence)).toEqual(historic);
    await expect(manage.coverage(version(status))).rejects.toThrow();
    const candidate = { id: status.id,workspaceId: a.workspaceId,operationId: a.operationId };
    await expect(manage.activateCandidate(candidate)).rejects.toThrow();
    await f.db.collection("connector_shares").updateOne({ connectorId: status.id },{ $set: { status: "revoked" } });
    const calls = provider.requests.length;
    await expect(manage.verifyCandidate(candidate,apiDeadline)).rejects.toThrow();
    expect(provider.requests).toHaveLength(calls);
    await f.db.collection("connector_shares").updateOne({ connectorId: status.id },{ $set: { status: "active" } });
    await manage.verifyCandidate(candidate,apiDeadline);
    await f.db.collection("workspace_modes").updateOne({ workspaceId: f.actor.workspaceId },{ $inc: { authorityRevision: 1 } });
    await expect(manage.activateCandidate(candidate)).rejects.toThrow();
    const restarted = (await workload(f,provider.send)).manage;
    await restarted.verifyCandidate(candidate,apiDeadline);
    const transaction = f.runtime.transaction.bind(f.runtime);
    let acknowledgementLost = false;
    const interrupted: typeof f.runtime.transaction = async (operation,body,concern) => {
      const result = await transaction(operation,body,concern);
      if (operation === "credential-manage" && !acknowledgementLost) {
        acknowledgementLost = true;
        throw new PersistenceError("unknown_outcome");
      }
      return result;
    };
    f.runtime.transaction = interrupted;
    try { await restarted.activateCandidate(candidate); }
    finally { f.runtime.transaction = transaction; }
    expect(acknowledgementLost).toBe(true);
    await manage.activateCandidate(candidate);
    expect(await manage.status(status.id)).toMatchObject({ progress: "activated" });
    await expect(manage.abandon(version(status))).rejects.toThrow();
    expect(await f.db.collection("connector_credentials").findOne({ "binding.connectorId": status.id })).toMatchObject({ revision: 1,revokedAt: null });
    expect(await f.db.collection("audit_events").countDocuments({ action: "credential:activated" })).toBe(1);
    const secondWorkspace = "second-workspace", ts = clock.now().toISOString();
    await f.runtime.transaction("fixture-workspace",async tx => {
      const state = new IamState(tx,f.database), base = { schemaVersion: 1,organisationId: f.database };
      await state.insert("iam_workspaces",{ ...base,id: secondWorkspace,name: "Other",nameKey: "other",description: "",
        type: "agent",publicationPolicy: "require-independent-reviewer",createdBy: f.actor.principalId,createdAt: ts,updatedAt: ts });
      await state.insert("workspace_modes",{ ...base,workspaceId: secondWorkspace,mode: "managed",status: "active",
        generation: 1,revision: 1,fence: 1,dependencyRevision: 1,authorityRevision: 1 });
    });
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: status.id,workspaceId: secondWorkspace })).toBe(0);
    await expect(manage.enrollWorkspace({ ...query,workspaceId: secondWorkspace,repositoryIds: [61] }))
      .resolves.toMatchObject({ connectorId: status.id,workspaceId: secondWorkspace,revision: 1 });
    expect(await f.db.collection("connector_shares").findOne({ connectorId: status.id,workspaceId: secondWorkspace }))
      .toMatchObject({ githubRepositoryIds: [61] });
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
  } finally { await f.close(); }
},40_000);

it("uses one exact installation token across scoped operations and fences scope, replay, transfer and suspension",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send), { manage } = worker;
    const status = await pending(manage,false);
    const { operationId } = await manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] });
    const candidate = { id: status.id,workspaceId: f.actor.workspaceId,operationId };
    const inactive = await admitted(f,status.id);
    const before = provider.requests.length;
    await expect(worker.execute(inactive.gateway,inactive.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(before);
    await manage.verifyCandidate(candidate,apiDeadline);
    await manage.activateCandidate(candidate);
    const disallowed = await admitted(f,status.id,61);
    await expect(worker.execute(disallowed.gateway,disallowed.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    const first = await admitted(f,status.id), second = await admitted(f,status.id);
    const expected = { repositoryId: 60,verified: true };
    const postCount = provider.posts.length;
    const issued = barrier(), release = barrier();
    provider.intercept(async path => { if (path.endsWith("access_tokens")) { issued.release(); await release.wait; } });
    const a = worker.execute(first.gateway,first.input,apiDeadline), b = worker.execute(second.gateway,second.input,apiDeadline);
    await issued.wait; release.release();
    expect(await Promise.all([a,b])).toEqual([expected,expected]);
    expect(provider.posts.slice(postCount)).toEqual([[60]]);
    expect(await f.db.collection("exec_attempts").countDocuments({ issuedAt: { $ne: null } })).toBe(2);
    const replayCount = provider.requests.length;
    await expect(worker.execute(first.gateway,first.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(replayCount);
    const transferred = await admitted(f,status.id);
    provider.transfer(true);
    await expect(worker.execute(transferred.gateway,transferred.input,apiDeadline)).rejects.toMatchObject({ code: "installation-inaccessible" });
    provider.transfer(false);
    provider.grantExtra(true);
    const overscoped = await admitted(f,status.id);
    await expect(worker.execute(overscoped.gateway,overscoped.input,apiDeadline)).rejects.toMatchObject({ code: "insufficient-permissions" });
    provider.grantExtra(false);
    provider.suspend(true);
    const suspended = await admitted(f,status.id);
    await expect(worker.execute(suspended.gateway,suspended.input,apiDeadline)).rejects.toMatchObject({ code: "installation-suspended" });
    await expect(manage.restrictWorkspace({ id: status.id,workspaceId: f.actor.workspaceId,expectedRevision: 1,repositoryIds: [] })).resolves.toBe(2);
    const removed = await admitted(f,status.id);
    await expect(worker.execute(removed.gateway,removed.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    const stored = JSON.stringify(await f.db.collection("exec_attempts").find().toArray());
    expect(stored).not.toContain("ghs_");
    expect(stored).not.toContain("PRIVATE KEY");
  } finally { await f.close(); }
},45_000);

it.each([false,true])("rotates exact versions and fences revocation from another process-local workload (personal=%s)",async personal => {
  const f = await openFixture(), provider = githubFixture(), other = await openChild(f.database);
  try {
    if (personal) await f.db.collection("workspace_modes").updateOne({ workspaceId: f.actor.workspaceId },{ $set: { mode: "independent" } });
    const worker = await workload(f,provider.send,personal);
    const status = await pending(worker.manage,personal);
    const { operationId } = await worker.manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] });
    const candidate = { id: status.id,workspaceId: f.actor.workspaceId,operationId };
    await worker.manage.verifyCandidate(candidate,apiDeadline);
    await worker.manage.activateCandidate(candidate);
    const first = await admitted(f,status.id,60,1,personal);
    await expect(worker.execute(first.gateway,first.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    if (personal) {
      provider.public(true);
      const unproved = await admitted(f,status.id,60,1,personal);
      await expect(worker.execute(unproved.gateway,unproved.input,apiDeadline)).rejects.toMatchObject({ code: "insufficient-permissions" });
      provider.public(false);
      provider.rotatePat();
    } else provider.rotateKey();
    const replacement = await workload(f,provider.send,personal,personal ? oldKey : newKey,other);
    const rotation = { ...candidate,operationId: "replacement" };
    await expect(replacement.manage.submitRotation({ ...rotation,expectedRevision: 1,expiresAt: personal ? now+7200_000 : null },
      personal ? patMaterial("b") : undefined)).resolves.toBe("stored");
    await expect(replacement.manage.activateCandidate(rotation)).rejects.toThrow();
    await replacement.manage.verifyCandidate(rotation,apiDeadline);
    await replacement.manage.activateCandidate(rotation);
    await expect(replacement.manage.retireVersion(candidate,2)).resolves.toBe(testProvider === "mongodb" ? "retired" : "retained-until-cleanup");
    const stale = await admitted(f,status.id,60,1,personal), before = provider.requests.length;
    await expect(worker.execute(stale.gateway,stale.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(before);
    const latest = await admitted(f,status.id,60,2,personal);
    const entered = barrier(), release = barrier();
    provider.intercept(async path => {
      if (path === (personal ? "/repos/team/repo60/branches" : "/app/installations/30/access_tokens")) {
        entered.release();
        await release.wait;
      }
    });
    const inFlight = replacement.execute(latest.gateway,latest.input,apiDeadline);
    const denied = expect(inFlight).rejects.toMatchObject({ code: "authority-denied" });
    await entered.wait;
    await worker.manage.revokeCredential({ ...candidate,operationId: "revoke" },2);
    const dispatchCount = provider.requests.length;
    release.release();
    await denied;
    expect(provider.requests).toHaveLength(dispatchCount);
    await replacement.manage.cleanupCredential(candidate,3);
    expect(await f.db.collection("connector_credentials").findOne({ "binding.connectorId": status.id }))
      .toMatchObject({ activeVersion: null,cleanup: "scheduled",revision: 3 });
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
  } finally { await other.close(); await f.close(); }
},45_000);

it("rejects altered receipt proof and bounds a cancellation-insensitive token request",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send), { manage } = worker;
    const status = await pending(manage,false);
    const { operationId } = await manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] });
    const candidate = { id: status.id,workspaceId: f.actor.workspaceId,operationId };
    const ops = f.db.collection("connector_credential_operations");
    const original = await ops.findOne({ operationId });
    await ops.updateOne({ operationId },{ $set: { proof: "a".repeat(64) } });
    const before = provider.requests.length;
    await expect(manage.verifyCandidate(candidate,apiDeadline)).rejects.toThrow();
    expect(provider.requests).toHaveLength(before);
    await ops.updateOne({ operationId },{ $set: { proof: original?.proof } });
    await manage.verifyCandidate(candidate,apiDeadline);
    await manage.activateCandidate(candidate);
    const first = await admitted(f,status.id);
    const entered = barrier(), release = barrier();
    const interception = vi.fn(async path => { if (path.endsWith("access_tokens")) { entered.release(); await release.wait; } });
    provider.intercept(interception);
    const controller = new AbortController();
    const action = worker.execute(first.gateway,first.input,{ ...apiDeadline,cancellation: controller.signal });
    const failed = expect(action).rejects.toMatchObject({ code: expect.stringMatching(/cancelled|unknown-issuance/u) });
    await entered.wait;
    controller.abort(new Error("private caller cancellation"));
    await failed;
    const stoppedAt = provider.requests.length;
    release.release();
    await new Promise(resolve => setImmediate(resolve));
    expect(provider.requests).toHaveLength(stoppedAt);
  } finally { await f.close(); }
},40_000);

it("rejects a warm token after another operating-system process revokes the durable credential",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send), { manage } = worker;
    const status = await pending(manage,false);
    const { operationId,workspaceId } = await manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] });
    const candidate = { id: status.id,workspaceId,operationId };
    await manage.verifyCandidate(candidate,apiDeadline);
    await manage.activateCandidate(candidate);
    const first = await admitted(f,status.id);
    await expect(worker.execute(first.gateway,first.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    const child = fork(new URL("./github-credential-revoke-child.ts",import.meta.url),[],{
      execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"]
    });
    const exited = once(child,"exit");
    child.send({ database: f.database,receiptKey: receiptKey(f.database),session: { sessionToken: f.sessionToken,csrfToken: f.csrfToken },
      configuration: { organisationId: f.database,workspaceId: null,ownerId: null,configurationId: "approved",connection: app,signingKeySha256: keyHash(oldKey) },
      candidate: { ...candidate,operationId: "revoke-in-child" } });
    expect((await exited)[0]).toBe(0);
    const before = provider.requests.length;
    const rejected = await admitted(f,status.id);
    await expect(worker.execute(rejected.gateway,rejected.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(before);
  } finally { await f.close(); }
},60_000);
