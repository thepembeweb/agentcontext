import { createHash,randomUUID } from "node:crypto";
import { expect,it,vi } from "vitest";
import { IamState,MongoExecutionStore,MongoExecutionTools,MongoGraphState,PersistenceError } from "@agentcontext/adapters-mongodb";
import { canonicalJson,jiraCreate,sha256 } from "@agentcontext/domain";
import { toolOperationKey } from "@agentcontext/domain/execution";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { AwsCredentialActionWorker,type AwsCredentialActionInput } from "../src/aws-credentials";
import { onboardingProvider } from "../src/aws-verification";
import { awsSetupInput,awsSetupService } from "./aws-setup-fixture";
import { deferred } from "./deferred";
import { clock,openChild,openFixture } from "./fixture";
import { principal,verificationFixture,workloadId } from "./verification-fixture";

const ids = { next: () => randomUUID() };
async function installation() {
  const f = await openFixture(), peer = await openChild(f.database);
  let externalId = "", verifications = 0;
  try {
    const key = createHash("sha256").update("offline-setup-test/"+f.database).digest();
    const verifier = { workloadRoleId: workloadId,verify: async (...args: Parameters<ReturnType<typeof onboardingProvider>["verify"]>) => {
      verifications++;
      externalId = args[1];
      const provider = onboardingProvider(verificationFixture(args[0],externalId,clock).transport,clock,principal,workloadId);
      return provider.verify(...args);
    } };
    const primary = await awsSetupService(f.runtime,undefined,undefined,key,verifier);
    const other = await awsSetupService(peer,undefined,undefined,key,verifier);
    const initial = await primary.setup.create(f.actor,awsSetupInput);
    await primary.setup.template(f.actor,initial.id,initial.setupRevision);
    const ack = await primary.setup.change(f.actor,initial.id,{ operation: "acknowledge",expectedRevision: initial.setupRevision });
    const verified = await primary.setup.change(f.actor,initial.id,{ operation: "verify",expectedRevision: ack.setupRevision,operationId: "verified" });
    const resource = { providerResourceId: `arn:aws:lambda:af-south-1:${verified.accountId}:function:checkout`,region: "af-south-1" } as const;
    const capability = "lambda:configuration" as const;
    const selection = { workspaceId: f.actor.workspaceId,expectedRevision: verified.setupRevision,
      resources: [{ ...resource,capabilities: [capability] }] };
    const request = { ...resource,capability };
    const fixture = verificationFixture(verified,externalId,clock);
    Object.assign(fixture.source,{ accessKeyId: "ASIA"+"A".repeat(16),secretAccessKey: "S".repeat(40),sessionToken: "workload-opaque" });
    Object.assign(fixture.customer,{ accessKeyId: "ASIA"+"B".repeat(16),secretAccessKey: "T".repeat(40),sessionToken: "customer-opaque" });
    const binding = (await f.db.collection("connector_credentials").findOne({ "binding.connectorId": initial.id }))?.binding;
    if (!binding) throw Error("missing credential");
    const use = { ...request,credentialVersion: 1,purpose: "interactive" as const };
    const config = { deployment: "test",namespace: "test",workloadPrincipal: principal,workloadRoleId: workloadId,receiptKey: key };
    return { ...f,primary,other,initial,verified,selection,binding,use,request,fixture,config,
      calls: () => verifications,close: async () => { await peer.close(); await f.close(); } };
  } catch (error) { await peer.close(); await f.close(); throw error; }
}

