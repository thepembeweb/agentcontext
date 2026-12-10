import { createHash, createPublicKey, generateKeyPairSync, randomUUID, verify as verifySignature } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { IamState,MongoExecutionPolicies,MongoExecutionStore,MongoExecutionTools,MongoGraphState,
  PersistenceError,validateRecords,type ExecutionAuthority } from "@agentcontext/adapters-mongodb";
import { githubRepositoryCheckTool, type GitHubSetupStatus } from "@agentcontext/contracts/github-setup";
import { SecretFailure } from "@agentcontext/credential-management";
import { canonicalJson, sha256,type ModelJsonObject,type ToolPermissionPolicy,type VersionedReference } from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import type { Clock } from "@agentcontext/ports";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { composeGitHubCredentialWorkload } from "../src/github/onboarding";
import { githubManagementContext } from "../src/github/management";
import { GitHubTokenCache } from "../src/github/token-cache";
import { protectedGitHubClient, protectedGitHubServer } from "../src/github/workload-channel";
import { githubInventoryRequest, githubSnapshotRequest } from "../src/github/source-access";
import { publishGitHubFixture } from "./github-publication";
import { runGitHubAgentWorkspaceFixture } from "./github-agent-workspace";
import { githubRepositoryTemplate } from "../../../packages/demo-runtime/src/management-catalog";
import { executionAuthority } from "../../api/src/durable-execution";
import { verifySourceAcquisition } from "./github-source-integrity";
import { fixtureCommit,readFixture } from "./github-read-fixture";
import type { GitHubFetch } from "../src/github/transport";
import type { GitHubDeploymentPlan } from "../src/github/acceptance-plan";
import { githubCanaryReference,verifySelectedGitHubProvider } from "../src/github/acceptance-provider";
import * as storageModule from "../src/provider";
import { clock,fixtureStorage,openChild,openFixture,testProvider } from "./fixture";

type Fixture = Awaited<ReturnType<typeof openFixture>>;
const now = clock.now().getTime();
const apiDeadline = { deadline: now+30_000 };

it("verifies only the exact selected-provider canary material and returns a digest",async () => {
  const f = await openFixture();
  try {
    const plan: GitHubDeploymentPlan = {
      version: 2,baseline: "b".repeat(40),candidate: "a".repeat(40),campaign: "selected-provider-fixture",
      deployment: "test",provider: testProvider,deploymentManifestDigest: "c".repeat(64),
      deadline: "2026-01-02T00:00:00Z",maxRequests: 2,
      scope: { organisationId: f.actor.organisationId,accountId: 40,repositoryIds: [60],excludedRepositoryId: 61,
        installationId: 30,patUserId: 50,agentWorkspaceId: f.actor.workspaceId,knowledgeWorkspaceId: "knowledge",appId: 20,
        appKeyFingerprint: "d".repeat(64),executionStrategy: "scripted-repository-investigator" },
      allocations: [{ phase: "protected-bootstrap",runId: "bootstrap",maxRequests: 0 },
        { phase: "selected-provider",runId: "provider",maxRequests: 2 }]
    };
    const marker = "ac-github-acceptance-canary-"+createHash("sha256").update(f.database).digest("hex");
    const env = { ...process.env,SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_PROVIDER_MODE: "local-test",
      CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test" };
    const storage = await fixtureStorage(f.runtime), writer = await storage.writer();
    try { await writer.store(githubCanaryReference(plan),{ authentication: "github-installation",privateKey: marker },true); }
    finally { writer.close(); }
    const common = { database: f.database,canary: createHash("sha256").update(marker).digest("hex") };
    const configuration = testProvider === "mongodb" ? { ...common,type: "mongodb" as const,deployment: "test" } :
      { ...common,type: "aws-secrets-manager" as const,account: "123456789012",region: "us-east-1" as const,
        namespace: "test",roleName: "test",roleId: "AROA000000000000" };
    const input = { database: f.runtime,plan,configuration,env,clock };
    const digest = await verifySelectedGitHubProvider(input);
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(digest).not.toBe(configuration.canary);
    await expect(verifySelectedGitHubProvider({ ...input,configuration: { ...configuration,canary: "0".repeat(64) } })).rejects.toThrow();
    await expect(verifySelectedGitHubProvider({ ...input,plan: { ...plan,campaign: "other" } })).rejects.toThrow();
  } finally { await f.close(); }
},60_000);

async function fixtureChannel(f: Fixture, worker: Awaited<ReturnType<typeof composeGitHubCredentialWorkload>>, connectorId: string) {
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\ac-github-"+randomUUID() : join(tmpdir(),"ac-github-"+randomUUID()+".sock");
  const token = createHash("sha256").update(randomUUID()).digest("hex");
  const settings = { socketPath,token,authenticationDigest: createHash("sha256").update(token).digest("hex"),
    scopeDigest: "1".repeat(64),deploymentDigest: "2".repeat(64),organisationId: f.actor.organisationId,
    agentWorkspaceId: f.actor.workspaceId,knowledgeWorkspaceId: f.actor.workspaceId };
  const server = protectedGitHubServer(settings,clock,{
    health: () => ({ stage: "operational", bootNonce: "3".repeat(64) }),
    current: ({ input }) => !("connectorId" in input) || input.connectorId === connectorId,
    tools: worker.tools!,sources: worker.sources!
  });
  server.listen(socketPath);
  await once(server,"listening");
  return { client: protectedGitHubClient(settings,clock),
    close: () => new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve())) };
}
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
const version = ({ id,setupRevision,accessRevision }: Pick<GitHubSetupStatus,"id" | "setupRevision" | "accessRevision">) =>
  ({ id,setupRevision,accessRevision });

function githubFixture(allowMetadataOnly = false) {
  const requests: string[] = [], posts: number[][] = [];
  const tokens = new Map<string,number[]>();
  const signingKeys = new Set([oldKey]), lostRepositories = new Set<number>();
  let acceptedPat = patMaterial("a").token;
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
      expect([...signingKeys].some(key => verifySignature("RSA-SHA256",Buffer.from(header+"."+payload),
        publicKey(key),Buffer.from(signature,"base64url")))).toBe(true);
      if (!path.endsWith("access_tokens")) return Response.json({ ...installation,suspended_at: suspend ? clock.now().toISOString() : null });
      const body = JSON.parse(String(options.body)) as { repository_ids: number[]; permissions: { metadata: "read"; contents?: "read" } };
      expect(body.permissions).toEqual(allowMetadataOnly && body.permissions.contents === undefined ?
        { metadata: "read" } : { metadata: "read",contents: "read" });
      posts.push(body.repository_ids);
      if (body.repository_ids.some(id => lostRepositories.has(id))) return new Response(null,{ status: 422 });
      const token = "ghs_"+String(posts.length).padStart(30,"0");
      const ids = grantExtra ? [...body.repository_ids,62] : body.repository_ids;
      tokens.set(token,ids);
      return Response.json({ token,expires_at: new Date(now+3600_000).toISOString(),permissions: body.permissions,
        repositories: ids.map(id => ({ id })), repository_selection: "selected" },{ status: 201 });
    }
    const record = (id: number) => ({ ...repo(id),...(transfer && { owner: { id: 99,login: "elsewhere" } }),
      ...(isPublic && { private: false,visibility: "public" }) });
    if (path === "/installation/repositories") {
      const repositories = tokens.get(auth)?.filter(id => !lostRepositories.has(id)).map(record);
      return repositories ? Response.json({ repositories,total_count: repositories.length }) : new Response(null,{ status: 401 });
    }
    if (auth !== acceptedPat) return new Response(null,{ status: 401 });
    if (path === "/user") return Response.json({ id: pat.userId,login: "owner" });
    if (path === "/user/repos") return Response.json([record(60),record(61)]);
    if (path.endsWith("/branches")) return Response.json([{ name: "main" }]);
    return Response.json(record(Number(path.split("repo").at(-1))));
  };
  return { send,requests,posts,rotateKey: () => { signingKeys.delete(oldKey); signingKeys.add(newKey); },
    approveNewKey: () => { signingKeys.add(newKey); },loseRepository: (id: number) => { lostRepositories.add(id); },
    rotatePat: () => { acceptedPat = patMaterial("b").token; },
    suspend: (state: boolean) => { suspend = state; },transfer: (state: boolean) => { transfer = state; },
    grantExtra: (state: boolean) => { grantExtra = state; },public: (state: boolean) => { isPublic = state; },
    intercept: (work: typeof intercept) => { intercept = work; } };
}

type Storage = Awaited<ReturnType<typeof storageModule.composeStorage>>;