async function admit(f: Awaited<ReturnType<typeof installation>>) {
  const { actor,request } = f, tool = { id: "aws-lambda-configuration-fixture",version: 1 };
  const tenant = { organisationId: actor.organisationId,workspaceId: actor.workspaceId };
  const base = executionFixture(), connectorId = f.initial.id, timestamp = clock.now().toISOString();
  const resource = { id: request.providerResourceId,region: request.region }, args = { resourceId: resource.id,region: resource.region };
  const snapshot = { ...base.compositionSnapshot,...tenant,tools: [{ tool,connectorId }],
    connectorBindings: [{ connectorId,mode: "managed" as const,resourceIds: [resource.id],
      regions: [resource.region],requiredCapabilities: [request.capability] }] };
  const execution = { ...base,...tenant,id: "execution-"+randomUUID(),principalId: actor.principalId,compositionSnapshot: snapshot };
  const validUntil = clock.now().getTime()+120_000;
  const store = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({ role: "owner",revision: 1,validUntil }) },clock,ids);
  await f.db.collection("exec_definitions").updateOne({ ...tenant,kind: "tool","value.id": tool.id,"value.version": tool.version },
    { $setOnInsert: { ...tenant,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: actor.principalId,
      createdAt: timestamp,name: "Lambda configuration fixture",description: "",status: "active",inputSchema: jiraCreate.inputSchema,
      outputSchema: jiraCreate.outputSchema,capabilities: ["external-read"],sideEffect: "read-only",timeoutMs: 1000,maxAttempts: 1 } } },{ upsert: true });
  expect(await store.create(execution)).toBe("created");
  const lease = await store.acquireLease(execution.id,"worker",30_000);
  if (lease.status !== "acquired") throw Error("lease missing");
  await store.transition(lease.lease,1,"running",null);
  const graph = snapshot.graph, call = { id: "proposal",modelCallId: "turn-1",tool,arguments: args };
  await new MongoGraphState(store,lease.lease).persistCheckpoint({ id: "parent",parentId: null,namespace: "",graph,formatVersion: 1,pendingWrites: [],
    state: { format: 1,checkpoint: { v: 4,id: "parent",ts: timestamp,channel_versions: {},versions_seen: {},channel_values: {
      data: { format: 1,graph: { ...graph },executionId: execution.id,steps: 2,turn: 1,messages: [],outcome: { kind: "tool-calls",calls: [call] },edge: null,finished: false }
    } },metadata: { source: "loop",step: 2,parents: {} },newVersions: {} } });
  const occurrence = { namespace: "",nodeId: "tools",occurrence: "turn-1",ordinal: 0 };
  const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1",tenant.organisationId,tenant.workspaceId,
    execution.id,1,graph.id,graph.version,"","tools","turn-1",0]));
  const argumentsHash = await sha256(canonicalJson(args));
  const gateway = new MongoExecutionTools(store,lease.lease,async () => ({ validUntil,approvalRequired: false }));
  await gateway.ensureIntent({ tool,connectorId,resource,invocationId,idempotencyKey: await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash),
    argumentsHash,occurrence,effect: "read-only",argumentHashAlgorithm: "sha256-json-v1",checkpointId: "parent",maxAttempts: 1 });
  const claim = await gateway.claim(invocationId,1);
  if (claim.status !== "admitted") throw Error("attempt missing");
  const input: AwsCredentialActionInput = { ...actor,receipt: claim.receipt,credentialRevision: 1,connectorId,
    operation: "aws-lambda-configuration-fixture",version: 1,target: request,deadline: new Date(validUntil).toISOString() };
  return { gateway,input };
}

it("reconciles Cape Town onboarding, atomically enrolls explicit coverage, and recovers a lost canonical activation acknowledgement",async () => {
  const f = await installation();
  const { initial:{ id },selection,primary,other,actor } = f;
  try {
    const evidence = await primary.setup.resolveEligibility(actor,id);
    expect(evidence?.targets).toContainEqual(f.request);
    await expect(primary.lifecycle.active(actor,f.binding,f.use)).rejects.toThrow();
    await expect(primary.setup.enrollWorkspace(actor,id,{ ...selection,workspaceId: "missing" })).rejects.toThrow("not_found");
    await expect(primary.setup.enrollWorkspace(actor,id,{ ...selection,resources: [
      { ...selection.resources[0]!,providerResourceId: f.request.providerResourceId+"-absent" }
    ] })).rejects.toThrow("not_found");
    const history = await f.db.collection("iam_receipts").findOne({ resourceId: id,operation: "managed-aws-verification" });
    const outcomes = await Promise.all([primary.setup.enrollWorkspace(actor,id,selection),other.setup.enrollWorkspace(actor,id,selection)]);
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: id })).toBe(1);
    expect(await f.db.collection("connector_credentials").findOne({ "binding.connectorId": id })).toMatchObject({ activeVersion: null,revision: 0 });
    expect(await other.setup.resolveEligibility(actor,id)).toBeNull();
    expect((await other.setup.inspect(actor,id)).runtimeStatus).toBe("enrolled");
    const activate = primary.lifecycle.activate.bind(primary.lifecycle);
    vi.spyOn(primary.lifecycle,"activate").mockImplementationOnce(async (...args) => {
      await activate(...args);
      throw new PersistenceError("unknown_outcome");
    });
    await expect(primary.setup.activateEnrollment(actor,id)).rejects.toThrow("unknown_outcome");
    await expect(other.setup.activateEnrollment(actor,id)).resolves.toMatchObject({ status: "active" });
    expect(f.calls()).toBe(2);
    const selected = await primary.lifecycle.active(actor,f.binding,f.use);
    expect(selected.reference.versionId).toBe(evidence?.credentialVersion);
    expect(selected.aws).toMatchObject({ accountId: f.verified.accountId,customerRoleId: "AROACUSTOMER123456789" });
    const secondWorkspace = { ...actor,workspaceId: "second-workspace" };
    await f.runtime.transaction("test-second-workspace",async tx => {
      const state = new IamState(tx,actor.organisationId);
      const workspace = await state.one("iam_workspaces",{ id: actor.workspaceId });
      const mode = await state.one("workspace_modes",{ workspaceId: actor.workspaceId });
      const membership = await state.one("iam_memberships",{ workspaceId: actor.workspaceId,userId: actor.principalId });
      if (!workspace || !mode || !membership) throw Error("missing workspace fixture");
      await state.insert("iam_workspaces",{ ...workspace,id: secondWorkspace.workspaceId,name: "Second workspace",nameKey: "second workspace" });
      await state.insert("workspace_modes",{ ...mode,workspaceId: secondWorkspace.workspaceId,revision: 1,dependencyRevision: 1 });
      await state.insert("iam_memberships",{ ...membership,id: "second-membership",workspaceId: secondWorkspace.workspaceId });
    });
    await expect(other.lifecycle.active(secondWorkspace,f.binding,f.use)).rejects.toThrow();
    await primary.setup.enrollWorkspace(actor,id,{ ...selection,workspaceId: secondWorkspace.workspaceId });
    await expect(other.lifecycle.active(secondWorkspace,f.binding,f.use)).resolves.toMatchObject({ revision: 1 });
    expect((await other.setup.inspect(actor,id)).runtimeStatus).toBe("active");
    expect(await f.db.collection("iam_receipts").findOne({ resourceId: id,operation: "managed-aws-verification" })).toEqual(history);
    await primary.setup.restrictWorkspace(actor,id,{ workspaceId: actor.workspaceId,expectedShareRevision: 1,resources: [] });
    await expect(other.lifecycle.active(actor,f.binding,f.use)).rejects.toThrow();
    await expect(other.lifecycle.active(secondWorkspace,f.binding,f.use)).resolves.toMatchObject({ revision: 1 });
    const canonical = await f.db.collection("connector_credential_operations").findOne({ "command.connectorId": id });
    expect(canonical?.targets).toEqual(evidence?.targets);
  } finally { await f.close(); }
},45_000);