async function workload(f: Fixture, send: GitHubFetch, personal = false, privateKey = oldKey, runtime = f.runtime,
  options: { reader?: (read: Storage["reader"]) => Storage["reader"]; env?: NodeJS.ProcessEnv; clock?: Clock; authority?: ExecutionAuthority;
    reservePhysicalRequest?: () => void } = {}) {
  const env = { ...process.env,SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_PROVIDER_MODE: "local-test",
    CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",CREDENTIAL_NAMESPACE: "test",
    CREDENTIAL_RECEIPT_KEY: receiptKey(f.database),...options.env };
  const original = storageModule.composeStorage, wrap = options.reader;
  const spy = wrap && vi.spyOn(storageModule,"composeStorage").mockImplementationOnce(async (...args) => {
    const storage = await original(...args);
    return { ...storage,reader: wrap(storage.reader) };
  });
  try {
    const worker = await composeGitHubCredentialWorkload(runtime,options.clock ?? clock,{ next: () => randomUUID() },env,{
      organisationId: f.database,workspaceId: personal ? f.actor.workspaceId : null,ownerId: personal ? f.actor.principalId : null,
      configurationId: "approved",connection: personal ? pat : app,signingKeySha256: personal ? null : keyHash(privateKey)
    },async () => privateKey,send,options.authority,options.reservePhysicalRequest);
    const manage = await worker.authenticate({ sessionToken: f.sessionToken,csrfToken: f.csrfToken });
    return { ...worker,manage };
  } finally { spy?.mockRestore(); }
}

type Management = Awaited<ReturnType<typeof workload>>["manage"];
async function pending(manage: Management, personal: boolean, repositoryIds = personal ? [60] : [61,60], operationId = "create") {
  const created = await manage.create(personal ? { authentication: pat.authentication,operationId,expiresAt: now+3600_000 } :
    { authentication: app.authentication,operationId });
  let ready = await manage.submit(version(created),personal ? patMaterial("a") : undefined);
  if (!personal) {
    const callback = await manage.beginCallback(version(ready));
    ready = await manage.acceptCallback({ id: ready.id,state: callback.state,installationId: app.installationId });
  }
  const selected = await manage.select({ ...version(ready),repositoryIds });
  return manage.verify(version(selected));
}

async function activeConnector(f: Fixture, manage: Management, personal = false, repositoryIds = [60]) {
  if (personal) await f.db.collection("workspace_modes").updateOne({ workspaceId: f.actor.workspaceId },{ $set: { mode: "independent" } });
  const status = await pending(manage,personal,personal ? repositoryIds : [61,60]);
  const { operationId,workspaceId } = await manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds });
  const candidate = { id: status.id,workspaceId,operationId };
  await manage.verifyCandidate(candidate,apiDeadline);
  await manage.activateCandidate(candidate);
  return candidate;
}

async function addManagedWorkspace(f: Fixture, workspaceId: string) {
  const ts = clock.now().toISOString();
  await f.runtime.transaction("fixture-workspace",async tx => {
    const state = new IamState(tx,f.database), base = { schemaVersion: 1,organisationId: f.database };
    await state.insert("iam_workspaces",{ ...base,id: workspaceId,name: "Other",nameKey: "other",description: "",
      type: "agent",publicationPolicy: "require-independent-reviewer",createdBy: f.actor.principalId,createdAt: ts,updatedAt: ts });
    await state.insert("workspace_modes",{ ...base,workspaceId,mode: "managed",status: "active",
      generation: 1,revision: 1,fence: 1,dependencyRevision: 1,authorityRevision: 1 });
  });
}

async function admitted(f: Fixture, connectorId: string, repositoryId = 60, credentialRevision = 1, personal = false,
  tool: VersionedReference = githubRepositoryCheckTool,parameters: ModelJsonObject = {},
  additional: readonly { tool: VersionedReference; arguments: ModelJsonObject & { repositoryId: number } }[] = []) {
  const actor = f.actor,calls = [{ tool,arguments: { ...parameters,repositoryId } },...additional];
  const { organisationId,workspaceId,principalId } = actor, scope = { organisationId,workspaceId };
  const base = executionFixture(), ts = clock.now().toISOString();
  const e = { ...base,...scope,id: randomUUID(),principalId,compositionSnapshot: { ...base.compositionSnapshot,...scope,
    tools: calls.map(call => ({ tool: call.tool,connectorId })),connectorBindings: [{ connectorId,mode: personal ? "independent" as const : "managed" as const,
      resourceIds: [...new Set(calls.map(call => String(call.arguments.repositoryId)))],requiredCapabilities: ["read"] }] } };
  const policy = { approvalRequired: false,validUntil: now+60_000 };
  const store = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({ role: "owner",revision: 1,validUntil: policy.validUntil }) },
    clock,{ next: () => randomUUID() });
  for (const { tool } of calls) await f.db.collection("exec_definitions").updateOne({ ...scope,kind: "tool","value.id": tool.id,"value.version": tool.version },
    { $setOnInsert: { ...scope,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: principalId,createdAt: ts,name: "Repository check",
      description: "",status: "active",inputSchema: { id: "github-repository-check-input",version: 1 },
      outputSchema: { id: "github-repository-check-output",version: 1 },capabilities: ["external-read"],
      sideEffect: "read-only",timeoutMs: 5000,maxAttempts: 1,
      ...(tool.id !== githubRepositoryCheckTool.id && { connectorRequirement: { providerId: "github",capabilities: ["read"] } }) } } },{ upsert: true });
  expect(await store.create(e)).toBe("created");
  const lease = await store.acquireLease(e.id,"worker",30_000);
  if (lease.status !== "acquired") throw Error("fixture lease not acquired");
  await store.transition(lease.lease,1,"running",null);
  const graph = e.compositionSnapshot.graph;
  expect(await new MongoGraphState(store,lease.lease).persistCheckpoint({ id: "parent",parentId: null,namespace: "",graph,formatVersion: 1,pendingWrites: [],
    state: { format: 1,checkpoint: { v: 4,id: "parent",ts,channel_versions: {},versions_seen: {},channel_values: { data: {
      format: 1,graph: { ...graph },executionId: e.id,steps: 2,turn: 1,messages: [],
      outcome: { kind: "tool-calls",calls: calls.map((call,index) => ({
        id: index ? "proposal-"+index : "proposal",modelCallId: "turn-1",tool: { ...call.tool },arguments: call.arguments
      })) },edge: null,finished: false
    } } },metadata: { source: "loop",step: 2,parents: {} },newVersions: {} } })).toBe("persisted");
  const gateway = new MongoExecutionTools(store,lease.lease,async () => policy);
  const reserve = async (ordinal: number) => {
    const { tool,arguments: args } = calls[ordinal]!,resource = { id: String(args.repositoryId) };
    const argumentsHash = await sha256(canonicalJson(args));
    const occurrence = { namespace: "",nodeId: "tools",occurrence: "turn-1",ordinal };
    const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1",organisationId,workspaceId,e.id,1,graph.id,graph.version,"","tools","turn-1",ordinal]));
    await gateway.ensureIntent({ tool,connectorId,resource,invocationId,idempotencyKey: await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash),
      argumentsHash,occurrence,effect: "read-only",argumentHashAlgorithm: "sha256-json-v1",checkpointId: "parent",maxAttempts: 1 });
    const claim = await gateway.claim(invocationId,1);
    if (claim.status !== "admitted") throw Error("fixture attempt not admitted");
    return { ...actor,connectorId,arguments: args,receipt: claim.receipt,credentialRevision };
  };
  return { gateway,input: await reserve(0),reserve,store,policy };
}

it.each([false,true])("publishes admitted GitHub reads and foreground snapshots with personal=%s",async personal => {
  const f = await openFixture(),provider = githubFixture(true),fixture = readFixture();
  let materialReads = 0,authorityChecks = 0,physicalRequests = 0;
  const authority: ExecutionAuthority = { async check() {
    authorityChecks++;
    return { role: "owner",revision: 1,validUntil: now+60_000 };
  } };
  const send: GitHubFetch = fixture.send(provider.send);
  let remote: Awaited<ReturnType<typeof fixtureChannel>> | undefined;
  try {
    const worker = await workload(f,send,personal,oldKey,f.runtime,{ authority,reservePhysicalRequest: () => { physicalRequests++; },
      reader: open => async () => {
        const reader = await open();
        return { ...reader,readExact: (...args) => { materialReads++; return reader.readExact(...args); } };
      }
    });
    const { id: connectorId } = await activeConnector(f,worker.manage,personal);
    const proof = { sessionToken: f.sessionToken,csrfToken: f.csrfToken };
    remote = await fixtureChannel(f,worker,connectorId);
    const { client } = remote;
    const tools = worker.tools!,sources = worker.sources!;
    const metadata = [];
    for (let i = 0; i < 2; i++) {
      const tool = { id: "github.repository.get",version: 1 } as const;
      const attempt = await admitted(f,connectorId,60,1,personal,tool);
      const before = { reads: materialReads,checks: authorityChecks,requests: fixture.calls.length,tokens: provider.posts.length };
      const started = performance.now();
      await expect(client.execute(proof,{ ...attempt.input,tool },apiDeadline)).resolves.toMatchObject({ effect: "completed" });
      metadata.push({ ms: Math.round(performance.now()-started),reads: materialReads-before.reads,checks: authorityChecks-before.checks,
        requests: fixture.calls.length-before.requests,tokens: provider.posts.length-before.tokens });
    }
    expect(metadata.map(result => result.tokens)).toEqual(personal ? [0,0] : [1,0]);
    const tool = { id: "github.repository.file.read",version: 1 } as const;
    const args = { repositoryId: 60,ref: "main",path: "docs/README.md" };
    const admittedFile = await admitted(f,connectorId,60,1,personal,tool,args);
    const request = { ...admittedFile.input,tool };
    const { arguments: _input,credentialRevision: _revision,...retrieval } = request;
    const beforeAuthorityDenials = fixture.calls.length;
    await expect(client.execute(proof,{ ...request,principalId: f.second.principalId },apiDeadline)).rejects.toThrow("channel unavailable");
    await expect(client.execute(proof,{ ...request,sessionId: f.second.sessionId },apiDeadline)).rejects.toThrow("channel unavailable");
    await expect(client.execute({ ...proof,csrfToken: "x".repeat(43) },request,apiDeadline)).rejects.toThrow("channel unavailable");
    expect(fixture.calls).toHaveLength(beforeAuthorityDenials);
    await expect(tools.execute({ ...proof,csrfToken: "x".repeat(43) },request,apiDeadline)).rejects.toThrow("authority-denied");
    await expect(tools.execute(proof,{ ...request,arguments: { ...args,path: "README.md" } },apiDeadline)).rejects.toThrow("authority-denied");
    const prior = { reads: materialReads,checks: authorityChecks,requests: fixture.calls.length,posts: provider.posts.length };
    const started = performance.now();
    await expect(tools.execute(proof,request,apiDeadline)).resolves.toEqual({ effect: "completed",resultRef: "tool:"+request.receipt.attemptId });
    const cold = { ms: Math.round(performance.now()-started),reads: materialReads-prior.reads,checks: authorityChecks-prior.checks,
      requests: fixture.calls.length-prior.requests,tokens: provider.posts.length-prior.posts };
    expect(cold.reads).toBe(3);
    const disclosed = await client.retrieve(proof,retrieval,apiDeadline);
    expect(disclosed.value).toMatchObject({ repositoryId: 60,commitSha: fixtureCommit,blobSha: fixture.blob,trust: "untrusted-external" });
    await expect(tools.execute(proof,request,apiDeadline)).rejects.toThrow("authority-denied");
    const warmArgs = { repositoryId: 60,ref: "main",path: "docs" };
    const warmTool = { id: "github.repository.directory.list",version: 1 };
    const warm = await admitted(f,connectorId,60,1,personal,warmTool,warmArgs);
    const beforeWarm = { requests: fixture.calls.length,posts: provider.posts.length,reads: materialReads,checks: authorityChecks };
    const warmStarted = performance.now();
    await expect(tools.execute(proof,{ ...warm.input,tool: warmTool },apiDeadline)).resolves.toMatchObject({ effect: "completed" });
    const warmResult = { ms: Math.round(performance.now()-warmStarted),reads: materialReads-beforeWarm.reads,checks: authorityChecks-beforeWarm.checks,
      requests: fixture.calls.length-beforeWarm.requests,tokens: provider.posts.length-beforeWarm.posts };
    expect(warmResult.tokens).toBe(0);
    await expect(client.inventory({ sessionToken: proof.sessionToken },{ workspaceId: f.actor.workspaceId,connectorId },apiDeadline))
      .resolves.toMatchObject({ repositories: [60],providerObserved: false });
    const { binding,ingest } = await publishGitHubFixture(f,{ ...sources,
      inventory: (session,input,control) => client.inventory(session,githubInventoryRequest.parse(input),control),
      async snapshot(session,input,control) {
        const binding = githubSnapshotRequest.parse(input);
        const before = fixture.calls.length;
        await expect(client.snapshot(session,{ ...binding,sourceRevision: binding.sourceRevision+1 },control)).rejects.toThrow("channel unavailable");
        expect(fixture.calls).toHaveLength(before);
        return client.snapshot(session,binding,control);
      }
    },connectorId,personal,() => fixture.calls.length);
    console.info(JSON.stringify({ provider: testProvider,authentication: personal ? "PAT" : "App",metadata,cold,warm: warmResult,ingest }));
    await expect(tools.retrieve(proof,retrieval,apiDeadline)).rejects.toThrow("authority-denied");
    await expect(sources.snapshot(proof,binding,apiDeadline)).rejects.toThrow("authority-denied");
    expect(physicalRequests).toBe(fixture.calls.length);
  } finally {
    try { await remote?.close(); } finally { await f.close(); }
  }
},60_000);

it.each([false,true])("runs the public controlled Agent Builder and repository graph with personal=%s",async personal => {
  const f = await openFixture(),provider = githubFixture(true);
  const fixture = readFixture("# Architecture\n\nThe fixture service separates authentication and repository reads.\n");
  let remote: Awaited<ReturnType<typeof fixtureChannel>> | undefined;
  let connectorId: string;
  const { executionLimits:ceilings,modelConfiguration:{ providerId,modelId } } = githubRepositoryTemplate;
  const ids = { next: () => randomUUID() };
  const authority: ExecutionAuthority = { check: (...args) =>
    executionAuthority({ clock,ids,ceilings,providerId,modelId,github:{ connectorId } }).check(...args) };
  try {
    const worker = await workload(f,fixture.send(provider.send),personal,oldKey,f.runtime,{ authority });
    ({ id:connectorId } = await activeConnector(f,worker.manage,personal));
    remote = await fixtureChannel(f,worker,connectorId);
    await runGitHubAgentWorkspaceFixture(f,remote.client,connectorId,() => fixture.calls.length);
  } finally {
    try { await remote?.close(); } finally { await f.close(); }
  }
},150_000);

it.each([false,true])("GitHub R01 binds protected snapshot contents, authority, and replay with personal=%s",async personal => {
  const f = await openFixture(),provider = githubFixture(true),fixture = readFixture();
  try {
    const worker = await workload(f,fixture.send(provider.send),personal);
    const { id } = await activeConnector(f,worker.manage,personal);
    await verifySourceAcquisition(f,worker.sources!,id,fixture.markIncomplete);
  } finally { await f.close(); }
},60_000);