it("uses a single canonical issue per attempt, caches only scoped sessions, and withholds late output after cross-worker withdrawal",async () => {
  const f = await installation();
  const { initial:{ id },actor,primary,other } = f;
  try {
    await primary.setup.enrollWorkspace(actor,id,f.selection);
    await primary.setup.activateEnrollment(actor,id);
    const read = vi.fn(async (): Promise<string> => f.request.providerResourceId);
    const worker = new AwsCredentialActionWorker(clock,ids,f.config,primary.lifecycle,primary.storage,f.fixture.transport,read);
    const first = await admit(f);
    await expect(worker.execute({ ...first.input,target: { ...first.input.target,providerResourceId: f.request.providerResourceId+"-bad" } },first.gateway))
      .rejects.toThrow("access-denied");
    expect(f.fixture.inputs).toHaveLength(0);
    const result = await worker.execute(first.input,first.gateway);
    expect(result).toEqual({ providerResourceId: f.request.providerResourceId,region: f.request.region,status: "verified" });
    await expect(worker.execute(first.input,first.gateway)).rejects.toThrow("access-denied");
    const second = await admit(f);
    await expect(worker.execute(second.input,second.gateway)).resolves.toEqual(result);
    expect(f.fixture.inputs).toHaveLength(1);
    expect(f.fixture.inputs[0]).toMatchObject({ role: f.initial.expectedRoleArn,session: /^acr-[a-f0-9]{32}$/u });
    const next = await admit(f), dispatched = deferred<void>(), pending = deferred<string>();
    read.mockImplementationOnce(() => { dispatched.resolve(); return pending.promise; });
    const outcome = worker.execute(next.input,next.gateway);
    const denied = expect(outcome).rejects.toThrow("access-denied");
    await dispatched.promise;
    await other.setup.withdrawInstallation(actor,id,f.verified.setupRevision,1,"withdraw-installation");
    pending.resolve(f.request.providerResourceId);
    await denied;
    const stale = await admit(f);
    await expect(worker.execute(stale.input,stale.gateway)).rejects.toThrow("access-denied");
    expect(read).toHaveBeenCalledTimes(3);
    expect(f.fixture.inputs).toHaveLength(1);
    const ledgers = await f.db.collection("exec_attempts").find({}).toArray();
    expect(JSON.stringify(ledgers)).not.toContain("customer-opaque");
    expect(JSON.stringify(result)).not.toContain("customer-opaque");
  } finally { await f.close(); }
},45_000);

it("rejects substituted External IDs, workload identity mismatch, recreated roles and ambiguous issuance without a retry",async () => {
  const f = await installation();
  const { initial:{ id },actor,primary,fixture } = f;
  try {
    await primary.setup.enrollWorkspace(actor,id,f.selection);
    await primary.setup.activateEnrollment(actor,id);
    const dispatch = vi.fn(async () => f.request.providerResourceId);
    const substituted = { reader: async () => {
      const reader = await primary.storage.reader();
      return { ...reader, readExact: async () => ({ authentication: "managed-role" as const,externalId: "f".repeat(64) }) };
    } };
    const worker = (ports = primary.storage) => new AwsCredentialActionWorker(clock,ids,f.config,primary.lifecycle,
      ports,fixture.transport,dispatch);
    const badExternalId = new AwsCredentialActionWorker(clock,ids,f.config,primary.lifecycle,substituted,fixture.transport,dispatch);
    const call = async (action = worker()) => {
      const { input,gateway } = await admit(f);
      return action.execute(input,gateway);
    };
    await expect(call(badExternalId)).rejects.toThrow("access-denied");
    vi.spyOn(fixture.transport,"caller").mockResolvedValueOnce({ account: "123456789012",
      arn: "arn:aws:sts::123456789012:assumed-role/controlled-fixture/worker",userId: "AROANOTTHEWORKER1234:worker" });
    await expect(call()).rejects.toThrow("access-denied");
    expect(fixture.inputs).toHaveLength(0);
    const original = fixture.transport.assume.bind(fixture.transport);
    const assume = vi.spyOn(fixture.transport,"assume").mockImplementationOnce(async (...args) =>
      ({ ...await original(...args),userId: "AROARECREATED1234567:"+args[1].session }));
    await expect(call()).rejects.toThrow("access-denied");
    assume.mockRejectedValueOnce(Error("private provider error"));
    await expect(call()).rejects.toThrow("unknown-outcome");
    expect(assume).toHaveBeenCalledTimes(2);
    const late = deferred<Awaited<ReturnType<typeof primary.storage.reader>>>(), opened = deferred<void>();
    const close = vi.fn(), cancellation = new AbortController(), { input,gateway } = await admit(f);
    const delayed = new AwsCredentialActionWorker(clock,ids,f.config,primary.lifecycle,{ reader: () => {
      opened.resolve();
      return late.promise;
    } },fixture.transport,dispatch);
    const cancelled = expect(delayed.execute(input,gateway,cancellation.signal)).rejects.toThrow("access-denied");
    await opened.promise;
    cancellation.abort();
    await cancelled;
    const readExact = vi.fn();
    late.resolve({ readExact,close });
    await new Promise(resolve => setImmediate(resolve));
    expect(close).toHaveBeenCalledOnce();
    expect(readExact).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  } finally { await f.close(); }
},45_000);