it.each([false,true])("GitHub R01 fences historical results, traces, and replay with personal=%s",async personal => {
  const f = await openFixture(),provider = githubFixture(true),first = readFixture(),second = readFixture("Second repository fixture",61);
  const send = first.send(second.send(provider.send));
  let remote: Awaited<ReturnType<typeof fixtureChannel>> | undefined;
  const authority: ExecutionAuthority = { check: async () => ({ role: "owner",revision: 1,validUntil: now+60_000 }) };
  let reads = 0,custodyUnavailable = false;
  let enterCustody: (() => Promise<void>) | undefined;
  const readCounter = (open: Storage["reader"]) => async () => {
    const reader = await open();
    return { ...reader,readExact: async (...args: Parameters<typeof reader.readExact>) => {
      reads++;
      if (custodyUnavailable) throw new SecretFailure("unavailable");
      await enterCustody?.();
      return reader.readExact(...args);
    } };
  };
  try {
    const worker = await workload(f,send,personal,oldKey,f.runtime,{ authority,reader: readCounter });
    const { id: connectorId } = await activeConnector(f,worker.manage,personal,[60,61]);
    const proof = { sessionToken: f.sessionToken,csrfToken: f.csrfToken };
    const file = { id: "github.repository.file.read",version: 1 };
    const metadata = { id: "github.repository.get",version: 1 };
    const attempt = await admitted(f,connectorId,60,1,personal,file,{ ref: "main",path: "docs/README.md" },[
      { tool: metadata,arguments: { repositoryId: 61 } }
    ]);
    const one = { ...attempt.input,tool: file };
    const unissued = (await attempt.gateway.find(one.receipt.invocationId))!;
    const claimed = { effect: "completed" as const,resultRef: "tool:"+one.receipt.attemptId };
    await expect(attempt.gateway.markIssue(one.receipt,unissued.idempotencyKey,one.arguments)).rejects.toMatchObject({ code: "conflict" });
    await expect(attempt.gateway.settle(one.receipt,unissued.revision,claimed,{ content: "forged" }))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(attempt.gateway.publish(one.receipt,claimed,{
      tool: file,connectorId,resource: { id: "60" },attemptId: one.receipt.attemptId,argumentHash: unissued.argumentsHash,
      value: { content: "forged" }
    })).rejects.toMatchObject({ code: "conflict" });
    expect(await f.db.collection("exec_evidence").countDocuments({ executionId: one.receipt.fence.executionId })).toBe(0);
    await expect(worker.tools!.execute(proof,one,apiDeadline)).resolves.toEqual(claimed);
    await expect(attempt.gateway.settle(one.receipt,unissued.revision,claimed)).resolves.toBe("unchanged");
    await expect(attempt.gateway.settle(one.receipt,unissued.revision,claimed,{ content: "forged" }))
      .rejects.toMatchObject({ code: "conflict" });
    const two = { ...await attempt.reserve(1),tool: metadata };
    await worker.tools!.execute(proof,two,apiDeadline);
    const { arguments: _args,credentialRevision: _revision,...lookup } = one;
    expect(await worker.tools!.retrieve(proof,lookup,apiDeadline)).toMatchObject({ value: { content: first.content } });
    const replay = await attempt.gateway.recover(one.receipt.invocationId);
    expect(replay).toMatchObject({ status: "replay",resultRef: "tool:"+one.receipt.attemptId });
    expect(replay).not.toHaveProperty("value");
    const { executionId } = one.receipt.fence;
    const restarted = await workload(f,send,personal,oldKey,f.runtime,{ authority,reader: readCounter });
    remote = await fixtureChannel(f,restarted,connectorId);
    const { client } = remote;
    const readProof = { sessionToken: proof.sessionToken };
    const ids = { next: () => randomUUID() };
    const protectedHost = new MongoExecutionStore(f.runtime,f.actor,1,authority,clock,ids,undefined,
      request => client.disclose(readProof,request,apiDeadline));
    const graph = new MongoGraphState(protectedHost,one.receipt.fence);
    expect(await graph.checkpoint()).toMatchObject({ id: "parent" });
    await expect(new MongoGraphState(attempt.store,one.receipt.fence).checkpoint()).rejects.toMatchObject({ code: "not_found" });
    const result = { summary: first.content,repository: "repo61" };
    await attempt.store.stageResult(one.receipt.fence,result);
    const current = await attempt.store.findById(executionId);
    await expect(attempt.store.transition(one.receipt.fence,current.revision,"succeeded",{
      status: "succeeded",summary: "Protected execution result available."
    })).resolves.toMatchObject({ status: "updated" });
    const measurement = { requests: first.calls.length,reads,started: performance.now() };
    await expect(protectedHost.content(executionId,"result")).resolves.toEqual(result);
    // Both dependencies share the exact material reference and proof.
    expect(reads-measurement.reads).toBe(1);
    expect(first.calls.length-measurement.requests).toBe(0);
    console.info(JSON.stringify({ githubR01Disclosure: { provider: testProvider,personal,dependencies: 2,
      ms: Math.round(performance.now()-measurement.started),materialReads: reads-measurement.reads,providerRequests: 0 } }));
    await expect(protectedHost.traces(executionId,0)).resolves.toMatchObject({ events: expect.any(Array) });
    expect(await restarted.tools!.retrieve(proof,lookup,apiDeadline)).toMatchObject({ value: { content: first.content } });
    await expect(attempt.store.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await expect(attempt.store.traces(executionId,0)).rejects.toMatchObject({ code: "not_found" });
    custodyUnavailable = true;
    await expect(protectedHost.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await expect(protectedHost.traces(executionId,0)).rejects.toMatchObject({ code: "not_found" });
    await expect(restarted.tools!.retrieve(proof,lookup,apiDeadline)).rejects.toThrow("authority-denied");
    custodyUnavailable = false;
    await expect(protectedHost.content(executionId,"result")).resolves.toEqual(result);

    const evidence = f.db.collection("exec_evidence");
    const firstFilter = { executionId,attemptId: one.receipt.attemptId };
    const evidenceOne = (await evidence.findOne(firstFilter))!;
    const evidenceTwo = (await evidence.findOne({ executionId,attemptId: two.receipt.attemptId }))!;
    expect(evidenceOne.githubSeal).toMatchObject({ version: 1,signature: expect.any(String) });
    const providerCount = first.calls.length + second.calls.length;
    await evidence.updateOne(firstFilter,{ $set: { "value.content": "forged" } });
    await expect(restarted.tools!.retrieve(proof,lookup,apiDeadline)).rejects.toThrow("authority-denied");
    await expect(protectedHost.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await evidence.updateOne(firstFilter,{ $set: { value: evidenceOne.value,githubSeal: evidenceTwo.githubSeal } });
    await expect(restarted.tools!.retrieve(proof,lookup,apiDeadline)).rejects.toThrow("authority-denied");
    await evidence.updateOne(firstFilter,{ $set: { githubSeal: evidenceOne.githubSeal } });

    const invocations = f.db.collection("exec_invocations");
    const invocationFilter = { executionId,"value.invocationId": two.receipt.invocationId };
    await invocations.updateOne(invocationFilter,{ $set: { "value.status": "failed" } });
    await expect(protectedHost.content(executionId,"result")).resolves.toEqual(result);
    await evidence.updateOne({ executionId,attemptId: two.receipt.attemptId },{ $unset: { githubSeal: "" } });
    await expect(protectedHost.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await evidence.updateOne({ executionId,attemptId: two.receipt.attemptId },{ $set: { githubSeal: evidenceTwo.githubSeal } });
    await invocations.updateOne(invocationFilter,{ $set: { "value.status": "succeeded" } });

    const records = f.db.collection("exec_records");
    const recordFilter = { executionId };
    const originalRecord = (await records.findOne(recordFilter))!;
    await records.updateOne(recordFilter,{ $set: { "value.compositionSnapshot.tools": [] } });
    await expect(protectedHost.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await records.updateOne(recordFilter,{ $set: { "value.compositionSnapshot.tools": originalRecord.value.compositionSnapshot.tools } });
    await expect(protectedHost.content(executionId,"result")).resolves.toEqual(result);
    expect(first.calls.length + second.calls.length).toBe(providerCount);

    const scope = { organisationId: f.actor.organisationId,workspaceId: f.actor.workspaceId };
    const collection = f.db.collection(personal ? "connector_activations" : "connector_shares");
    const filter = { ...scope,...(personal ? { id: connectorId } : { connectorId }) };
    const original = (await collection.findOne(filter))!;
    const allowed = personal ? { resources: original.resources.filter((entry: { member: { providerResourceId: string } }) =>
      entry.member.providerResourceId === "60") } : { githubRepositoryIds: [60] };
    const withdraw = async () => {
      await collection.updateOne(filter,{ $set: allowed,$inc: { revision: 1 } });
      await f.db.collection("workspace_modes").updateOne(scope,{ $inc: { dependencyRevision: 1 } });
    };
    if (personal) {
      enterCustody = async () => { enterCustody = undefined; await withdraw(); };
      await expect(protectedHost.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
      expect(enterCustody).toBeUndefined();
    } else {
      const raced = new MongoExecutionStore(f.runtime,f.actor,1,authority,clock,ids,undefined,async request => {
        const decision = await restarted.tools!.disclose(readProof,request,apiDeadline);
        await withdraw();
        return decision;
      });
      await expect(raced.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    }
    await expect(protectedHost.traces(executionId,0)).rejects.toMatchObject({ code: "not_found" });
    await collection.updateOne(filter,{ $set: personal ? { resources: original.resources } : { githubRepositoryIds: original.githubRepositoryIds },
      $inc: { revision: 1 } });
    await expect(protectedHost.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await f.db.collection("iam_sessions").updateOne({ organisationId: scope.organisationId,id: f.actor.sessionId },
      { $set: { revokedAt: clock.now().toISOString() } });
    await expect(protectedHost.traces(executionId,0)).rejects.toMatchObject({ code: "not_found" });
  } finally {
    try { await remote?.close(); } finally { await f.close(); }
  }
},60_000);

it("GitHub R01 requires current policy and denies historical disclosure after policy restoration",async () => {
  const f = await openFixture(),provider = githubFixture(true),fixture = readFixture();
  const authority: ExecutionAuthority = { check: async () => ({ role: "owner",revision: 1,validUntil: now+60_000 }) };
  try {
    const worker = await workload(f,fixture.send(provider.send),true,oldKey,f.runtime,{ authority });
    const { id: connectorId } = await activeConnector(f,worker.manage,true);
    const proof = { sessionToken: f.sessionToken,csrfToken: f.csrfToken };
    const tool = { id: "github.repository.get",version: 1 };
    const attempt = await admitted(f,connectorId,60,1,true,tool), fence = attempt.input.receipt.fence;
    await worker.tools!.execute(proof,{ ...attempt.input,tool },apiDeadline);
    await attempt.store.stageResult(fence,"Repository evidence");
    const execution = await attempt.store.findById(fence.executionId);
    await attempt.store.transition(fence,execution.revision,"succeeded",{ status: "succeeded",summary: "Protected execution result available." });
    const host = new MongoExecutionStore(f.runtime,f.actor,1,authority,clock,{ next: () => randomUUID() },undefined,
      request => worker.tools!.disclose({ sessionToken: f.sessionToken },request,apiDeadline));
    await expect(host.content(execution.id,"result")).resolves.toBe("Repository evidence");
    const { organisationId,workspaceId,principalId } = f.actor, ts = clock.now().toISOString();
    const policy: ToolPermissionPolicy = { organisationId,workspaceId,id: "github-review-required",revision: 1,name: "Require review",
      subject: { kind: "members" },tool: { kind: "exact",...tool },agentProfileId: null,scope: { kind: "any" },
      effect: "approval-required",status: "active",expiresAt: null,createdBy: principalId,updatedBy: principalId,createdAt: ts,updatedAt: ts };
    const ledger = new MongoExecutionPolicies(attempt.store);
    const audit = { organisationId,workspaceId,actorId: principalId,requestId: "policy-change",timestamp: ts,
      resourceType: "tool-policy",resourceId: policy.id,outcome: "success" as const,metadata: {} };
    await expect(ledger.commit(execution.id,policy,0,0,{ ...audit,id: "require-approval",action: "tool-policy:create" })).resolves.toBe(true);
    await expect(host.content(execution.id,"result")).rejects.toMatchObject({ code: "not_found" });
    const next = await admitted(f,connectorId,60,1,true,tool);
    const requests = fixture.calls.length;
    await expect(worker.tools!.execute(proof,{ ...next.input,tool },apiDeadline)).rejects.toThrow("authority-denied");
    expect(fixture.calls).toHaveLength(requests);
    await expect(ledger.commit(execution.id,{ ...policy,revision: 2,status: "disabled" },1,1,
      { ...audit,id: "restore-policy",action: "tool-policy:disable" })).resolves.toBe(true);
    await expect(host.content(execution.id,"result")).rejects.toMatchObject({ code: "not_found" });
  } finally { await f.close(); }
},60_000);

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
    const secondWorkspace = "second-workspace";
    await addManagedWorkspace(f,secondWorkspace);
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: status.id,workspaceId: secondWorkspace })).toBe(0);
    await expect(manage.enrollWorkspace({ ...query,workspaceId: secondWorkspace,repositoryIds: [61] }))
      .resolves.toMatchObject({ connectorId: status.id,workspaceId: secondWorkspace,revision: 1 });
    expect(await f.db.collection("connector_shares").findOne({ connectorId: status.id,workspaceId: secondWorkspace }))
      .toMatchObject({ githubRepositoryIds: [61] });
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
  } finally { await f.close(); }
},40_000);

it("projects bounded workspace scope from both canonical GitHub records without dispatching upstream", async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const { manage } = await workload(f, provider.send);
    const status = await pending(manage, false);
    const workspaceId = f.actor.workspaceId;
    const { operationId } = await manage.enrollWorkspace({ ...version(status), workspaceId, repositoryIds: [60, 61] });
    const candidate = { id: status.id, workspaceId, operationId };
    const read = () => manage.inspectManagement(status.id);
    expect(await read()).toMatchObject({ progress: "enrolled", credentialStatus: "pending", verifiedRepositoryIds: [60,61],
      shares: [{ workspaceId, kind: "managed-share", repositoryIds: [60,61], status: "active", usable: false, revision: 1, shareRevision: 1 }] });
    await manage.verifyCandidate(candidate, apiDeadline);
    await manage.activateCandidate(candidate);
    expect(await read()).toMatchObject({ progress: "activated", credentialStatus: "active", sharesComplete: true,
      shares: [{ workspaceId, kind: "managed-share", repositoryIds: [60,61], status: "active", usable: true, revision: 1, shareRevision: 1 }] });
    const count = provider.requests.length;
    const shares = f.db.collection("connector_shares"), activations = f.db.collection("connector_activations");
    const filter = { workspaceId, connectorId: status.id }, activationKey = { workspaceId, id: status.id };
    const access = async () => (await read()).shares.find(row => row.workspaceId === workspaceId);
    const full = (await shares.findOne(filter))!;
    await shares.deleteOne(filter);
    expect(await access()).toMatchObject({ status: "unavailable", repositoryIds: [], usable: false, shareRevision: null });
    await shares.insertOne(full);
    await shares.updateOne(filter, { $set: { githubRepositoryIds: [60] } });
    expect(await access()).toMatchObject({ status: "unavailable", repositoryIds: [], usable: false });
    await shares.replaceOne(filter, full);
    const projection = (await activations.findOne(activationKey))!;
    await activations.updateOne(activationKey, { $set: { originId: "different-origin" } });
    expect(await access()).toMatchObject({ status: "unavailable", repositoryIds: [], usable: false });
    await activations.replaceOne(activationKey, projection);
    const modes = f.db.collection("workspace_modes");
    await modes.updateOne({ workspaceId }, { $set: { mode: "independent" } });
    expect(await access()).toMatchObject({ status: "unavailable", repositoryIds: [], usable: false });
    await modes.updateOne({ workspaceId }, { $set: { mode: "managed" } });
    await manage.restrictWorkspace({ ...activationKey, expectedRevision: 1, repositoryIds: [60] });
    expect(await access()).toMatchObject({ status: "active", repositoryIds: [60], usable: true, revision: 2, shareRevision: 2 });
    await expect(manage.restrictWorkspace({ ...activationKey, expectedRevision: 1, repositoryIds: [] })).rejects.toThrow();
    await manage.restrictWorkspace({ ...activationKey, expectedRevision: 2, repositoryIds: [] });
    expect(await access()).toMatchObject({ status: "revoked", repositoryIds: [], usable: false, revision: 3, shareRevision: 3 });
    const { _id: _excluded, ...copy } = full;
    await shares.insertMany(Array.from({ length: 101 }, (_, index) => ({
      ...copy, workspaceId: "projection-bound-" + String(index).padStart(3, "0")
    })));
    const limited = await read();
    expect(limited.sharesComplete).toBe(false);
    expect(limited.shares).toHaveLength(100);
    expect(limited.shares.every(row => !row.usable)).toBe(true);
    expect(provider.requests).toHaveLength(count);
  } finally { await f.close(); }
}, 40_000);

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
    const worker = await workload(f,provider.send,false,oldKey,f.runtime,{ env: { GITHUB_TOKEN_CACHE_CONCURRENT: "1" } }), { manage } = worker;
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
    const afterSetup = provider.requests.length;
    const entered = barrier(), release = barrier();
    const interception = vi.fn(async path => { if (path.endsWith("access_tokens")) { entered.release(); await release.wait; } });
    provider.intercept(interception);
    const controller = new AbortController();
    const action = worker.execute(first.gateway,first.input,{ ...apiDeadline,cancellation: controller.signal });
    const failed = expect(action).rejects.toMatchObject({ code: "unknown-issuance" });
    try {
      await entered.wait;
      controller.abort(new Error("private caller cancellation"));
      await failed;
      for (let n=0;n<2;n++) {
        const next = await admitted(f,status.id);
        await expect(worker.execute(next.gateway,next.input,apiDeadline)).rejects.toMatchObject({ code: "busy" });
      }
      expect(provider.requests.slice(afterSetup).filter(path => path.endsWith("access_tokens"))).toHaveLength(1);
    } finally { release.release(); }
    const stoppedAt = provider.requests.length;
    await new Promise(resolve => setImmediate(resolve));
    expect(provider.requests).toHaveLength(stoppedAt);
    const replacement = await admitted(f,status.id);
    await expect(worker.execute(replacement.gateway,replacement.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
  } finally { await f.close(); }
},40_000);

it.each([false,true])("observes exact protected custody at dispatch and disclosure (personal=%s)",async personal => {
  const f = await openFixture(), provider = githubFixture();
  try {
    let reads = 0;
    let substituteAt = 0, failureAt = 0, unavailable = false;
    const substitute = personal ? patMaterial("b") : { authentication: app.authentication,privateKey: newKey };
    const worker = await workload(f,provider.send,personal,oldKey,f.runtime,{ reader: open => async () => {
      const reader = await open();
      return { ...reader,async readExact(...args) {
        const stage = ++reads;
        if (unavailable) throw new SecretFailure("unavailable");
        if (stage === failureAt) throw new SecretFailure("missing-version");
        if (stage === substituteAt) return substitute;
        return reader.readExact(...args);
      } };
    } });
    const candidate = await activeConnector(f,worker.manage,personal);
    const execute = async () => {
      reads = 0;
      const request = await admitted(f,candidate.id,60,1,personal);
      return worker.execute(request.gateway,request.input,apiDeadline);
    };
    const expectAllowed = async () => {
      await expect(execute()).resolves.toEqual({ repositoryId: 60,verified: true });
      expect(reads).toBe(3);
    };
    const deniedWithoutDispatch = async () => {
      const requests = provider.requests.length;
      await expect(execute()).rejects.toMatchObject({ code: "authority-denied",message: "authority-denied" });
      expect(provider.requests).toHaveLength(requests);
    };
    await expectAllowed();
    const afterCold = provider.posts.length;
    await expectAllowed();
    expect(provider.posts).toHaveLength(afterCold);
    substituteAt = 1;
    await deniedWithoutDispatch();
    substituteAt = 2;
    await deniedWithoutDispatch();
    substituteAt = 0;
    failureAt = 2;
    await deniedWithoutDispatch();
    failureAt = 0;
    await expectAllowed();

    let requests = provider.requests.length;
    substituteAt = 3;
    await expect(execute()).rejects.toMatchObject({ code: "authority-denied",message: "authority-denied" });
    expect(reads).toBe(3);
    expect(provider.requests.length).toBeGreaterThan(requests);
    substituteAt = 0;
    await expectAllowed();
    unavailable = true;
    await deniedWithoutDispatch(); // Warm entry fails closed and is invalidated.
    await deniedWithoutDispatch(); // A cold retry cannot dispatch either.
    unavailable = false;
    await expectAllowed();
    requests = provider.requests.length;
    provider.intercept(async () => { unavailable = true; });
    await expect(execute()).rejects.toMatchObject({ code: "authority-denied",message: "authority-denied" });
    expect(reads).toBe(3);
    expect(provider.requests.length).toBeGreaterThan(requests);
    provider.intercept(async () => {});
    unavailable = false;
    await expectAllowed();
    const op = { operationId: candidate.operationId };
    const operations = f.db.collection("connector_credential_operations");
    await operations.updateOne(op,{ $set: { "verifiedProjection.github.namespacePin": "0".repeat(64) } });
    await deniedWithoutDispatch();
    expect(reads).toBe(0);
  } finally { await f.close(); }
},90_000);