it("prepares new trust before withdrawal, requires fresh exact-version activation, and preserves restricted workspace coverage",async () => {
  const f = await installation();
  const { initial:{ id },actor,primary,other } = f;
  try {
    const longer = { ...f.selection,resources: [{ ...f.selection.resources[0]!,capabilities: ["lambda:configuration","lambda:inventory"] as const }] };
    await primary.setup.enrollWorkspace(actor,id,{ ...longer,resources: [{ ...longer.resources[0]!,capabilities: [...longer.resources[0]!.capabilities] }] });
    await primary.setup.activateEnrollment(actor,id);
    await primary.setup.restrictWorkspace(actor,id,{ workspaceId: actor.workspaceId,expectedShareRevision: 1,resources: f.selection.resources });
    const old = await primary.lifecycle.active(actor,f.binding,f.use);
    const replacement = await other.setup.create(actor,{ ...awsSetupInput,operationId: "replacement-storage" },id);
    await other.setup.template(actor,replacement.id,replacement.setupRevision);
    const ack = await other.setup.change(actor,replacement.id,{ operation: "acknowledge",expectedRevision: replacement.setupRevision });
    const verified = await other.setup.change(actor,replacement.id,{ operation: "verify",expectedRevision: ack.setupRevision,operationId: "replacement-proof" });
    const selected = { ...f.selection,expectedRevision: verified.setupRevision,desiredResources: f.selection.resources };
    await expect(other.setup.enrollWorkspace(actor,replacement.id,selected)).rejects.toThrow();
    await expect(primary.lifecycle.active(actor,f.binding,f.use)).resolves.toMatchObject({ revision: 1 });
    await primary.setup.withdrawInstallation(actor,id,f.verified.setupRevision,1,"replacement-cutover");
    await expect(primary.lifecycle.active(actor,f.binding,f.use)).rejects.toThrow();
    await expect(other.setup.enrollWorkspace(actor,replacement.id,{ ...selected,resources: [{ ...f.selection.resources[0]!,
      capabilities: ["lambda:configuration","lambda:inventory"] }] })).rejects.toThrow();
    await other.setup.enrollWorkspace(actor,replacement.id,selected);
    await other.setup.activateEnrollment(actor,replacement.id);
    const next = await f.db.collection("connector_credential_versions").findOne({ credentialId: (await f.db.collection("connector_credentials")
      .findOne({ "binding.connectorId": replacement.id }))?.credentialId });
    expect(next?.ref.versionId).toMatch(/^[a-f0-9]{64}$/u);
    expect(next?.ref.versionId).not.toBe(old.reference.versionId);
    const retirement = primary.storage.retirement();
    try { await expect(primary.setup.retireInstallation(actor,id,2,retirement)).resolves.toMatchObject({ status: "retirement-scheduled" }); }
    finally { retirement.close(); }
    expect(await f.db.collection("connector_credentials").findOne({ "binding.connectorId": id }))
      .toMatchObject({ activeVersion: null,cleanup: "scheduled",revision: 2 });
  } finally { await f.close(); }
},45_000);