it.runIf(testProvider === "mongodb")("denies an independently warm token after vault key withdrawal",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send);
    const candidate = await activeConnector(f,worker.manage);
    const cold = await admitted(f,candidate.id);
    await expect(worker.execute(cold.gateway,cold.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    const op = await f.db.collection("connector_credential_operations").findOne({ operationId: candidate.operationId });
    if (!op) throw Error("missing synthetic operation");
    const material = f.db.collection("secret_material");
    const envelope = await material.findOne({ ...op.ref,deployment: "test" });
    if (!envelope) throw Error("missing synthetic vault envelope");
    await material.deleteOne({ _id: envelope._id });
    const missing = await admitted(f,candidate.id), duringDeletion = provider.requests.length;
    await expect(worker.execute(missing.gateway,missing.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(duringDeletion);
    await material.insertOne(envelope);
    const restored = await admitted(f,candidate.id);
    await expect(worker.execute(restored.gateway,restored.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    const requests = provider.requests.length;
    const vault = f.db.collection("secret_vault"), config = await vault.findOne({ deployment: "test" });
    if (!config) throw Error("missing synthetic vault");
    const old = config.keys[0];
    await vault.updateOne({ _id: config._id },{ $set: { keys: [{ ...old,state: "retired" },{ ...old,id: "replacement-kek",state: "active" }] } });
    const warm = await admitted(f,candidate.id);
    await expect(worker.execute(warm.gateway,warm.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(requests);
  } finally { await f.close(); }
},45_000);

it.each(["rotation","revocation"])("fences %s during a protected custody read",async transition => {
  const f = await openFixture(), peer = await openChild(f.database), provider = githubFixture();
  const entered = barrier(), release = barrier();
  try {
    let reads = 0, holdAt = 0;
    const worker = await workload(f,provider.send,false,oldKey,f.runtime,{ reader: open => async () => {
      const reader = await open();
      return { ...reader,async readExact(...args) {
        const material = await reader.readExact(...args);
        if (++reads === holdAt) { entered.release(); await release.wait; }
        return material;
      } };
    } });
    const candidate = await activeConnector(f,worker.manage);
    const other = await workload(f,provider.send,false,newKey,peer);
    const command = { ...candidate,operationId: "custody-"+transition };
    if (transition === "rotation") {
      provider.approveNewKey();
      await other.manage.submitRotation({ ...command,expectedRevision: 1,expiresAt: null });
      await other.manage.verifyCandidate(command,apiDeadline);
    }
    reads = 0;
    holdAt = transition === "rotation" ? 2 : 3;
    const input = await admitted(f,candidate.id), requests = provider.requests.length;
    const result = worker.execute(input.gateway,input.input,apiDeadline);
    const denied = expect(result).rejects.toMatchObject({ code: "authority-denied" });
    await Promise.race([entered.wait,result]);
    const beforeChange = provider.requests.length;
    if (transition === "rotation") await other.manage.activateCandidate(command);
    else await other.manage.revokeCredential(command,1);
    release.release();
    await denied;
    if (transition === "rotation") expect(beforeChange).toBe(requests);
    expect(provider.requests).toHaveLength(beforeChange);
  } finally { release.release(); await peer.close(); await f.close(); }
},55_000);

it("fences restored workspace authority and live policy changes across the original issue receipt",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send);
    const candidate = await activeConnector(f,worker.manage);
    const scope = { organisationId: f.database,workspaceId: f.actor.workspaceId };
    for (const phase of ["resolve","issue","dispatch","approval"] as const) {
      const entered = barrier(), release = barrier(), request = await admitted(f,candidate.id);
      const action = request.gateway.githubCredentialAction.bind(request.gateway);
      let held = false;
      const heldProvider = phase === "dispatch" || phase === "approval";
      if (heldProvider) provider.intercept(async () => {
        if (held) return;
        held = true;
        entered.release();
        await release.wait;
      });
      else vi.spyOn(request.gateway,"githubCredentialAction").mockImplementationOnce((...args) => {
        const port = action(...args);
        return { ...port,async current(...input) {
          const result = await port.current(...input);
          if (input[1] === phase) {
            entered.release();
            await release.wait;
          }
          return result;
        } };
      });
      const before = provider.requests.length;
      const denied = expect(worker.execute(request.gateway,request.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
      try {
        await entered.wait;
        if (phase === "resolve") {
          // Restoring permission leaves the same actor authorized, but changes the historical authority revision.
          const memberships = f.db.collection("iam_memberships"), filter = { ...scope,userId: f.actor.principalId };
          await memberships.updateOne(filter,{ $set: { role: "viewer" } });
          await f.db.collection("workspace_modes").updateOne(scope,{ $inc: { authorityRevision: 1 } });
          await memberships.updateOne(filter,{ $set: { role: "owner" } });
          await f.db.collection("workspace_modes").updateOne(scope,{ $inc: { authorityRevision: 1 } });
        } else if (phase === "issue") {
          await f.db.collection("exec_policies").insertOne({ ...scope,schemaVersion: 1,epoch: 1,
            value: { id: "retired-fixture-policy",status: "retired",revision: 1 } });
        } else if (phase === "dispatch") {
          await f.db.collection("iam_organisations").updateOne({ id: f.database },{ $inc: { revision: 1 } });
        } else {
          request.policy.approvalRequired = true;
        }
      } finally { release.release(); }
      await denied;
      expect(provider.requests.length-before).toBe(heldProvider ? 1 : 0);
      expect(await f.db.collection("exec_attempts").findOne({ "value.attemptId": request.input.receipt.attemptId }))
        .toMatchObject({ issuedAt: phase === "resolve" ? null : expect.any(String) });
      provider.intercept(async () => {});
    }
    const success = await admitted(f,candidate.id);
    await expect(worker.execute(success.gateway,success.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
  } finally { await f.close(); }
},60_000);

it("rejects expired, settled and background receipts and incompatible provider action scope",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send), candidate = await activeConnector(f,worker.manage);
    const requests = provider.requests.length;
    for (const state of ["expired","completed","cancelled","background"] as const) {
      const { gateway,input } = await admitted(f,candidate.id);
      const { executionId } = input.receipt.fence;
      if (state === "completed") {
        await f.db.collection("exec_invocations").updateOne({ executionId,"value.invocationId": input.receipt.invocationId },
          { $set: { "value.status": "succeeded" } });
      } else {
        const fields = {
          expired: { "lease.expiresAt": clock.now().toISOString() },
          cancelled: { "value.status": "cancelled" },
          background: { "value.trigger": { triggerId: "fixture-trigger",version: 1,occurrenceId: "fixture-occurrence" } }
        }[state];
        await f.db.collection("exec_records").updateOne({ executionId },{ $set: fields });
      }
      await expect(worker.execute(gateway,input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
      expect(await f.db.collection("exec_attempts").findOne({ "value.attemptId": input.receipt.attemptId }))
        .toMatchObject({ issuedAt: null });
    }
    const { gateway,input } = await admitted(f,candidate.id);
    const aws = gateway.credentialAction(f.service,githubRepositoryCheckTool,"read",input.arguments,
      { connectorId: candidate.id,resourceId: "60",region: "us-east-1" });
    await expect(aws.current(input,"resolve")).rejects.toMatchObject({ code: "not_found" });
    await expect(worker.execute(gateway,{ ...input,connectorId: "another-provider" },apiDeadline))
      .rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(requests);
  } finally { await f.close(); }
},45_000);

it("denies GitHub use when a share carries AWS tuples or mismatched repository IDs",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    const worker = await workload(f,provider.send), candidate = await activeConnector(f,worker.manage);
    const filter = { workspaceId: f.actor.workspaceId,connectorId: candidate.id };
    const shares = f.db.collection("connector_shares"), requests = provider.requests.length;
    const awsTargets = [{ providerResourceId: "60",region: "us-east-1",capability: "read" }];
    await shares.updateOne(filter,{ $set: { githubRepositoryIds: [61] } });
    const denied = async () => {
      const action = await admitted(f,candidate.id);
      await expect(worker.execute(action.gateway,action.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
      expect(provider.requests).toHaveLength(requests);
    };
    await denied();
    await shares.updateOne(filter,{ $unset: { githubRepositoryIds: "" },$set: { targets: awsTargets } });
    await denied();
    await shares.updateOne(filter,{ $set: { githubRepositoryIds: [60] } });
    await denied();
    await shares.updateOne(filter,{ $unset: { targets: "" } });
    const action = await admitted(f,candidate.id);
    await expect(worker.execute(action.gateway,action.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
  } finally { await f.close(); }
},45_000);

it("bounds stalled issue admission and withholds dispatch after an interrupted issue acknowledgement",async () => {
  const f = await openFixture(), provider = githubFixture();
  try {
    let instant = now;
    const worker = await workload(f,provider.send,false,oldKey,f.runtime,{ clock: { now: () => new Date(instant) } });
    const candidate = await activeConnector(f,worker.manage);
    for (const stage of ["resolve","issue","acknowledgement"] as const) {
      const entered = barrier(), release = barrier(), exited = barrier();
      const controller = new AbortController();
      const request = await admitted(f,candidate.id);
      const action = request.gateway.githubCredentialAction.bind(request.gateway);
      vi.spyOn(request.gateway,"githubCredentialAction").mockImplementationOnce((...args) => {
        const port = action(...args);
        return { ...port,async current(...input) {
          if (input[1] !== (stage === "acknowledgement" ? "issue" : stage)) return port.current(...input);
          try {
            if (stage === "acknowledgement") {
              const issued = await port.current(...input);
              entered.release();
              await release.wait;
              return issued;
            }
            entered.release();
            await release.wait;
            return await port.current(...input);
          } finally { exited.release(); }
        } };
      });
      const count = provider.requests.length;
      const denied = expect(worker.execute(request.gateway,request.input,{ ...apiDeadline,cancellation: controller.signal }))
        .rejects.toMatchObject({ code: stage === "acknowledgement" ? "unknown-issue" : "cancelled" });
      try {
        await entered.wait;
        controller.abort();
        await denied;
      } finally { release.release(); }
      await exited.wait;
      expect(provider.requests).toHaveLength(count);
      const inspection = fork(new URL("./github-credential-issue-child.ts",import.meta.url),[],{
        execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"]
      });
      const outcome = once(inspection,"message"), closed = once(inspection,"exit");
      inspection.send({ database: f.database,attemptId: request.input.receipt.attemptId });
      expect((await outcome)[0]).toEqual({ attempts: 1,issues: stage === "acknowledgement" ? 1 : 0 });
      expect((await closed)[0]).toBe(0);
      if (stage === "acknowledgement") {
        await expect(worker.execute(request.gateway,request.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
        expect(provider.requests).toHaveLength(count);
      }
    }
    const deadline = await admitted(f,candidate.id), before = provider.requests.length;
    const action = deadline.gateway.githubCredentialAction.bind(deadline.gateway);
    vi.spyOn(deadline.gateway,"githubCredentialAction").mockImplementationOnce((...args) => {
      const port = action(...args);
      return { ...port,current(...input) {
        if (input[1] === "issue") instant = apiDeadline.deadline;
        return port.current(...input);
      } };
    });
    await expect(worker.execute(deadline.gateway,deadline.input,apiDeadline)).rejects.toMatchObject({ code: "timeout" });
    expect(provider.requests).toHaveLength(before);
    expect(await f.db.collection("exec_attempts").findOne({ "value.attemptId": deadline.input.receipt.attemptId }))
      .toMatchObject({ issuedAt: null });
  } finally { await f.close(); }
},60_000);

it.runIf(process.env.M69C_R01_BENCHMARK === "1")("measures GitHub custody and acquisition with local fixtures",async () => {
  const f = await openFixture(), personal = await openFixture(), provider = githubFixture(), patProvider = githubFixture();
  try {
    let reads = 0, authorityChecks = 0;
    let authorityQueue = Promise.resolve();
    const reader = (open: Storage["reader"]): Storage["reader"] => async () => {
      const reader = await open();
      return { ...reader,async readExact(...args) {
        reads++;
        return reader.readExact(...args);
      } };
    };
    const worker = await workload(f,provider.send,false,oldKey,f.runtime,{ reader });
    const uncached = await workload(f,provider.send,false,oldKey,f.runtime,{ reader });
    const patWorker = await workload(personal,patProvider.send,true,oldKey,personal.runtime,{ reader });
    const appCandidate = await activeConnector(f,worker.manage);
    const patCandidate = await activeConnector(personal,patWorker.manage,true);
    async function prepare(fixture: Fixture,connectorId: string,isPersonal = false) {
      const request = await admitted(fixture,connectorId,60,1,isPersonal);
      const authority = request.gateway.githubCredentialAction.bind(request.gateway);
      vi.spyOn(request.gateway,"githubCredentialAction").mockImplementationOnce((...args) => {
        const source = authority(...args);
        return { ...source,current(...input) {
          const pending = authorityQueue.then(() => { authorityChecks++; return source.current(...input); });
          authorityQueue = pending.then(() => {},() => {});
          return pending;
        } };
      });
      return (selected: typeof worker) => selected.execute(request.gateway,request.input,apiDeadline);
    }
    function meter() {
      const start = performance.now(), initialReads = reads,initialChecks = authorityChecks,posts = provider.posts.length;
      return () => ({ milliseconds: Number((performance.now()-start).toFixed(2)),reads: reads-initialReads,
        authorityChecks: authorityChecks-initialChecks,issuanceCalls: provider.posts.length-posts });
    }
    const first = await prepare(f,appCandidate.id), coldEnd = meter();
    await first(worker);
    const cold = coldEnd();
    const warm = [], pats = [];
    for (let n=0;n<5;n++) {
      const repeat = await prepare(f,appCandidate.id), warmEnd = meter();
      await repeat(worker);
      warm.push(warmEnd());
      const personalRun = await prepare(personal,patCandidate.id,true), patEnd = meter();
      await personalRun(patWorker);
      pats.push(patEnd());
    }
    const entered = barrier(), release = barrier(), joined = barrier();
    provider.intercept(async path => {
      if (path.endsWith("access_tokens")) { entered.release(); await release.wait; }
    });
    const acquire = GitHubTokenCache.prototype.acquire;
    let cacheCalls = 0;
    const spy = vi.spyOn(GitHubTokenCache.prototype,"acquire").mockImplementation(function(this: GitHubTokenCache,...args) {
      const result = acquire.apply(this,args);
      if (++cacheCalls === 2) joined.release();
      return result;
    });
    const lead = await prepare(f,appCandidate.id), follow = await prepare(f,appCandidate.id), concurrentEnd = meter();
    const measured = [lead(uncached)];
    try {
      await Promise.race([entered.wait,measured[0]]);
      measured.push(follow(uncached));
      await Promise.race([joined.wait,measured[1]]);
    } finally {
      release.release();
      await Promise.allSettled(measured);
      spy.mockRestore();
    }
    await Promise.all(measured);
    const concurrent = concurrentEnd();
    expect(cold.issuanceCalls).toBe(1);
    expect(warm.every(sample => sample.issuanceCalls === 0 && sample.reads === 3)).toBe(true);
    expect(pats.every(sample => sample.issuanceCalls === 0 && sample.reads === 3)).toBe(true);
    expect(concurrent).toMatchObject({ reads: 6,issuanceCalls: 1 });
    console.log("M69C_R01_CUSTODY_METRICS "+JSON.stringify({ provider: testProvider,cold,warm,pat: pats,concurrent }));
  } finally { await personal.close(); await f.close(); }
},120_000);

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

it("keeps the current configuration during replacement preparation and withdraws it at the canonical activation commit",async () => {
  const f = await openFixture(), provider = githubFixture(), other = await openChild(f.database);
  const release = barrier();
  try {
    const a = await workload(f,provider.send), status = await pending(a.manage,false);
    const { operationId,workspaceId } = await a.manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] });
    const original = { id: status.id,workspaceId,operationId };
    await a.manage.verifyCandidate(original,apiDeadline);
    await a.manage.activateCandidate(original);
    provider.approveNewKey();
    const b = await workload(f,provider.send,false,newKey,other);
    const proposed = { ...original,operationId: "approved-replacement" };
    await b.manage.submitRotation({ ...proposed,expectedRevision: 1,expiresAt: null });
    await expect(b.manage.activateCandidate(proposed)).rejects.toThrow();
    await b.manage.verifyCandidate(proposed,apiDeadline);
    const warm = await admitted(f,status.id), wrong = await admitted(f,status.id);
    const count = provider.requests.length;
    await expect(b.execute(wrong.gateway,wrong.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(count);
    await expect(a.execute(warm.gateway,warm.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    const posts = provider.posts.length;
    const held = await admitted(f,status.id), entered = barrier();
    provider.intercept(async path => {
      if (path === "/installation/repositories") { entered.release(); await release.wait; }
    });
    const action = a.execute(held.gateway,held.input,apiDeadline);
    const withheld = expect(action).rejects.toMatchObject({ code: "authority-denied" });
    await Promise.race([entered.wait,action.then(() => { throw Error("expected held provider response"); })]);
    await b.manage.activateCandidate(proposed);
    release.release();
    await withheld;
    expect(provider.posts).toHaveLength(posts);
    const restarted = await workload(f,provider.send);
    const deniedAt = provider.requests.length;
    for (const worker of [a,restarted]) {
      const stale = await admitted(f,status.id,60,2);
      await expect(worker.execute(stale.gateway,stale.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
      await expect(worker.manage.submitRotation({ ...original,operationId: "restore-old",expectedRevision: 2,expiresAt: null }))
        .rejects.toMatchObject({ code: "conflict" });
    }
    expect(provider.requests).toHaveLength(deniedAt);
    const current = await admitted(f,status.id,60,2);
    await expect(b.execute(current.gateway,current.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
  } finally { release.release(); await other.close(); await f.close(); }
},60_000);

it("recovers permanently lost installation scope through emergency withdrawal and terminal replacement",async () => {
  const f = await openFixture(), provider = githubFixture(), other = await openChild(f.database);
  const release = barrier();
  try {
    const a = await workload(f,provider.send), status = await pending(a.manage,false);
    const originalCoverage = { id: status.id,accessRevision: status.accessRevision };
    const historic = await f.db.collection("github_verified_coverage").findOne(originalCoverage);
    const { operationId,workspaceId } = await a.manage.enrollWorkspace({ ...version(status),workspaceId: f.actor.workspaceId,repositoryIds: [60] });
    const original = { id: status.id,workspaceId,operationId };
    await a.manage.verifyCandidate(original,apiDeadline);
    await a.manage.activateCandidate(original);
    const originalReceipt = await f.db.collection("connector_credential_operations").findOne({ operationId });
    await addManagedWorkspace(f,"second-workspace");
    await a.manage.enrollWorkspace({ ...version(status),workspaceId: "second-workspace",repositoryIds: [61] });
    await a.manage.restrictWorkspace({ id: status.id,workspaceId: "second-workspace",expectedRevision: 1,repositoryIds: [] });
    provider.loseRepository(61);
    provider.approveNewKey();
    const b = await workload(f,provider.send,false,newKey,other);
    const rotation = { ...original,operationId: "cannot-preserve-upstream-scope" };
    await b.manage.submitRotation({ ...rotation,expectedRevision: 1,expiresAt: null });
    await expect(b.manage.verifyCandidate(rotation,apiDeadline)).rejects.toMatchObject({ code: "insufficient-permissions" });
    expect(provider.posts.at(-1)).toEqual([60,61]);
    await expect(b.manage.activateCandidate(rotation)).rejects.toThrow();
    const withdraw = { ...original,operationId: "emergency-withdrawal" };
    const held = await admitted(f,status.id), entered = barrier();
    provider.intercept(async path => {
      if (path.endsWith("/access_tokens")) { entered.release(); await release.wait; }
    });
    const action = a.execute(held.gateway,held.input,apiDeadline);
    const withheld = expect(action).rejects.toMatchObject({ code: "authority-denied" });
    await Promise.race([entered.wait,action.then(() => { throw Error("expected held token issuance"); })]);
    await b.manage.revokeCredential(withdraw,1);
    await a.manage.revokeCredential(withdraw,1);
    const fence = provider.requests.length;
    release.release();
    await withheld;
    await expect(b.manage.verifyCandidate(rotation,apiDeadline)).rejects.toThrow();
    await expect(b.manage.activateCandidate(rotation)).rejects.toThrow();
    const stale = await admitted(f,status.id);
    await expect(a.execute(stale.gateway,stale.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(fence);
    const terminal = { ...version(status),credentialRevision: 2 };
    await expect(b.manage.releaseManagedInstallation(terminal)).rejects.toMatchObject({ code: "conflict" });
    await b.manage.cleanupCredential(original,2);
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-member" } });
    await expect(b.manage.releaseManagedInstallation(terminal)).rejects.toThrow();
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-owner" } });
    const [released,replayed] = await Promise.all([b.manage.releaseManagedInstallation(terminal),a.manage.releaseManagedInstallation(terminal)]);
    expect(released).toEqual(replayed);
    expect(released.progress).toBe("disabled");
    expect(await f.db.collection("connector_activations").countDocuments({ id: status.id,status: "retired" })).toBe(2);
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: status.id,status: "revoked" })).toBe(2);
    await expect(a.manage.create({ authentication: app.authentication,operationId: "obsolete-configuration" })).rejects.toMatchObject({ code: "conflict" });
    const originalStatus = await b.manage.inspectManagement(status.id);
    expect(originalStatus.replacementAvailable).toBe(true);
    const proof = { sessionToken: f.sessionToken,csrfToken: f.csrfToken };
    const { service } = await githubManagementContext([{ workload: b,app: { slug: "fixture",fixtureInstallationId: app.installationId } }],clock)(proof,true);
    const command = { operation: "prepare-replacement",setupRevision: released.setupRevision,accessRevision: released.accessRevision,
      operationId: "new-reduced-installation",expiresAt: null } as const;
    const prepared = await service.operate({},status.id,command);
    expect(prepared).toMatchObject({ kind: "status",setup: { replacesId: status.id,progress: "awaiting_material" } });
    if (prepared.kind !== "status") throw new Error("Expected replacement status");
    const restarted = await workload(f,provider.send,false,newKey,other);
    const { service: again } = await githubManagementContext([{ workload: restarted,app: { slug: "fixture",fixtureInstallationId: app.installationId } }],clock)(proof,true);
    await expect(again.operate({},status.id,command)).resolves.toEqual(prepared);
    await expect(again.operate({},status.id,{ ...command,operationId: "duplicate-replacement" })).rejects.toThrow();
    const replacementId = prepared.setup.id;
    expect(replacementId).not.toBe(status.id);
    const ready = await b.manage.submit(version(prepared.setup));
    const callback = await b.manage.beginCallback(version(ready));
    const correlated = await b.manage.acceptCallback({ id: replacementId,state: callback.state,installationId: app.installationId });
    const beforeSelection = provider.requests.length;
    await expect(b.manage.select({ ...version(correlated),repositoryIds: [60,61] })).rejects.toMatchObject({ code: "conflict" });
    expect(provider.requests).toHaveLength(beforeSelection);
    const selected = await b.manage.select({ ...version(correlated),repositoryIds: [60] });
    const replacement = await b.manage.verify(version(selected));
    await expect(b.manage.enrollWorkspace({ ...version(replacement),workspaceId: "second-workspace",repositoryIds: [60] }))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(b.manage.enrollWorkspace({ ...version(replacement),workspaceId,repositoryIds: [60,61] })).rejects.toMatchObject({ code: "conflict" });
    const enrolled = await b.manage.enrollWorkspace({ ...version(replacement),workspaceId,repositoryIds: [60] });
    const candidate = { id: replacement.id,workspaceId,operationId: enrolled.operationId };
    await b.manage.verifyCandidate(candidate,apiDeadline);
    await b.manage.activateCandidate(candidate);
    const current = await admitted(f,replacement.id), rejected = await admitted(f,replacement.id,61);
    await expect(b.execute(current.gateway,current.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    await expect(b.execute(rejected.gateway,rejected.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: replacement.id,workspaceId: "second-workspace" })).toBe(0);
    expect(await f.db.collection("github_verified_coverage").findOne(originalCoverage)).toEqual(historic);
    expect(await f.db.collection("connector_credential_operations").findOne({ operationId })).toEqual(originalReceipt);
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
  } finally { release.release(); await other.close(); await f.close(); }
},60_000);

it("replaces the revoked Independent PAT through protected management while retaining its exact owner and repository scope",async () => {
  const f = await openFixture(), provider = githubFixture(true);
  try {
    const worker = await workload(f,provider.send,true), original = await activeConnector(f,worker.manage,true);
    const { workspaceId } = f.actor;
    const proof = { sessionToken: f.sessionToken,csrfToken: f.csrfToken };
    const { service } = await githubManagementContext([{ workload: worker,workspaceId }],clock)(proof,true);
    const before = await service.inspect({ workspaceId },original.id);
    const command = { operation: "prepare-replacement",setupRevision: before.setupRevision,accessRevision: before.accessRevision,
      operationId: "new-personal-pat",expiresAt: now+7200_000 } as const;
    await expect(service.operate({ workspaceId },original.id,command)).rejects.toThrow();
    await worker.manage.revokeCredential({ ...original,operationId: "withdraw-personal" },1);
    await worker.manage.cleanupCredential(original,2);
    expect((await service.inspect({ workspaceId },original.id)).replacementAvailable).toBe(true);
    const prepared = await service.operate({ workspaceId },original.id,command);
    if (prepared.kind !== "status") throw new Error("Expected replacement status");
    const candidate = prepared.setup;
    expect(candidate).toMatchObject({ replacesId: original.id,expiresAt: command.expiresAt,
      ownership: { organisationId: f.actor.organisationId,workspaceId } });
    provider.rotatePat();
    const stored = await service.submitPat(workspaceId,candidate.id,{
      setupRevision: candidate.setupRevision, accessRevision: candidate.accessRevision, token: patMaterial("b").token
    });
    const requestCount = provider.requests.length;
    await expect(worker.manage.select({ ...version(stored),repositoryIds: [60,61] })).rejects.toMatchObject({ code: "conflict" });
    expect(provider.requests).toHaveLength(requestCount);
    const selected = await worker.manage.select({ ...version(stored),repositoryIds: [60] });
    const verified = await worker.manage.verify(version(selected));
    const enrollment = await worker.manage.enrollWorkspace({ ...version(verified),workspaceId,repositoryIds: [60] });
    const next = { id: verified.id,workspaceId,operationId: enrollment.operationId };
    await worker.manage.verifyCandidate(next,apiDeadline);
    await worker.manage.activateCandidate(next);
    const oldRun = await admitted(f,original.id,60,1,true), newRun = await admitted(f,next.id,60,1,true);
    const beforeDenial = provider.requests.length;
    await expect(worker.execute(oldRun.gateway,oldRun.input,apiDeadline)).rejects.toMatchObject({ code: "authority-denied" });
    expect(provider.requests).toHaveLength(beforeDenial);
    await expect(worker.execute(newRun.gateway,newRun.input,apiDeadline)).resolves.toEqual({ repositoryId: 60,verified: true });
    expect((await service.inspect({ workspaceId },original.id)).replacementAvailable).toBe(false);
  } finally { await f.close(); }
},60_000);
