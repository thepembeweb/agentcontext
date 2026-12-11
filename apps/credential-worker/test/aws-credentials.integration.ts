import { createHash,generateKeyPairSync,randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it,vi } from "vitest";
import { awsProjectionKeyDigest,awsProjectionSigner,awsProjectionTrust,currentAwsToolDisclosure,fingerprint,IamPlatform,IamState,MongoCredentialLifecycle,MongoExecutionApprovals,MongoExecutionOutbox,MongoTriggers,MongoExecutionPolicies,MongoExecutionStore,MongoExecutionTools,MongoGraphState,PersistenceError } from "@agentcontext/adapters-mongodb";
import { canonicalJson,jiraCreate,lambdaDataset,lambdaResource,occurrenceExecutionId,sha256,type AgentTaskConfiguration,type ApprovalBinding,type ConnectorTarget,type ModelJsonObject,type ToolPermissionPolicy } from "@agentcontext/domain";
import { InvestigationReportDto, type InvestigationReport } from "@agentcontext/contracts/investigation";
import { CheckpointJsonDto } from "@agentcontext/contracts/execution";
import { openSdkInvestigation } from "./aws-tools-graph";
import { openAwsHistoryReplica } from "./aws-history-fixture";
import { awsToolCheck, workerAws } from "../../api/src/durable-aws";
import { executionAuthority, openDurableExecution,type DurableExecutionDependencies } from "../../api/src/durable-execution";
import { taskAuthoring } from "../../api/src/task-background-authoring";
import { openBackgroundArtifacts } from "../../api/src/task-background-artifacts";
import { deliverBackgroundNotification,openBackgroundNotifications } from "../../api/src/task-background-delivery";
import type { ArtifactContentRead,ContentIdentity } from "@agentcontext/ports";
import { durableTaskAdmission } from "../../api/src/task-background-admission";
import { checkBackgroundExecution,grantTaskBackground,protectedBackgroundCredentials,reviewTaskBackground } from "../../api/src/task-background-authority";
import { event as taskEvent,initial as initialTask } from "../../../packages/adapters-mongodb/test/task-fixture";
import { controlledLambdaProfile, openControlledLambdaGraph } from "../../api/src/aws-controlled-graph";
import { acceptancePlan, planDigest } from "../src/aws-acceptance-plan";
import { protectedAwsClient, protectedAwsServer } from "../../api/src/aws-workload-channel";
import { credentialPermission } from "../src/permission";
import { lambdaToolContracts, LambdaConfigOutputDto, LambdaListOutputDto, LambdaLogsOutputDto, LambdaMetricsV2OutputDto } from "@agentcontext/contracts/lambda-tools";
import type { AwsToolTransport } from "../src/aws-tools-sdk";
import { mongoResolution,keyring } from "@agentcontext/adapters-mongodb/secrets";
import { SecretFailure } from "@agentcontext/credential-management";
import { toolOperationKey } from "@agentcontext/domain/execution";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { AwsCredentialActionWorker,type AwsCredentialActionInput, type AwsToolObservation } from "../src/aws-credentials";
import { onboardingProvider } from "../src/aws-verification";
import { awsSetupInput,awsSetupService } from "./aws-setup-fixture";
import { deferred } from "./deferred";
import { clock,openChild,openFixture,testProvider } from "./fixture";
import { principal,verificationFixture,workloadId } from "./verification-fixture";

const ids = { next: () => randomUUID() };
function projectionKeys(scopeDigest: string) {
  const { publicKey,privateKey } = generateKeyPairSync("ed25519");
  const trust = awsProjectionTrust({ scopeDigest,deploymentDigest: "d".repeat(64) },
    publicKey.export({ format: "pem",type: "spki" }).toString(),awsProjectionKeyDigest(publicKey));
  return { trust,sign: awsProjectionSigner(trust,privateKey.export({ format: "pem",type: "pkcs8" }).toString()) };
}
async function installation(logFunctions: string[] = [],replica?: Awaited<ReturnType<typeof openAwsHistoryReplica>>) {
  const f = await openFixture(clock,true,replica?.fixture), peer = replica ? f.runtime : await openChild(f.database);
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
    const initial = await primary.setup.create(f.actor,{ ...awsSetupInput,logFunctions });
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
    return { ...f,primary,other,peer,initial,verified,selection,binding,use,request,fixture,config,
      calls: () => verifications,close: async () => { if (peer !== f.runtime) await peer.close(); await f.close(); } };
  } catch (error) { if (peer !== f.runtime) await peer.close(); await f.close(); throw error; }
}

async function admit(f: Awaited<ReturnType<typeof installation>>,sdk?: {
  operation: keyof typeof lambdaToolContracts; worker: AwsCredentialActionWorker; args?: ModelJsonObject;
  aws?: { catalog: Parameters<typeof workerAws>[3]; control: Parameters<typeof workerAws>[4] };
  includeConfiguration?: boolean;
  retry?: boolean;
  approval?: { clock: typeof clock; expiresAt: number };
}) {
  const { actor,request } = f, contract = sdk && lambdaToolContracts[sdk.operation];
  const tool = contract ? { id: contract.id,version: contract.version } : { id: "aws-lambda-configuration-fixture",version: 1 };
  const tenant = { organisationId: actor.organisationId,workspaceId: actor.workspaceId };
  const base = executionFixture(), connectorId = f.initial.id, timestamp = clock.now().toISOString();
  const target = { id: request.providerResourceId,region: request.region };
  const resource = { ...target,...(sdk?.operation === "inventory" && { members: [target] }) };
  const args = sdk?.args ?? { resourceId: resource.id,region: resource.region };
  const companion = sdk?.operation === "logs" && sdk.includeConfiguration !== false ? lambdaToolContracts.configuration : undefined;
  const snapshot = { ...base.compositionSnapshot,...tenant,
    ...(sdk?.aws && { graph: { id: "graph-investigator",version: 2 } }),
    tools: [{ tool,connectorId },...(companion ? [{ tool: { id: companion.id,version: companion.version },connectorId }] : [])],
    connectorBindings: [{ connectorId,mode: "managed" as const,resourceIds: [resource.id],
      regions: [resource.region],requiredCapabilities: [contract?.capability ?? request.capability,...(companion ? [companion.capability] : [])] }] };
  const execution = { ...base,...tenant,id: "execution-"+randomUUID(),principalId: actor.principalId,compositionSnapshot: snapshot };
  const validUntil = clock.now().getTime()+120_000;
  const maxAttempts = sdk?.aws || sdk?.retry ? 2 : 1;
  const authority = { check: async () => ({ role: "owner" as const,revision: 1,validUntil }) };
  const trustedClock = sdk?.approval?.clock ?? clock;
  const store = new MongoExecutionStore(f.runtime,actor,1,authority,trustedClock,ids);
  await f.db.collection("exec_definitions").updateOne({ ...tenant,kind: "tool","value.id": tool.id,"value.version": tool.version },
    { $setOnInsert: { ...tenant,schemaVersion: 1,kind: "tool",value: { ...tool,createdBy: actor.principalId,
      createdAt: timestamp,name: "Lambda configuration fixture",description: "",status: "active",inputSchema: jiraCreate.inputSchema,
      outputSchema: jiraCreate.outputSchema,capabilities: ["external-read"],sideEffect: "read-only",timeoutMs: 1000,maxAttempts } } },{ upsert: true });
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
  const check = async () => ({ validUntil,approvalRequired: sdk?.approval !== undefined });
  const openGateway = (currentStore: MongoExecutionStore) => sdk?.aws
    ? workerAws(currentStore,execution,lease.lease,sdk.aws.catalog,sdk.aws.control).effects
    : sdk?.worker.toolEffects(currentStore,lease.lease,check) ?? new MongoExecutionTools(currentStore,lease.lease,check);
  const gateway = openGateway(store);
  await gateway.ensureIntent({ tool,connectorId,resource,invocationId,idempotencyKey: await toolOperationKey(invocationId,tool,connectorId,resource,argumentsHash),
    argumentsHash,occurrence,effect: "read-only",argumentHashAlgorithm: "sha256-json-v1",checkpointId: "parent",maxAttempts });
  let approvalId: string | undefined;
  const approvalSettings = sdk?.approval;
  let approvals: MongoExecutionApprovals | undefined;
  if (approvalSettings) {
    const binding: ApprovalBinding = { ...tenant,principalId: actor.principalId,executionId: execution.id,generation: 1,
      agentProfileId: execution.agentProfileId,profileVersionId: snapshot.agentProfileVersionId,graph,invocationId,
      tool,preview: { operation: "lambda-config@2",parameters: lambdaToolContracts.configuration.input.parse(args) },
      argumentHash: argumentsHash,hashAlgorithm: "sha256-json-v1",connectorId,capability: "lambda:configuration",
      resource,knowledgeScopes: [],citation: null,obligations: [{ id: "configuration-review",version: 1 }] };
    const assess = async () => ({ binding,epoch: 0,minimumRole: "owner" as const,actorRole: "owner" as const,
      expiresAt: approvalSettings.expiresAt,validUntil });
    approvals = new MongoExecutionApprovals(store,assess);
    const requested = await approvals.request(lease.lease,binding);
    approvalId = requested.id;
    const reviewer = new MongoExecutionStore(f.peer,f.second,1,authority,trustedClock,ids);
    const approved = await new MongoExecutionApprovals(reviewer,assess).resolve(execution.id,approvalId,
      { expectedRevision: 1,decision: "approved",reason: "reviewed" });
    expect(approved.status).toBe("approved");
  }
  const claim = await gateway.claim(invocationId,1);
  if (claim.status !== "admitted") throw Error("attempt missing");
  if (approvalId) await approvals!.consume(lease.lease,approvalId,claim.receipt);
  const input: AwsCredentialActionInput = { ...actor,receipt: claim.receipt,credentialRevision: 1,connectorId,
    operation: "aws-lambda-configuration-fixture",version: 1,target: request,deadline: new Date(validUntil).toISOString() };
  return { gateway,input,tool,resource,args,argumentHash: argumentsHash,observedAt: execution.createdAt,store,claim,approvalId,
    reopen: () => openGateway(new MongoExecutionStore(f.peer,actor,1,authority,trustedClock,ids)),
    unwired: (who = actor) => new MongoExecutionTools(new MongoExecutionStore(f.peer,who,1,authority,trustedClock,ids),lease.lease,check) };
}

it("uses the configured provider only for the exact consented task, then fences credential revocation",async () => {
  const f = await installation();
  try {
    const capabilities = [lambdaToolContracts.inventory.capability,lambdaToolContracts.configuration.capability];
    await f.primary.setup.enrollWorkspace(f.actor,f.initial.id,{ ...f.selection,resources: [{ ...f.selection.resources[0]!,capabilities }] });
    await f.primary.setup.activateEnrollment(f.actor,f.initial.id);
    const selected = await f.primary.lifecycle.active(f.actor,f.binding,f.use);
    const { providerResourceId: arn,region } = f.request;
    const providerRead = vi.fn(async () => ({ $metadata: {},FunctionArn: arn,FunctionName: "checkout",MemorySize: 512,
      Timeout: 8,Version: "$LATEST",Runtime: "java21" as const }));
    let now = clock.now().getTime();
    const taskClock = { now: () => new Date(now) };
    const worker = sdkFixture(f,{ configuration: providerRead,
      list: async () => ({ $metadata: {},Functions: [{ FunctionArn: arn,FunctionName: "checkout" }] }) },undefined,taskClock);
    const graph = await openSdkInvestigation(f,worker,selected,arn,region,ids,taskClock,capabilities);
    const { trust,sign } = projectionKeys(fingerprint("background-credential-fixture"));
    const enrollment = await f.primary.setup.acceptanceEnrollmentDigest(f.actor,f.initial.id);
    const metadata = new MongoCredentialLifecycle(f.runtime,taskClock,ids,credentialPermission(taskClock),undefined,
      testProvider,undefined,enrollment.enrollmentDigest);
    const aws: typeof graph.aws = {
      gateway: graph.aws.gateway,
      effects(store,fence,check) {
        return new MongoExecutionTools(store,fence,check,metadata,undefined,undefined,async (input,signal) => {
          const protectedStore = new MongoExecutionStore(f.peer,store.actor,1,executionAuthority(deps),taskClock,ids,signal);
          const effects = worker.toolEffects(protectedStore,fence,check);
          const value = await effects.readProtected!(input,signal);
          const projection = await effects.protectedProjection(input.receipt,value,{ signal,remainingMS: () => signal.aborted ? 0 : input.timeoutMs },sign);
          return { ...projection,value: CheckpointJsonDto.parse(projection.value) };
        },trust);
      },
      checkDisclosure(tx,actor,execution,time,authority) {
        if (!authority) throw new PersistenceError("not_found");
        return currentAwsToolDisclosure(tx,actor,execution,metadata,time,{ authority,trust,
          check: awsToolCheck(false,async _tx => {
            await checkBackgroundExecution(_tx,actor,execution,deps,true);
            return true;
          }),invocationLimit: graph.dependencies.ceilings.maxToolInvocations });
      }
    };
    const deps: DurableExecutionDependencies = { ...graph.dependencies,aws,background: protectedBackgroundCredentials(aws,metadata) };
    const task = initialTask("protected-checkout");
    const recipient = { ...f.actor,requestId: "protected-task-recipient" };
    const { organisationId,workspaceId,principalId } = f.actor;
    const scope = { organisationId,workspaceId,ownerId: principalId,generation: 1 };
    const dueAt = new Date(now + 60_000).toISOString();
    Object.assign(task.definition,scope,{ principalId,nextDue: dueAt });
    const version = task.versions[0]!;
    version.composition = graph.snapshot;
    const trigger: AgentTaskConfiguration["trigger"] = { agentProfileId: graph.snapshot.agentProfileId,agentProfileVersionId: graph.snapshot.agentProfileVersionId,
      selectionRevision: 0,consentIds: capabilities.map(value => "checkout-"+value.replace(":","-")),investigation: { question: "Inspect the checkout Lambda memory and timeout configuration in af-south-1." },
      schedule: { kind: "interval",minutes: 60 } };
    version.input = trigger;
    version.bindings = capabilities.map((capability,index) => ({ providerResourceId: arn,region,capability,
      connectorId: f.binding.connectorId,consentId: version.input.consentIds[index]!,credentialVersion: selected.revision,delegationId: null }));
    const destination = await f.runtime.transaction("background-recipient-create",async tx =>
      (await (await openBackgroundNotifications(tx,scope,deps,f.actor)).createConversation(recipient,workspaceId,() => true)).data);
    const taskVersion = task.task!.versions[0]!;
    Object.assign(taskVersion.configuration,{ trigger,instructions: "Summarize the verified configuration and explain missing observations.",
      requestedBudgets: graph.dependencies.ceilings,notificationPolicy: { kind: "recurring_report",
        destination: { kind: "conversation",conversationId: destination.id },quietHours: { start: "00:00",end: "00:02",timeZone: "UTC" } } });
    await f.runtime.transaction("seed-credential-task",async tx => {
      const repo = await MongoTriggers.open(tx,scope);
      const author = taskAuthoring(tx,scope,f.actor,"background-authoring",repo,deps,() => true);
      const options = await author.options();
      expect(options.choices).toHaveLength(1);
      const { agentProfileId,agentProfileVersionId,selectionRevision,consentIds } = options.choices[0]!;
      const config = { ...taskVersion.configuration,trigger: { ...trigger,agentProfileId,agentProfileVersionId,selectionRevision,consentIds } };
      expect((await author.review(config,1)).scope).toMatchObject({ resource: arn,region });
      await expect(author.create(config,1,"task-draft",true)).rejects.toMatchObject({ code: "conflict" });
      const draft = await author.create(config,1,"task-draft",false);
      expect(draft.task).toMatchObject({ status: "draft",nextRunAt: null });
      expect(await author.create(config,1,"task-draft",false)).toEqual(draft);
      expect(author.recover("task-draft")).toEqual(draft);
      expect(await author.replace(draft.task.id,{ generation: 1,expectedRevision: 1,expectedVersionId: draft.versionId,
        configuration: { ...config,name: "Reviewed replacement" } })).toEqual({ changed: true });
      expect(repo.task(draft.task.id)?.task?.versions.map(v => v.configuration.name)).toEqual([config.name,"Reviewed replacement"]);
      expect(await repo.commit(task,0,{ ...taskEvent("credential-task","protected-checkout"),organisationId,workspaceId,
        actorId: principalId },() => true)).toBe(true);
    });
    await expect(f.primary.lifecycle.active(f.actor,f.binding,{ ...f.use,purpose: "background" })).rejects.toMatchObject({ code: "not_found" });
    const request = { generation: 1,expectedRevision: 1,expectedVersionId: "protected-checkout-v1",
      expiresAt: new Date(now + 600_000).toISOString() };
    const review = await f.runtime.transaction("review-protected-task",tx => reviewTaskBackground(tx,f.actor,"protected-checkout",request,deps));
    const consent = await f.runtime.transaction("grant-protected-task",tx => grantTaskBackground(tx,f.actor,"protected-checkout",
      { ...request,confirmed: true,reviewedDigest: review.reviewedDigest },deps));
    now += 60_000;
    const admission = durableTaskAdmission(f.runtime,deps);
    const wake = await admission.scheduled({ organisationId,workspaceId,triggerId: task.definition.id,version: 1,generation: 1,scheduleRevision: 1,dueAt });
    if (wake.status === "obsolete") throw Error("Task not admitted");
    const executionId = occurrenceExecutionId(wake.occurrenceId);
    const intent = await f.db.collection("exec_outbox").findOne({ executionId });
    const actor = await new MongoExecutionOutbox(f.runtime,taskClock).resolve({ executionId,simulationGeneration: 1 },intent!.logicalId);
    expect(actor?.sessionId).toBe(consent.principalId);
    const host = await openDurableExecution(f.runtime,actor!,1,deps);
    const result = await host.run(executionId,"background-credential-worker",60_000,new AbortController().signal);
    const invocations = await f.db.collection("exec_invocations").find({ executionId },
      { projection: { _id: 0,"value.status": 1,"value.tool": 1 } }).toArray();
    const terminal = result.status === "updated" ? result.execution.terminalOutcome : null;
    expect(terminal?.status,JSON.stringify({ terminal: terminal?.status === "failed" ? terminal.code : terminal?.status,
      invocations,providerReads: providerRead.mock.calls.length })).toBe("succeeded");
    expect(providerRead).toHaveBeenCalledTimes(1);
    expect(await admission.settle(actor!,executionId,1)).toBe(true);
    expect(await host.store.content(executionId,"result")).toMatchObject({ executionId,status: "observed" });
    const notice = await f.db.collection("task_deliveries").findOne({ ...scope });
    expect(notice?.delivery).toMatchObject({ status: "pending",attempts: 0 });
    await deliverBackgroundNotification(f.peer,deps);
    expect(await f.db.collection("task_deliveries").findOne({ id: notice!.id })).toMatchObject({
      delivery: { status: "deferred",attempts: 0 } });
    now += 60_000;
    expect(await deliverBackgroundNotification(f.runtime,deps)).toBe(true);
    expect(await deliverBackgroundNotification(f.peer,deps)).toBe(false);
    expect(await f.db.collection("task_messages").countDocuments({ ...scope,published: true })).toBe(1);
    const read = await f.peer.transaction("background-recipient-inbox",async tx => {
      const service = await openBackgroundNotifications(tx,scope,deps,f.actor);
      const messages = await service.conversationMessages(recipient,workspaceId,destination.id,undefined,() => true);
      expect(messages.data.items).toHaveLength(1);
      return (await service.read(recipient,workspaceId,notice!.id,() => true,true)).data;
    });
    expect(read).toMatchObject({ executionId,taskRunId: wake.taskRunId,readAt: taskClock.now().toISOString(),
      delivery: { status: "delivered",attempts: 1 } });

    const objects = new Map<string,string>();
    const storage = async () => ({ graceMs: 60_000,objects: {
      async prepare(ref: ContentIdentity,text: string) {
        if (ref.digest !== await sha256(text)) throw Error("digest mismatch");
        objects.set(ref.digest,text);
        return (current: () => boolean) => current() ? "committed" as const : "unavailable" as const;
      },
      async read(ref: ContentIdentity): Promise<ArtifactContentRead> {
        const text = objects.get(ref.digest);
        return text ? { status: "available",text,current: () => true } : { status: "unavailable" };
      },
      async currentObjectVersion(ref: ContentIdentity) { return objects.has(ref.digest) ? "fixture-version" : null; },
      async removeObjectVersion(ref: ContentIdentity) { objects.delete(ref.digest); }
    } });
    const artifacts = await openBackgroundArtifacts(f.runtime,scope,f.actor,deps,storage);
    const capture = { source: { kind: "lambda-investigation" as const,executionId },generation: 1,idempotencyKey: "background-capture" };
    const saved = await artifacts.capture(recipient,workspaceId,capture,() => true);
    const reopened = await openBackgroundArtifacts(f.peer,scope,f.actor,deps,storage);
    expect((await reopened.capture(recipient,workspaceId,capture,() => true)).data).toEqual(saved.data);
    const exact = await reopened.exact(recipient,workspaceId,saved.data.artifactId,saved.data.version,() => true);
    expect(exact.data.provenance).toMatchObject({ source: capture.source,background: { taskRunId: wake.taskRunId,taskId: "protected-checkout",
      principalId: consent.principalId,taskVersionId: wake.taskVersionId } });
    const exported = await reopened.exportVersion(recipient,workspaceId,saved.data.artifactId,saved.data.version,"json",1,() => true);
    expect(JSON.parse(exported.data.text)).toMatchObject({ content: { executionId } });

    await f.primary.lifecycle.revoke(f.actor,f.binding,selected.revision,"background-rotation");
    await expect(reopened.exact(recipient,workspaceId,saved.data.artifactId,saved.data.version,() => true)).rejects.toThrow("unavailable");
    await expect(f.peer.transaction("background-withheld-inbox",async tx =>
      (await (await openBackgroundNotifications(tx,scope,deps,f.actor)).list(recipient,workspaceId,{},() => true)).data))
      .resolves.toEqual({ items: [],next: null,unread: 0 });
    await expect(host.store.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    expect(JSON.stringify(await f.db.collection("task_triggers").findOne({ id: task.definition.id }))).not.toContain(selected.reference.versionId);
    expect(await f.db.collection("exec_outbox").findOne({ executionId })).not.toHaveProperty("credential");
  } finally { await f.close(); }
},240_000);

type Installation = Awaited<ReturnType<typeof installation>>;

function sdkFixture(f: Installation, sdk: Partial<AwsToolTransport>, observations?: AwsToolObservation[], testClock = clock) {
  const unexpected = async () => { throw Error("unexpected SDK request"); };
  return new AwsCredentialActionWorker(testClock,ids,f.config,f.primary.lifecycle,f.primary.storage,f.fixture.transport,
    unexpected,{ configuration: unexpected, list: unexpected, metrics: unexpected, logs: unexpected, ...sdk },
    observations && (observation => { observations.push(observation); }));
}

function protectedRequest(admitted: Awaited<ReturnType<typeof admit>>,receipt = admitted.input.receipt) {
  const { tool,input,args,resource,observedAt } = admitted;
  return { tool,receipt,args,connectorId: input.connectorId,resource,observedAt,timeoutMs: 5000 };
}

async function resultForPublication(admitted: Awaited<ReturnType<typeof admit>>,receipt = admitted.input.receipt) {
  const request = protectedRequest(admitted,receipt);
  const { tool,connectorId,resource } = request;
  const value = CheckpointJsonDto.parse(await admitted.gateway.readProtected!(request,new AbortController().signal));
  const { approvalId,argumentHash } = admitted;
  return { value,result: { tool,connectorId,resource,attemptId: receipt.attemptId,argumentHash,value,...(approvalId && { approvalId }) },
    outcome: { effect: "completed" as const,resultRef: "tool:"+receipt.attemptId } };
}

async function expectUnpublished(f: Installation,receipt: Awaited<ReturnType<typeof admit>>["input"]["receipt"]) {
  const scope = { executionId: receipt.fence.executionId };
  expect(await f.db.collection("exec_invocations").findOne({ ...scope,"value.invocationId": receipt.invocationId }))
    .toMatchObject({ value: { status: "running" } });
  expect(await f.db.collection("exec_attempts").findOne({ ...scope,"value.attemptId": receipt.attemptId }))
    .toMatchObject({ issuedAt: expect.any(String),issueDigest: expect.any(String),issueBinding: expect.any(String),
      outcome: null,value: { completedAt: null,evidence: null } });
  expect(await f.db.collection("exec_evidence").countDocuments({ ...scope,invocationId: receipt.invocationId })).toBe(0);
  expect(await f.db.collection("exec_events").countDocuments({ ...scope,"value.type": "tool-succeeded" })).toBe(0);
}

it("M6.8e binds an authenticated remote projection and denies a replay or substituted attempt over the private channel",async () => {
  const f = await installation();
  const sockets: ReturnType<typeof protectedAwsServer>[] = [];
  try {
    await activateFixture(f);
    const configuration = vi.fn<AwsToolTransport["configuration"]>().mockResolvedValue({ $metadata: {},
      FunctionArn: f.request.providerResourceId,FunctionName: "checkout",MemorySize: 512,Timeout: 8,Version: "$LATEST" });
    const worker = sdkFixture(f,{ configuration });
    const enrollment = await f.primary.setup.acceptanceEnrollmentDigest(f.actor,f.initial.id);
    const metadata = new MongoCredentialLifecycle(f.runtime,clock,ids,credentialPermission(clock),undefined,testProvider,undefined,enrollment.enrollmentDigest);
    const selected = await metadata.active(f.actor,f.binding,f.use);
    const { aws,catalog } = await openSdkInvestigation(f,worker,selected,f.request.providerResourceId,f.request.region,ids);
    const validUntil = clock.now().getTime() + 120_000, check = async () => ({ validUntil,approvalRequired: false });
    const authority = { check: async () => ({ role: "owner" as const,revision: 1,validUntil }) };
    const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\ac-" + randomUUID() : join(tmpdir(),"ac-" + randomUUID() + ".sock");
    const settings = { socketPath,scopeDigest: "8".repeat(64),token: "9".repeat(64) };
    const { sign,trust } = projectionKeys(settings.scopeDigest);
    const server = protectedAwsServer(settings,clock,async (actor,request,deadline,signal) => {
      const store = new MongoExecutionStore(f.peer,actor,1,authority,clock,ids,signal);
      const effects = worker.toolEffects(store,request.receipt.fence,check);
      const value = await effects.readProtected!(request,signal);
      return effects.protectedProjection(request.receipt,value,{ signal,remainingMS: () => deadline - clock.now().getTime() },sign);
    });
    sockets.push(server);
    await new Promise<void>((resolve,reject) => { server.once("error",reject); server.listen(socketPath,resolve); });
    const dispatch = protectedAwsClient(settings,clock,f.actor);
    let projected: Awaited<ReturnType<typeof dispatch>> | undefined;
    let substitute = true;
    const transport: typeof dispatch = async (...input) => {
      projected ??= await dispatch(...input);
      if (!substitute) return projected;
      const value = LambdaConfigOutputDto.parse(projected.value);
      return { ...projected,value: { ...value,configuration: { ...value.configuration,memoryMb: 256 } } };
    };
    const control = { ...aws,effects: (store: MongoExecutionStore,fence: Parameters<typeof aws.effects>[1],
      toolCheck: Parameters<typeof aws.effects>[2]) => new MongoExecutionTools(store,fence,toolCheck,metadata,undefined,undefined,transport,trust) };
    const admitted = await admit(f,{ operation: "configuration",worker,aws: { control,catalog } });
    const { args,tool,resource,gateway,argumentHash,observedAt } = admitted;
    const { connectorId,receipt } = admitted.input;
    const signal = new AbortController().signal;
    const request = { args,tool,resource,connectorId,receipt,observedAt,timeoutMs: 10_000 };
    const wrongSession = protectedAwsClient(settings,clock,{ ...f.actor,sessionId: "another-session" });
    await expect(wrongSession(request,signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    await expect(dispatch({ ...request,args: { ...args,resourceId: resource.id+"-other" } },signal))
      .rejects.toMatchObject({ reason: "INVALID_ARGUMENTS" });
    await expect(dispatch({ ...request,connectorId: connectorId+"-other" },signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    await expect(dispatch({ ...request,receipt: { ...receipt,fence: { ...receipt.fence,executionId: "different" } } },signal))
      .rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).not.toHaveBeenCalled();
    const substituted = LambdaConfigOutputDto.parse(await gateway.readProtected!(request,signal));
    const outcome = { effect: "completed" as const,resultRef: "tool:"+receipt.attemptId };
    const resultBinding = { tool,connectorId,resource,attemptId: receipt.attemptId,argumentHash };
    const resultRef = { executionId: receipt.fence.executionId,"value.attemptId": receipt.attemptId };
    await f.db.collection("exec_attempts").updateOne(resultRef,{ $set: { protectedProjection: {
      digest: fingerprint(substituted),expiresAt: clock.now().getTime()+10_000
    } } });
    await expect(gateway.publish(receipt,outcome,{ ...resultBinding,value: substituted })).rejects.toMatchObject({ code: "conflict" });
    await expectUnpublished(f,receipt);
    const inconclusive = { effect: "unknown",code: "unobserved" } as const;
    await expect(gateway.settle(receipt,admitted.claim.revision,inconclusive)).resolves.toBe("recorded");
    const reopened = admitted.reopen();
    const recovery = await reopened.recover(receipt.invocationId);
    if (recovery.status !== "decision") throw Error("Unexpected replay");
    expect(recovery.decision).toBe("retryable");
    const retry = await gateway.claim(receipt.invocationId,recovery.record.revision);
    if (retry.status !== "admitted") throw Error("Retry was not admitted");
    const retryRequest = { ...request,receipt: retry.receipt };
    const retryOutcome = { effect: "completed" as const,resultRef: "tool:"+retry.receipt.attemptId };
    substitute = false;
    const replayed = LambdaConfigOutputDto.parse(await gateway.readProtected!(retryRequest,signal));
    const retryBinding = { ...resultBinding,attemptId: retry.receipt.attemptId };
    await expect(gateway.publish(retry.receipt,retryOutcome,{ ...retryBinding,value: replayed })).rejects.toMatchObject({ code: "conflict" });
    projected = undefined;
    const value = LambdaConfigOutputDto.parse(await gateway.readProtected!(retryRequest,signal));
    const result = { ...retryBinding,value };
    await gateway.publish(retry.receipt,retryOutcome,result);
    await expect(reopened.settle(retry.receipt,retry.revision,retryOutcome)).resolves.toBe("unchanged");
    await expect(reopened.retrieve(receipt.invocationId,retryOutcome.resultRef)).resolves.toMatchObject({ value });
    await expect(reopened.recover(receipt.invocationId)).resolves.toMatchObject({ status: "replay",value });
    const evidence = f.db.collection("exec_evidence"), key = { executionId: receipt.fence.executionId,attemptId: retry.receipt.attemptId };
    expect(await evidence.countDocuments({ executionId: receipt.fence.executionId,attemptId: receipt.attemptId })).toBe(0);
    const persisted = await evidence.findOne(key);
    expect(persisted?.awsProjection).toMatchObject({ revision: expect.any(Number),signature: expect.any(String) });
    await evidence.updateOne(key,{ $set: { "value.configuration.memoryMb": 256 } });
    await expect(reopened.retrieve(receipt.invocationId,retryOutcome.resultRef)).rejects.toMatchObject({ code: "not_found" });
    await expect(reopened.recover(receipt.invocationId)).rejects.toMatchObject({ code: "not_found" });
    await expect(reopened.publish(retry.receipt,retryOutcome,result)).rejects.toMatchObject({ code: "conflict" });
    await evidence.updateOne(key,{ $set: { value } });
    await evidence.updateOne(key,{ $inc: { "awsProjection.expiresAt": 1 } });
    await expect(reopened.retrieve(receipt.invocationId,retryOutcome.resultRef)).rejects.toMatchObject({ code: "not_found" });
    await evidence.updateOne(key,{ $set: { awsProjection: persisted!.awsProjection } });
    await expect(reopened.retrieve(receipt.invocationId,retryOutcome.resultRef)).resolves.toMatchObject({ value });
    await expect(dispatch(request,signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    await expect(dispatch(retryRequest,signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).toHaveBeenCalledTimes(2);
  } finally {
    for (const socket of sockets) await new Promise<void>(resolve => socket.close(() => resolve()));
    await f.close();
  }
},60_000);

it("M6.8d validates exact argument hashes, reuses scoped sessions and fences result publication and retrieval", async () => {
  const f = await installation();
  try {
    await activateFixture(f);
    const configuration = vi.fn<AwsToolTransport["configuration"]>().mockResolvedValue({ $metadata: {},
      FunctionArn: f.request.providerResourceId, FunctionName: "checkout", MemorySize: 512, Timeout: 8, Version: "$LATEST",
      Environment: { Variables: { password: "protected-canary" } } });
    const observations: AwsToolObservation[] = [];
    const worker = sdkFixture(f,{ configuration },observations);
    const invoke = async (selectedWorker = worker) => {
      const admitted = await admit(f,{ operation: "configuration",worker: selectedWorker });
      const { gateway,input,tool,resource,args,observedAt,argumentHash,reopen } = admitted;
      const req = { tool,receipt: input.receipt,args,connectorId: input.connectorId,resource,observedAt,timeoutMs: 5000 };
      const started = performance.now();
      const value = LambdaConfigOutputDto.parse(await gateway.readProtected!(req,new AbortController().signal));
      const ms = performance.now() - started;
      const resultRef = "tool:" + input.receipt.attemptId;
      const result = { tool,connectorId: input.connectorId,resource,attemptId: input.receipt.attemptId,argumentHash,value };
      return { gateway,req,value,result,ms,resultRef,reopen,unwired: admitted.unwired,revision: admitted.claim.revision,receipt: input.receipt };
    };
    const cold = await invoke(), warm = await invoke();
    expect(cold.value).toEqual(warm.value);
    expect(observations).toMatchObject([
      { protectedReads: 3,stsAssume: 1,sdkRequests: 1,callerIdentity: 2,cache: { miss: 1 },outcome: "completed" },
      { protectedReads: 2,stsAssume: 0,sdkRequests: 1,callerIdentity: 0,cache: { hit: 1 },outcome: "completed" }
    ]);
    expect(JSON.stringify(cold.value)).not.toMatch(/protected-canary|customer-opaque/u);
    expect(f.fixture.inputs).toHaveLength(1);
    expect(configuration).toHaveBeenCalledTimes(2);
    await expect(warm.gateway.readProtected!(warm.req,new AbortController().signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });

    const mismatch = await admit(f,{ operation: "configuration",worker });
    const foreignResource = { id: mismatch.resource.id + "-other",region: mismatch.resource.region };
    await expect(mismatch.gateway.readProtected!({ ...warm.req, receipt: mismatch.input.receipt,resource: foreignResource,
      args: { resourceId: foreignResource.id,region: foreignResource.region } },new AbortController().signal)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).toHaveBeenCalledTimes(2);

    if (process.env.M68D_BENCHMARK === "1") {
      const concurrentObservations: AwsToolObservation[] = [];
      const fresh = sdkFixture(f,{ configuration },concurrentObservations);
      const started = performance.now();
      await Promise.all([invoke(fresh),invoke(fresh)]);
      expect(concurrentObservations.reduce((total,observation) => total + observation.stsAssume,0)).toBe(1);
      console.info({ provider: testProvider,concurrentMs: performance.now() - started,requests: concurrentObservations });
    }
    const completed = { effect: "completed" as const,resultRef: cold.resultRef };
    const altered = LambdaConfigOutputDto.parse({ ...cold.value,configuration: { ...cold.value.configuration,memoryMb: 1024 } });
    const scope = { executionId: cold.receipt.fence.executionId };
    const issueBefore = await f.db.collection("exec_attempts").findOne({ ...scope,"value.attemptId": cold.receipt.attemptId });
    const publicationAudits = () => f.db.collection("audit_events").countDocuments({ action: "tool:result" });
    await expect(cold.gateway.settle(cold.receipt,cold.revision,completed,altered)).rejects.toMatchObject({ code: "conflict" });
    await expect(cold.reopen().settle(cold.receipt,cold.revision,completed,cold.value)).rejects.toMatchObject({ code: "conflict" });
    await expect(cold.reopen().settle(cold.receipt,cold.revision,completed)).rejects.toMatchObject({ code: "conflict" });
    await expect(cold.unwired().settle(cold.receipt,cold.revision,completed,cold.value)).rejects.toMatchObject({ code: "conflict" });
    await expect(cold.unwired().publish(cold.receipt,completed,cold.result)).rejects.toMatchObject({ code: "conflict" });
    await expect(cold.unwired({ ...f.actor,workspaceId: "other-workspace" }).publish(cold.receipt,completed,cold.result)).rejects.toThrow();
    await expect(cold.gateway.publish(cold.receipt,completed,{ ...cold.result,value: altered })).rejects.toThrow("conflict");
    await expect(cold.gateway.publish(cold.receipt,completed,{ ...cold.result,value: { ...cold.value,synthetic: true,dataset: lambdaDataset } }))
      .rejects.toThrow();
    await expect(cold.gateway.publish(cold.receipt,completed,{ ...cold.result,resource: foreignResource })).rejects.toThrow("conflict");
    await expect(cold.gateway.publish(cold.receipt,completed,{ ...cold.result,argumentHash: "0".repeat(64) })).rejects.toThrow("conflict");
    await expect(cold.gateway.publish(cold.receipt,{ ...completed,resultRef: warm.resultRef },cold.result)).rejects.toThrow("conflict");
    await expect(warm.gateway.publish(warm.receipt,{ effect: "completed",resultRef: warm.resultRef },cold.result)).rejects.toThrow("conflict");
    await expect(warm.gateway.publish(cold.receipt,completed,cold.result)).rejects.toThrow();
    await expectUnpublished(f,cold.receipt);
    expect(await publicationAudits()).toBe(0);
    expect(await f.db.collection("exec_attempts").findOne({ ...scope,"value.attemptId": cold.receipt.attemptId })).toEqual(issueBefore);
    await expect(cold.reopen().publish(cold.receipt,{ effect: "completed",resultRef: cold.resultRef },cold.result)).rejects.toThrow("conflict");
    await cold.gateway.publish(cold.receipt,{ effect: "completed",resultRef: cold.resultRef },cold.result);
    const reopened = cold.reopen();
    await expect(reopened.publish(cold.receipt,completed,cold.result)).resolves.toBeUndefined();
    await expect(reopened.settle(cold.receipt,cold.revision,completed)).resolves.toBe("unchanged");
    await expect(reopened.settle(cold.receipt,cold.revision,completed,cold.value)).rejects.toMatchObject({ code: "conflict" });
    await expect(cold.unwired().settle(cold.receipt,cold.revision,completed)).rejects.toMatchObject({ code: "not_found" });
    await expect(reopened.publish(cold.receipt,completed,{ ...cold.result,value: altered })).rejects.toThrow("conflict");
    await expect(cold.unwired().recover(cold.receipt.invocationId)).rejects.toMatchObject({ code: "not_found" });
    await expect(reopened.retrieve(cold.receipt.invocationId,cold.resultRef)).resolves.toMatchObject({ value: cold.value });
    await expect(reopened.retrieve(cold.receipt.invocationId,warm.resultRef)).resolves.toBeNull();
    await expect(reopened.recover(cold.receipt.invocationId)).resolves.toMatchObject({ status: "replay",value: cold.value });
    await f.other.setup.restrictWorkspace(f.actor,f.initial.id,{ workspaceId: f.actor.workspaceId,expectedShareRevision: 1,resources: [] });
    await expect(reopened.retrieve(cold.receipt.invocationId,cold.resultRef)).rejects.toThrow();
    await expect(reopened.recover(cold.receipt.invocationId)).rejects.toThrow();
    await expect(reopened.settle(cold.receipt,cold.revision,completed)).rejects.toThrow();
    await expect(warm.gateway.publish(warm.receipt,{ effect: "completed",resultRef: warm.resultRef },warm.result)).rejects.toThrow();
    await expect(warm.unwired().settle(warm.receipt,warm.revision,{ effect: "completed",resultRef: warm.resultRef },warm.value)).rejects.toThrow();
    await expectUnpublished(f,warm.receipt);
    const evidence = await f.db.collection("exec_evidence").find({}).toArray();
    expect(evidence).toMatchObject([{ ...scope,invocationId: cold.receipt.invocationId,attemptId: cold.receipt.attemptId,
      ref: cold.resultRef,argumentHash: cold.result.argumentHash,value: cold.value }]);
    expect(await f.db.collection("exec_invocations").findOne({ ...scope,"value.invocationId": cold.receipt.invocationId }))
      .toMatchObject({ value: { status: "succeeded" } });
    expect(await f.db.collection("exec_attempts").findOne({ ...scope,"value.attemptId": cold.receipt.attemptId })).toMatchObject({
      issuedAt: issueBefore?.issuedAt,issueDigest: issueBefore?.issueDigest,outcome: completed
    });
    expect(await publicationAudits()).toBe(1);
    expect(await f.db.collection("exec_events").countDocuments({ ...scope,"value.type": "tool-succeeded" })).toBe(1);
    expect(JSON.stringify(evidence)).not.toMatch(/protected-canary|customer-opaque/u);
    if (process.env.M68D_BENCHMARK === "1") console.info({ provider: testProvider,coldMs: cold.ms,warmMs: warm.ms,
      payloadBytes: Buffer.byteLength(JSON.stringify(cold.value)),requests: observations.slice(0,2) });
  } finally { await f.close(); }
},45_000);

it("M6.8d R02 validates exact inventory, metric and log projections within the publication budget",async () => {
  const f = await installation(["checkout"]);
  try {
    const resourceId = f.request.providerResourceId,region = f.request.region;
    const checkout = { FunctionArn: resourceId,FunctionName: "checkout" };
    await f.primary.setup.enrollWorkspace(f.actor,f.initial.id,{ ...f.selection,
      resources: [{ ...f.selection.resources[0]!,capabilities: Object.values(lambdaToolContracts).map(contract => contract.capability) }] });
    await f.primary.setup.activateEnrollment(f.actor,f.initial.id);
    const worker = sdkFixture(f,{
      list: async () => ({ $metadata: {},Functions: [checkout] }),
      configuration: async () => ({ $metadata: {},...checkout,Version: "$LATEST",LoggingConfig: { LogGroup: "/aws/lambda/checkout" } }),
      metrics: async (_keys,_region,_name,input) => ({ $metadata: {},Datapoints: input.MetricName === "Errors" ? [] :
        [{ Timestamp: input.StartTime,Unit: "Count",Sum: 9 }] }),
      logs: async () => ({ $metadata: {},events: [{ eventId: "report-one",timestamp: clock.now().getTime()-1,
        message: "REPORT RequestId: dead-beef Duration: 8 ms Max Memory Used: 32 MB" }] })
    });
    const window = { minutes: 1 };
    const cases = [
      { operation: "inventory",args: { region },alter(value: unknown) {
        return LambdaListOutputDto.parse({ ...LambdaListOutputDto.parse(value),functions: [] });
      } },
      { operation: "metrics",args: { resourceId,region,window,metric: "Invocations",statistic: "Sum",periodSeconds: 60 },alter(value: unknown) {
        const published = LambdaMetricsV2OutputDto.parse(value);
        return LambdaMetricsV2OutputDto.parse({ ...published,datapoints: published.datapoints.map(point => ({ ...point,value: 8 })),
          summary: { ...published.summary,value: 8,invocations: 8 } });
      } },
      { operation: "logs",args: { resourceId,region,window,limit: 2 },alter(value: unknown) {
        const published = LambdaLogsOutputDto.parse(value);
        return LambdaLogsOutputDto.parse({ ...published,events: published.events.map(event => ({ ...event,durationMs: 9 })) });
      } }
    ] as const;
    for (const { operation,args,alter } of cases) {
      const admitted = await admit(f,{ operation,worker,args });
      const { gateway,claim } = admitted, { receipt } = claim;
      const { value,result,outcome } = await resultForPublication(admitted);
      const changed = CheckpointJsonDto.parse(alter(value));
      expect(changed).not.toEqual(value);
      await expect(gateway.settle(receipt,claim.revision,outcome,changed)).rejects.toMatchObject({ code: "conflict" });
      await expect(gateway.publish(receipt,outcome,{ ...result,value: changed })).rejects.toMatchObject({ code: "conflict" });
      await expect(gateway.publish(receipt,outcome,result,{ signal: new AbortController().signal,remainingMS: () => 0 }))
        .rejects.toMatchObject({ code: "timeout" });
      await expectUnpublished(f,receipt);
      await gateway.publish(receipt,outcome,result);
      await expect(admitted.reopen().retrieve(receipt.invocationId,outcome.resultRef)).resolves.toEqual(result);
    }
    expect(await f.db.collection("exec_evidence").countDocuments()).toBe(3);
  } finally { await f.close(); }
},60_000);

it("M6.8d R02 keeps protected proof bound to a retry and fences publication after lease loss",async () => {
  const f = await installation();
  try {
    await activateFixture(f);
    const worker = sdkFixture(f,{ configuration: async () => ({ $metadata: {},
      FunctionArn: f.request.providerResourceId,FunctionName: "checkout",MemorySize: 512,Timeout: 8,Version: "$LATEST" }) });
    const admitted = await admit(f,{ operation: "configuration",worker,retry: true });
    const { gateway,store,claim } = admitted;
    const first = await resultForPublication(admitted);
    const unobserved = { effect: "unknown",code: "unobserved" } as const;
    await expect(gateway.settle(claim.receipt,claim.revision,unobserved)).resolves.toBe("recorded");
    await expect(gateway.retainLateEvidence(claim.receipt,{ effect: "completed" })).resolves.toBe("retained");
    await expect(gateway.publish(claim.receipt,first.outcome,first.result)).rejects.toMatchObject({ code: "conflict" });
    const recovery = await admitted.reopen().recover(claim.receipt.invocationId);
    if (recovery.status !== "decision") throw Error("Unexpected replay");
    expect(recovery.decision).toBe("retryable");
    const second = await gateway.claim(claim.receipt.invocationId,recovery.record.revision);
    if (second.status !== "admitted") throw Error("Retry was not admitted");
    const secondResult = await resultForPublication(admitted,second.receipt);
    expect(secondResult.value).toEqual(first.value);
    await expect(gateway.publish(second.receipt,secondResult.outcome,first.result)).rejects.toMatchObject({ code: "conflict" });
    await expect(admitted.unwired().settle(second.receipt,second.revision,secondResult.outcome,first.value))
      .rejects.toMatchObject({ code: "conflict" });
    await expectUnpublished(f,second.receipt);
    expect(await store.releaseLease(second.receipt.fence)).toBe(true);
    await expect(gateway.publish(second.receipt,secondResult.outcome,secondResult.result)).rejects.toMatchObject({ code: "conflict" });
    await expectUnpublished(f,second.receipt);
    expect(await f.db.collection("exec_attempts").findOne({ "value.attemptId": claim.receipt.attemptId })).toMatchObject({
      outcome: unobserved,issuedAt: expect.any(String),late: { effect: "completed" }
    });
    expect(await f.db.collection("audit_events").countDocuments({ action: "tool:result" })).toBe(0);
  } finally { await f.close(); }
},45_000);

it("M6.8d R02 requires the original approval to be current when creating protected success",async () => {
  const f = await installation();
  try {
    await activateFixture(f);
    let now = clock.now().getTime();
    const trustedClock = { now: () => new Date(now) };
    const worker = sdkFixture(f,{ configuration: async () => ({ $metadata: {},FunctionArn: f.request.providerResourceId,
      FunctionName: "checkout",Version: "$LATEST",MemorySize: 512,Timeout: 8 }) });
    const approve = (delay: number) => admit(f,{ operation: "configuration",worker,approval: {
      clock: trustedClock,expiresAt: now + delay
    } });
    const expired = await approve(100), withdrawn = await approve(1000), accepted = await approve(1000);
    const first = await resultForPublication(expired), second = await resultForPublication(withdrawn), third = await resultForPublication(accepted);
    await accepted.gateway.publish(accepted.claim.receipt,third.outcome,third.result);
    expect(await accepted.reopen().retrieve(accepted.claim.receipt.invocationId,third.outcome.resultRef)).toEqual(third.result);
    now += 100;
    await expect(expired.gateway.publish(expired.claim.receipt,first.outcome,first.result)).rejects.toMatchObject({ code: "not_found" });
    await expectUnpublished(f,expired.claim.receipt);

    const { organisationId,workspaceId,principalId } = f.actor;
    const timestamp = trustedClock.now().toISOString();
    const policy: ToolPermissionPolicy = { organisationId,workspaceId,id: "configuration-blocked",name: "Withdraw configuration trust",
      revision: 1,subject: { kind: "members" },tool: { kind: "exact",...withdrawn.tool },agentProfileId: null,
      scope: { kind: "any" },effect: "deny",status: "active",expiresAt: null,createdBy: principalId,updatedBy: principalId,
      createdAt: timestamp,updatedAt: timestamp };
    await expect(new MongoExecutionPolicies(withdrawn.store).commit(withdrawn.claim.receipt.fence.executionId,policy,0,0,{
      organisationId,workspaceId,id: "configuration-withdrawal",requestId: "configuration-withdrawal",actorId: principalId,
      resourceType: "tool-policy",resourceId: policy.id,action: "tool-policy:create",outcome: "success",timestamp,metadata: {}
    })).resolves.toBe(true);
    await expect(withdrawn.gateway.publish(withdrawn.claim.receipt,second.outcome,second.result)).rejects.toMatchObject({ code: "not_found" });
    await expect(withdrawn.unwired().settle(withdrawn.claim.receipt,withdrawn.claim.revision,second.outcome,second.value))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(accepted.reopen().retrieve(accepted.claim.receipt.invocationId,third.outcome.resultRef)).rejects.toMatchObject({ code: "not_found" });
    await expectUnpublished(f,withdrawn.claim.receipt);
    expect(await f.db.collection("exec_evidence").countDocuments()).toBe(1);
  } finally { await f.close(); }
},60_000);

it("M6.8d R02 permits generic settlement for a synthetic tool using the same Lambda contract",async () => {
  const f = await installation();
  try {
    const admitted = await admit(f,{ operation: "configuration",worker: sdkFixture(f,{}) });
    const effects = admitted.unwired(),{ receipt,revision,idempotencyKey } = admitted.claim;
    const value = LambdaConfigOutputDto.parse({ synthetic: true,dataset: lambdaDataset,observedAt: admitted.observedAt,
      tool: admitted.tool,resource: lambdaResource(admitted.resource.id,admitted.resource.region),configuration: {
        runtime: "nodejs22.x",architecture: null,memoryMb: 512,timeoutSeconds: 8,ephemeralStorageMb: null,
        lastModified: null,functionVersion: "$LATEST",reservedConcurrency: null
      } });
    expect(await effects.markIssue(receipt,idempotencyKey,admitted.args)).toBe(true);
    const outcome = { effect: "completed",resultRef: "tool:"+receipt.attemptId } as const;
    await expect(effects.settle(receipt,revision,outcome,value)).resolves.toBe("recorded");
    await expect(effects.settle(receipt,revision,outcome,value)).resolves.toBe("unchanged");
    await expect(admitted.unwired().recover(receipt.invocationId)).resolves.toMatchObject({ status: "replay",value });
    expect(await f.db.collection("exec_evidence").countDocuments()).toBe(1);
  } finally { await f.close(); }
},45_000);

it("M6.8d checks explicit inventory share on every page and denies stale or unadmitted results", async () => {
  const f = await installation();
  try {
    await f.primary.setup.enrollWorkspace(f.actor,f.initial.id,{ ...f.selection,
      resources: [{ ...f.selection.resources[0]!,capabilities: ["lambda:inventory","lambda:configuration"] }] });
    await f.primary.setup.activateEnrollment(f.actor,f.initial.id);
    const checkout = { FunctionArn: f.request.providerResourceId,FunctionName: "checkout" };
    const list = vi.fn<AwsToolTransport["list"]>().mockResolvedValueOnce({ $metadata: {},Functions: [],NextMarker: "page-2" })
      .mockResolvedValueOnce({ $metadata: {},Functions: [checkout] });
    const worker = sdkFixture(f,{ list });
    const invoke = async () => {
      const { gateway,input,tool,args,resource,observedAt } = await admit(f,{ operation: "inventory",worker,args: { region: f.request.region } });
      return gateway.readProtected!({ tool,args,resource,observedAt,receipt: input.receipt,connectorId: f.initial.id,timeoutMs: 5000 },new AbortController().signal);
    };
    await expect(invoke().then(LambdaListOutputDto.parse)).resolves.toMatchObject({ complete: true,functions: [{ resource: { name: "checkout" } }] });
    expect(list.mock.calls.map(call => call[2])).toEqual([undefined,"page-2"]);
    list.mockImplementationOnce(async () => {
      await f.other.setup.restrictWorkspace(f.actor,f.initial.id,{ workspaceId: f.actor.workspaceId,expectedShareRevision: 1,resources: [] });
      return { $metadata: {},Functions: [checkout],NextMarker: "page-2" };
    });
    await expect(invoke()).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(list).toHaveBeenCalledTimes(3);
    expect(f.fixture.inputs).toHaveLength(1);
  } finally { await f.close(); }
},45_000);
it("M6.8d requires the configuration capability and current policy before dispatching logs", async () => {
  const f = await installation(["checkout"]);
  try {
    const capabilities = ["lambda:configuration","cloudwatch:logs"] as const;
    await f.primary.setup.enrollWorkspace(f.actor,f.initial.id,{ ...f.selection,
      resources: [{ ...f.selection.resources[0]!,capabilities: [...capabilities] }] });
    await f.primary.setup.activateEnrollment(f.actor,f.initial.id);
    const selected = await f.primary.lifecycle.active(f.actor,f.binding,f.use);
    const arn = f.request.providerResourceId,region = f.request.region;
    const valid = { $metadata: {},FunctionArn: arn,FunctionName: "checkout",Version: "$LATEST",
      LoggingConfig: { LogGroup: "/aws/lambda/checkout" } };
    const configuration = vi.fn<AwsToolTransport["configuration"]>().mockResolvedValue(valid);
    const logs = vi.fn<AwsToolTransport["logs"]>().mockResolvedValue({ $metadata: {},events: [] });
    const worker = sdkFixture(f,{ configuration,logs });
    const { aws,catalog } = await openSdkInvestigation(f,worker,selected,arn,region,ids);
    const prepare = (includeConfiguration = true) => admit(f,{ operation: "logs",worker,includeConfiguration,
      aws: { catalog,control: aws },args: { resourceId: arn,region,window: { minutes: 1 },limit: 12 } });
    const invoke = ({ gateway,input,tool,args,resource,observedAt }: Awaited<ReturnType<typeof prepare>>) =>
      gateway.readProtected!({ tool,args,resource,observedAt,receipt: input.receipt,connectorId: f.initial.id,timeoutMs: 5000 },
        new AbortController().signal);
    const unproven = await prepare(false);
    await expect(unproven.unwired().markIssue(unproven.claim.receipt,unproven.claim.idempotencyKey,unproven.args))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(invoke(unproven)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();

    const denied = await prepare();
    const { organisationId,workspaceId,principalId } = f.actor;
    const timestamp = clock.now().toISOString();
    const policy: ToolPermissionPolicy = { organisationId,workspaceId,id: "deny-log-preflight",name: "Deny configuration",
      revision: 1,subject: { kind: "members" },tool: { kind: "exact",id: lambdaToolContracts.configuration.id,version: 2 },
      agentProfileId: null,scope: { kind: "any" },effect: "deny",status: "active",expiresAt: null,
      createdBy: principalId,updatedBy: principalId,createdAt: timestamp,updatedAt: timestamp };
    const setPolicy = async (admitted: typeof denied,revision: number,status: "active" | "disabled",action: string) => {
      const command = await new MongoExecutionPolicies(admitted.store).commit(admitted.input.receipt.fence.executionId,
        { ...policy,revision,status },revision - 1,revision - 1,{ organisationId,workspaceId,id: "preflight-" + revision,
          requestId: "preflight-" + revision,actorId: principalId,resourceType: "tool-policy",resourceId: policy.id,
          action,outcome: "success",timestamp,metadata: {} });
      expect(command).toBe(true);
    };
    await setPolicy(denied,1,"active","tool-policy:create");
    await expect(invoke(denied)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).not.toHaveBeenCalled();

    await setPolicy(denied,2,"disabled","tool-policy:disable");
    const withdrawn = await prepare();
    configuration.mockImplementationOnce(async () => {
      await setPolicy(withdrawn,3,"active","tool-policy:enable");
      return valid;
    });
    await expect(invoke(withdrawn)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).toHaveBeenCalledTimes(1);
    expect(logs).not.toHaveBeenCalled();

    await setPolicy(withdrawn,4,"disabled","tool-policy:disable");
    await expect(invoke(withdrawn)).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    configuration.mockImplementationOnce(async () => valid).mockImplementationOnce(async () =>
      ({ ...valid,LoggingConfig: { LogGroup: "/replacement" } }));
    await expect(invoke(await prepare())).rejects.toMatchObject({ reason: "TOOL_PERMISSION" });
    expect(configuration).toHaveBeenCalledTimes(3);
    expect(logs).toHaveBeenCalledTimes(1);
    const pending = await prepare();
    const { value,result,outcome } = await resultForPublication(pending);
    await setPolicy(pending,5,"active","tool-policy:enable");
    await expect(pending.gateway.publish(pending.claim.receipt,outcome,result)).rejects.toThrow();
    await expect(pending.unwired().settle(pending.claim.receipt,pending.claim.revision,outcome,value)).rejects.toThrow();
    await setPolicy(pending,6,"disabled","tool-policy:disable");
    await expect(pending.gateway.publish(pending.claim.receipt,outcome,result)).rejects.toMatchObject({ code: "not_found" });
    await expectUnpublished(f,pending.claim.receipt);
    expect(await f.db.collection("exec_evidence").countDocuments()).toBe(0);
  } finally { await f.close(); }
},60_000);

async function activateFixture(f: Installation) {
  await f.primary.setup.enrollWorkspace(f.actor,f.initial.id,f.selection);
  await f.primary.setup.activateEnrollment(f.actor,f.initial.id);
  return f.primary.lifecycle.active(f.actor,f.binding,f.use);
}

async function invoke(f: Installation,worker: AwsCredentialActionWorker) {
  const { input,gateway } = await admit(f);
  return worker.execute(input,gateway);
}

async function assertHistoryDisclosure(f: Installation,ordinary: Installation["runtime"],store: MongoExecutionStore,
  executionId: string,presented: InvestigationReport,original: InvestigationReport,
  omitted: InvestigationReport["evidence"][number],authenticated: boolean,checkpointMs: number) {
  const scope = { executionId };
  const reads = new Map<string,number>(), transaction = ordinary.transaction.bind(ordinary);
  const count = (name: string) => reads.set(name,(reads.get(name) ?? 0)+1);
  const measured = vi.spyOn(ordinary,"transaction").mockImplementationOnce((operation,body,concern,budget) =>
    transaction(operation,tx => body(new Proxy(tx,{
      get(target,key,receiver) {
        if (key !== "collection") return Reflect.get(target,key,receiver);
        return (name: string) => new Proxy(target.collection(name),{
          get(collection,method,original) {
            const call = Reflect.get(collection,method,original);
            if (method !== "findOne" && method !== "page") return call;
            return (...args: unknown[]) => { count(name); return Reflect.apply(call,collection,args); };
          }
        });
      }
    })),concern,budget));
  const readStarted = performance.now();
  try { expect(await store.content(executionId,"result")).toEqual(presented); }
  finally { measured.mockRestore(); }
  const disclosureMs = Math.round(performance.now()-readStarted);
  const evidence = ordinary.db.collection("exec_evidence");
  const countSigned = await evidence.countDocuments({ ...scope,awsProjection: { $exists: true } });
  expect(countSigned).toBe(original.evidence.length);
  expect(presented).toMatchObject({ status: "partial",evidence: original.evidence.filter(item => item.id !== omitted.id) });
  expect(reads.get("exec_evidence")).toBe(1);
  expect(reads.get("exec_invocations")).toBe(1);
  expect(reads.get("exec_attempts")).toBe(countSigned);
  expect(reads.get("exec_policy_current")).toBe(countSigned+original.evidence.filter(item => item.tool.id === "lambda-logs").length);
  expect(reads.get("connector_credential_versions")).toBe(countSigned);
  console.info("R02 history",JSON.stringify({ provider:testProvider,authenticated,evidence:countSigned,
    evidenceQueries:reads.get("exec_evidence"),invocationQueries:reads.get("exec_invocations"),
    attemptQueries:reads.get("exec_attempts"),policyQueries:reads.get("exec_policy_current"),authorityChecks:reads.get("connector_credential_versions"),signatureChecks:countSigned,disclosureMs,checkpointMs }));
  await expect(store.traces(executionId,0)).resolves.toBeDefined();
  const deny = async () => {
    await expect(store.content(executionId,"result")).rejects.toMatchObject({ code: "not_found" });
    await expect(store.traces(executionId,0)).rejects.toMatchObject({ code: "not_found" });
  };
  const invocations = ordinary.db.collection("exec_invocations"), attempts = ordinary.db.collection("exec_attempts");
  const dependency = { ...scope,"value.invocationId": omitted.invocationId };
  const evidenceKey = { ...scope,ref: omitted.resultRef };
  const attemptKey = { ...dependency,"value.attemptId": omitted.attemptId };
  const sealed = (await evidence.findOne(evidenceKey))!, attempt = (await attempts.findOne(attemptKey))!;
  const contentKey = { ...scope,kind: "result" };
  if (authenticated) {
    await expect(ordinary.db.collection("exec_content").updateOne(contentKey,{ $set: { value: original } })).rejects.toMatchObject({ code: 13 });
    await expect(evidence.deleteOne(evidenceKey)).rejects.toMatchObject({ code: 13 });
    await expect(invocations.deleteOne(dependency)).rejects.toMatchObject({ code: 13 });
  }

  for (const status of ["failed","outcome-unknown","running"]) {
    expect((await invocations.updateOne(dependency,{ $set: { "value.status": status } })).modifiedCount).toBe(1);
    expect(await invocations.findOne(dependency)).toMatchObject({ value: { status } });
    expect(await evidence.findOne(evidenceKey)).toEqual(sealed);
    await deny();
  }
  await invocations.updateOne(dependency,{ $set: { "value.status": "succeeded" } });
  await expect(store.content(executionId,"result")).resolves.toEqual(presented);
  await invocations.updateOne(dependency,{ $inc: { "value.revision": 1 } });
  await deny();
  await invocations.updateOne(dependency,{ $inc: { "value.revision": -1 } });
  await attempts.updateOne(attemptKey,{ $set: { "value.fence.leaseId": "mismatched-lease" } });
  await deny();
  await attempts.updateOne(attemptKey,{ $set: { "value.fence.leaseId": attempt.value.fence.leaseId } });

  const { _id,...row } = sealed;
  await expect(evidence.insertOne({ ...row })).rejects.toMatchObject({ code: 11000 });
  const { awsProjection: _seal,...unsigned } = row;
  await evidence.insertOne({ ...unsigned,ref: "tool:fixture-forged" });
  await deny();
  const adminEvidence = f.db.collection("exec_evidence");
  await adminEvidence.deleteOne({ ...scope,ref: "tool:fixture-forged" });
  const extra = Array.from({ length: 9 },(_,index) => ({ ...unsigned,ref: "tool:fixture-excess-"+index }));
  await evidence.insertMany(extra);
  await deny();
  await adminEvidence.deleteMany({ ...scope,ref: { $in: extra.map(item => item.ref) } });

  // Administrator-assisted integrity tests exercise states that the ordinary role cannot write.
  const [cite] = presented.evidence;
  for (const fields of [
    { "awsProjection.signature": "A".repeat(86) },{ argumentHash: "b".repeat(64) },{ attemptId: cite!.attemptId },
    { invocationId: cite!.invocationId },{ ref: "tool:alternate-ref" },{ "value.resource.name": "another-function" },
    { executionId: "different-execution" }
  ]) {
    await adminEvidence.updateOne({ _id },{ $set: fields });
    await deny();
    await adminEvidence.replaceOne({ _id },row);
  }
  await adminEvidence.deleteOne(evidenceKey);
  await deny();
  await adminEvidence.insertOne(sealed);
  const adminInvocations = f.db.collection("exec_invocations"), invocation = (await adminInvocations.findOne(dependency))!;
  await adminInvocations.deleteOne(dependency);
  await deny();
  await adminInvocations.insertOne(invocation);
  const adminAttempts = f.db.collection("exec_attempts");
  await adminAttempts.deleteOne(attemptKey);
  await deny();
  await adminAttempts.insertOne(attempt);

  const adminContent = f.db.collection("exec_content");
  for (const patch of [
    { invocationId: omitted.invocationId },{ attemptId: omitted.attemptId },{ tool: omitted.tool },
    { resource: lambdaResource("arn:aws:lambda:af-south-1:000000000000:function:unrelated","af-south-1") },
    { dataset: lambdaDataset },{ resultRef: omitted.resultRef }
  ]) {
    await adminContent.updateOne(contentKey,{ $set: { "value.evidence.0": { ...cite,...patch } } });
    await deny();
    await adminContent.updateOne(contentKey,{ $set: { "value.evidence": presented.evidence } });
  }
  const unrelated = lambdaResource("arn:aws:lambda:af-south-1:000000000000:function:unrelated","af-south-1");
  await adminContent.updateOne(contentKey,{ $set: { "value.resources": [unrelated],"value.executionId": "different-execution" } });
  await deny();
  await adminContent.updateOne(contentKey,{ $set: { "value.executionId": executionId } });
  await deny();
  await adminContent.updateOne(contentKey,{ $set: { "value.resources": presented.resources } });
  await expect(store.content(executionId,"result")).resolves.toEqual(presented);

  // A fixture administrator changes just the omitted tool's rule. Keeping the fixture epoch
  // constant isolates the omitted observation's policy check from the shared epoch check.
  const { organisationId,workspaceId,principalId } = f.actor, timestamp = clock.now().toISOString();
  const policy: ToolPermissionPolicy = { organisationId,workspaceId,id: "history-deny",name: "Withdraw configuration disclosure",
    revision: 1,subject: { kind: "members" },tool: { kind: "exact",...omitted.tool },agentProfileId: null,
    scope: { kind: "any" },effect: "deny",status: "active",expiresAt: null,createdBy: principalId,updatedBy: principalId,
    createdAt: timestamp,updatedAt: timestamp };
  const policyRows = f.db.collection("exec_policy_current");
  await policyRows.insertOne({ schemaVersion: 1,organisationId,workspaceId,epoch: 1,value: policy });
  try {
    await deny();
    expect((await invocations.updateOne(dependency,{ $set: { "value.status": "failed" } })).modifiedCount).toBe(1);
    await deny();
  } finally {
    await invocations.updateOne(dependency,{ $set: { "value.status": "succeeded" } });
    await policyRows.deleteOne({ organisationId,workspaceId,"value.id": policy.id });
  }

  const epochs = f.db.collection("exec_policies");
  const [priorEpoch] = await epochs.find({ organisationId,workspaceId }).sort({ epoch: -1 }).limit(1).toArray();
  const nextEpoch = (priorEpoch?.epoch ?? 0)+1;
  const insertedEpoch = await epochs.insertOne({ schemaVersion: 1,organisationId,workspaceId,epoch: nextEpoch,
    value: { ...policy,effect: "allow" } });
  try { await deny(); }
  finally { await epochs.deleteOne({ _id: insertedEpoch.insertedId }); }

  const failedId = "f".repeat(64);
  const { _id: _invocationId,...prior } = invocation;
  const { _id: _attemptId,issueDigest: _digest,issueBinding: _binding,...previousAttempt } = attempt;
  const executions = f.db.collection("exec_records"), priorIntent = prior.value;
  const idempotencyKey = await toolOperationKey(failedId,priorIntent.tool,priorIntent.connectorId,priorIntent.resource,priorIntent.argumentsHash);
  await adminInvocations.insertOne({ ...prior,value: { ...priorIntent,invocationId: failedId,idempotencyKey,status: "failed" } });
  await adminAttempts.insertOne({ ...previousAttempt,issuedAt: null,
    outcome: { effect: "not-executed",code: "not-dispatched" },value: {
      ...previousAttempt.value,invocationId: failedId,attemptId: failedId+":a1",evidence: { effect: "not-executed",code: "not-dispatched" }
    }
  });
  await executions.updateOne(scope,{ $inc: { logicalTools: 1 } });
  try { await expect(store.content(executionId,"result")).resolves.toEqual(presented); }
  finally {
    await adminInvocations.deleteOne({ ...scope,"value.invocationId": failedId });
    await adminAttempts.deleteOne({ ...scope,"value.invocationId": failedId });
    await executions.updateOne(scope,{ $inc: { logicalTools: -1 } });
  }
}

it.each(["M6.8d local","M6.8e socket","M6.8e R02 history"])("%s runs the existing Lambda Insights graph through the protected SDK gateway",async mode => {
  const historical = mode === "M6.8e R02 history";
  const replica = historical ? await openAwsHistoryReplica(process.env.AGENTCONTEXT_AWS_HISTORY_REPLICA) : undefined;
  const f = await installation(["checkout"],replica);
  let listener: ReturnType<typeof protectedAwsServer> | undefined;
  try {
    const capabilities = Object.values(lambdaToolContracts).map(contract => contract.capability);
    await f.primary.setup.enrollWorkspace(f.actor,f.initial.id,{ ...f.selection,
      resources: [{ ...f.selection.resources[0]!,capabilities }] });
    await f.primary.setup.activateEnrollment(f.actor,f.initial.id);
    const selected = await f.primary.lifecycle.active(f.actor,f.binding,f.use);
    const arn = f.request.providerResourceId,region = f.request.region;
    const incident = { start: "2025-12-31T23:10:00.000Z",end: "2025-12-31T23:25:00.000Z" };
    const baseline = { start: "2025-12-31T22:10:00.000Z",end: "2025-12-31T22:25:00.000Z" };
    const observations: AwsToolObservation[] = [];
    const primary = replica ? await awsSetupService(replica.worker,undefined,undefined,f.config.receiptKey) : f.primary;
    const worker = sdkFixture({ ...f,primary },{
      list: async () => ({ $metadata: {},Functions: [{ FunctionArn: arn,FunctionName: "checkout" }] }),
      configuration: async () => ({ $metadata: {},FunctionArn: arn,FunctionName: "checkout",MemorySize: 512,Timeout: 8,Version: "$LATEST",
        Runtime: "java21",LoggingConfig: { LogGroup: "/aws/lambda/checkout" } }),
      metrics: async (_keys,_region,_name,input) => {
        const start = input.StartTime!.getTime(), end = input.EndTime!.getTime(), step = input.Period! * 1000;
        return { $metadata: {},Datapoints: Array.from({ length: (end-start)/step },(_,index) => {
          const Timestamp = new Date(start+index*step);
          return input.MetricName === "Duration" ? { Timestamp,Unit: "Milliseconds" as const,
            ExtendedStatistics: { p95: start >= Date.parse(incident.start) ? 600 : 180 } } :
            { Timestamp, Unit: "Count" as const, Sum: input.MetricName === "Errors" ? 0 : 20 };
        }) };
      },
      logs: async () => ({ $metadata: {},events: [{
        eventId: "fixture-init",timestamp: Date.parse(incident.start)+5000,message: "INIT_START Runtime Version: nodejs22.x"
      },{
        eventId: "fixture-timeout",timestamp: Date.parse(incident.start)+5000,message: "Task timed out after 8.00 seconds"
      }] })
    },observations);
    let logsMs = 0;
    const runTool = worker.executeTool.bind(worker);
    vi.spyOn(worker,"executeTool").mockImplementation(async (...args) => {
      const started = performance.now();
      try { return await runTool(...args); }
      finally {
        if (args[1].tool.id === lambdaToolContracts.logs.id) logsMs = performance.now() - started;
      }
    });
    const fixture = await openSdkInvestigation(f,worker,selected,arn,region,ids);
    const ordinary = replica?.graph ?? f.runtime, protectedRuntime = replica?.worker ?? f.peer;
    let reopen: (() => Promise<Awaited<ReturnType<typeof openControlledLambdaGraph>>>) | undefined;
    const host = await (async () => {
      if (mode === "M6.8d local") return fixture.host;
      const enrollment = await f.primary.setup.acceptanceEnrollmentDigest(f.actor,f.initial.id);
      const { aws } = selected;
      if (!aws) throw Error("expected enrolled fixture");
      const plan = acceptancePlan.parse({ schemaVersion: 1,baselineSha: "a".repeat(40),candidateSha: "b".repeat(40),
        deploymentId: "test",namespace: "test",database: "ac_m68e_fixture",dedicatedNonProduction: true,
        organisationId: f.actor.organisationId,workspaceId: f.actor.workspaceId,connectorId: f.initial.id,
        account: aws.accountId,partition: "aws",region,workloadPrincipal: aws.workloadPrincipal,workloadRoleId: aws.workloadRoleId,
        customerRoleArn: aws.roleArn,customerRoleId: aws.customerRoleId,
        provider: testProvider === "mongodb" ? { type: "mongodb",deployment: "test" } :
          { type: "aws-secrets-manager",region: "eu-west-1",account: aws.workloadPrincipal.split(":")[4] },
        approvedFunctions: [arn],excludedFunction: arn+"-excluded",maximumProviderRequests: 100,maximumCostUsdMicros: 100,
        maximumDurationSeconds: 1200,maximumObservationAttempts: 4,observationIntervalSeconds: 10 });
      const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\ac-" + randomUUID() : join(tmpdir(),"ac-" + randomUUID() + ".sock");
      const settings = { socketPath,scopeDigest: planDigest(plan),token: "9".repeat(64) };
      const { trust,sign } = projectionKeys(settings.scopeDigest);
      const { version } = controlledLambdaProfile(plan,f.actor,clock);
      const authority = executionAuthority({ clock,ids,ceilings: version.executionLimits,
        providerId: version.modelConfiguration.providerId,modelId: version.modelConfiguration.modelId,
        aws: { checkDisclosure: worker.currentToolDisclosure.bind(worker) } });
      const server = protectedAwsServer(settings,clock,async (actor,request,deadline,signal) => {
        const { fence } = request.receipt;
        const store = new MongoExecutionStore(protectedRuntime,actor,fence.simulationGeneration,authority,clock,ids,signal);
        const effects = worker.toolEffects(store,fence,awsToolCheck(false));
        const value = await effects.readProtected!(request,signal);
        return effects.protectedProjection(request.receipt,value,{ signal,remainingMS: () => deadline - clock.now().getTime() },sign);
      },{ inScope: () => true,health: () => ({ deploymentDigest: trust.deploymentDigest,bootNonce: "f".repeat(64),stage: "enabled" }) });
      listener = server;
      await new Promise<void>((resolve,reject) => { server.once("error",reject); server.listen(socketPath,resolve); });
      reopen = () => openControlledLambdaGraph(ordinary,plan,f.actor,1,settings,enrollment.enrollmentDigest,clock,ids,trust);
      return reopen();
    })();
    const { profile } = fixture;
    const execution = await host.admit({ agentProfileId: profile.id,investigation: historical ?
      { question: "What is the Lambda configuration for checkout?",resource: arn,region } :
      { question: "Why has checkout duration increased?",resource: arn,region,incident,baseline }
    });
    let originalReport: InvestigationReport | undefined, checkpointMs = 0;
    if (historical) {
      const stageResult = host.store.stageResult.bind(host.store);
      vi.spyOn(host.store,"stageResult").mockImplementationOnce(async (fence,value) => {
        const original = InvestigationReportDto.parse(value);
        originalReport = original;
        const omitted = original.evidence.find(item => item.tool.id === "lambda-config")!;
        if (!omitted) console.error("AWS history role denial",JSON.stringify({
          status: original.status,objective: original.objective,resources: original.resources.length,
          observations: original.evidence.map(item => item.tool.id),gaps: original.evidenceGaps
        }));
        expect(omitted).toBeDefined();
        const graph = new MongoGraphState(host.store,fence), recoveryStarted = performance.now();
        const checkpoint = await graph.checkpoint();
        checkpointMs = Math.round(performance.now()-recoveryStarted);
        expect(checkpoint).toBeTruthy();
        const invocations = ordinary.db.collection("exec_invocations");
        const originalInvocation = { executionId:execution.id,"value.invocationId":omitted.invocationId };
        await invocations.updateOne(originalInvocation,{ $set: { "value.status": "failed" } });
        try {
          await expect(graph.checkpoint()).rejects.toMatchObject({ code: "not_found" });
          await expect(graph.pending(checkpoint!.id)).rejects.toMatchObject({ code: "not_found" });
        } finally { await invocations.updateOne(originalInvocation,{ $set: { "value.status": "succeeded" } }); }
        await expect(graph.checkpoint()).resolves.toEqual(checkpoint);
        const retained = (item: { evidence: string[] }) => !item.evidence.includes(omitted.id);
        return stageResult(fence,CheckpointJsonDto.parse({ ...original,status: "partial",
          evidence: original.evidence.filter(item => item.id !== omitted.id),
          observations: original.observations.filter(retained),hypotheses: original.hypotheses.filter(retained),
          comparisons: original.comparisons.filter(retained),charts: original.charts.filter(retained)
        }));
      });
    }
    const started = performance.now();
    const completed = await host.run(execution.id,"protected-sdk-test",60_000,new AbortController().signal);
    if (completed.status === "updated" && completed.execution.status !== "succeeded") {
      const invocations = await f.db.collection("exec_invocations").find({ executionId: execution.id },
        { projection: { _id: 0,"value.tool": 1,"value.status": 1 } }).toArray();
      const attempts = await f.db.collection("exec_attempts").find({ executionId: execution.id },
        { projection: { _id: 0,outcome: 1,issuedAt: 1 } }).toArray();
      throw Error(JSON.stringify({ terminal: completed.execution.terminalOutcome,invocations,attempts }));
    }
    expect(completed).toMatchObject({ status: "updated",execution: { status: "succeeded" } });
    const presented = InvestigationReportDto.parse(await host.store.content(execution.id,"result"));
    if (historical) {
      expect(originalReport?.evidence.map(item => item.tool.id)).toEqual(["lambda-list","lambda-config"]);
      const omitted = originalReport!.evidence[1]!;
      const reopened = await reopen!();
      await assertHistoryDisclosure(f,ordinary,reopened.store,execution.id,presented,originalReport!,omitted,!!replica,checkpointMs);
      await f.other.setup.restrictWorkspace(f.actor,f.initial.id,{ workspaceId: f.actor.workspaceId,expectedShareRevision: 1,
        resources: [{ ...f.selection.resources[0]!,capabilities: ["lambda:inventory"] }] });
      await expect(reopened.store.content(execution.id,"result")).rejects.toMatchObject({ code: "not_found" });
      return;
    }
    const report = presented;
    expect(report.mode).toBe("simulated-graph");
    expect(report.charts).toHaveLength(2);
    expect(report.comparisons[0]).toMatchObject({ baseline: 180,incident: 600,change: 420 });
    expect(new Set(report.evidence.map(item => item.tool.id))).toEqual(new Set(["lambda-list","lambda-config","lambda-metrics","lambda-logs"]));
    expect(report.evidence.every(item => item.dataset === "aws-sdk-lambda-v1")).toBe(true);
    const logEvidence = report.evidence.find(item => item.tool.id === "lambda-logs")!;
    expect(report.observations).toContainEqual({ text: "checkout returned 1 representative events across 1/15 observed minutes.",
      evidence: [logEvidence.id] });
    const stored = await f.db.collection("exec_evidence").findOne({ executionId: execution.id,ref: logEvidence.resultRef });
    const projected = LambdaLogsOutputDto.parse(stored?.value);
    expect(projected.events).toMatchObject([{ eventId: expect.stringMatching(/^aws-[0-9a-f]{64}$/u),category: "initialization" }]);
    expect(JSON.stringify(report)).toContain("The runtime was java21");
    expect(JSON.stringify(report)).not.toMatch(/fixture-init|fixture-timeout|INIT_START|timed out after/u);
    expect(logEvidence.id).toBe("logs0");
    if (mode === "M6.8e socket") {
      const key = { executionId: execution.id,ref: logEvidence.resultRef };
      await f.db.collection("exec_evidence").updateOne(key,{ $unset: { awsProjection: "" } });
      await expect(host.store.content(execution.id,"result")).rejects.toMatchObject({ code: "not_found" });
      await f.db.collection("exec_evidence").updateOne(key,{ $set: { awsProjection: stored!.awsProjection } });
      await expect(host.store.content(execution.id,"result")).resolves.toMatchObject({ mode: report.mode });
    }
    expect(logsMs).toBeGreaterThan(0);
    expect(logsMs).toBeLessThan(5000);
    expect(observations.find(item => item.operation === "logs")).toMatchObject({
      cache: { hit: 2,miss: 1 },sdkRequests: 3,protectedReads: 5,outcome: "completed"
    });
    expect(observations.filter(item => item.operation === "metrics")).toMatchObject([
      { protectedReads: 3,sdkRequests: 4,stsAssume: 1,cache: { miss: 1 },outcome: "completed" },
      { protectedReads: 2,sdkRequests: 4,stsAssume: 0,cache: { hit: 1 },outcome: "completed" }
    ]);
    expect(observations.reduce((totals,item) => ({
      sdkRequests: totals.sdkRequests + item.sdkRequests,stsAssume: totals.stsAssume + item.stsAssume,
      protectedReads: totals.protectedReads + item.protectedReads,authorityChecks: totals.authorityChecks + item.authorityChecks
    }),{ sdkRequests: 0,stsAssume: 0,protectedReads: 0,authorityChecks: 0 }))
      .toEqual({ sdkRequests: 13,stsAssume: 4,protectedReads: 16,authorityChecks: 80 });
    if (process.env.M68D_BENCHMARK === "1") console.info({ provider: testProvider,graphMs: performance.now() - started,logsMs,
      payloadBytes: Buffer.byteLength(JSON.stringify(report)),requests: observations });
    await f.other.setup.restrictWorkspace(f.actor,f.initial.id,{ workspaceId: f.actor.workspaceId,expectedShareRevision: 1,resources: [] });
    await expect(host.store.content(execution.id,"result")).rejects.toThrow();
  } finally {
    if (listener) await new Promise<void>(resolve => listener!.close(() => resolve()));
    await f.close();
  }
},120_000);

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

it("checks warm custody through both providers, clears denied sessions and blocks an already dispatched result after material loss",async () => {
  const f = await installation();
  try {
    const selected = await activateFixture(f), reader = vi.fn(f.primary.storage.reader);
    const fixture = vi.fn(async (): Promise<string> => f.request.providerResourceId);
    const worker = new AwsCredentialActionWorker(clock,ids,f.config,f.primary.lifecycle,{ reader },f.fixture.transport,fixture);
    await expect(invoke(f,worker)).resolves.toMatchObject({ status: "verified" });
    expect(reader).toHaveBeenCalledTimes(3);
    await expect(invoke(f,worker)).resolves.toMatchObject({ status: "verified" });
    expect([reader.mock.calls.length,f.fixture.inputs.length]).toEqual([5,1]);

    reader.mockImplementationOnce(async () => {
      const actual = await f.primary.storage.reader();
      return { ...actual,readExact: async () => ({ authentication: "managed-role",externalId: "f".repeat(64) }) };
    });
    await expect(invoke(f,worker)).rejects.toThrow("access-denied");
    expect(fixture).toHaveBeenCalledTimes(2);

    reader.mockRejectedValueOnce(new SecretFailure("unavailable"));
    await expect(invoke(f,worker)).rejects.toThrow("unavailable");
    expect(f.fixture.inputs).toHaveLength(1);
    await expect(invoke(f,worker)).resolves.toMatchObject({ status: "verified" });
    expect(f.fixture.inputs).toHaveLength(2);
    reader.mockRejectedValueOnce(new SecretFailure("unavailable"));
    await expect(invoke(f,worker)).rejects.toThrow("unavailable");
    expect(fixture).toHaveBeenCalledTimes(3);
    await expect(invoke(f,worker)).resolves.toMatchObject({ status: "verified" });
    expect(f.fixture.inputs).toHaveLength(3);

    if (testProvider === "mongodb") {
      const exact = { ...selected.reference,deployment: "test" };
      const material = await f.db.collection("secret_material").findOne(exact);
      if (!material) throw Error("missing synthetic envelope");
      const retirement = f.other.storage.retirement();
      try { await retirement.retire(selected.reference); } finally { retirement.close(); }
      await expect(invoke(f,worker)).rejects.toBeInstanceOf(SecretFailure);
      await f.db.collection("secret_material").replaceOne(exact,material);
      await invoke(f,worker);
    }
    const ready = { dispatches: fixture.mock.calls.length,assumptions: f.fixture.inputs.length };
    const operation = { credentialId: selected.reference.credentialId,operationId: selected.aws?.operationId };
    const proof = selected.aws?.proof;
    expect(proof).toMatch(/^[a-f0-9]{64}$/u);
    await f.peer.db.collection("connector_credential_operations").updateOne(operation,{ $set: { proof: "f".repeat(64) } });
    await expect(invoke(f,worker)).rejects.toThrow("access-denied");
    await f.peer.db.collection("connector_credential_operations").updateOne(operation,{ $set: { proof } });
    const pins = f.peer.db.collection<{ _id: string; store: string }>("schema_control");
    const storagePin = { _id: "credential-storage" },originalPin = await pins.findOne(storagePin);
    await pins.updateOne(storagePin,{ $set: { store: selected.reference.store === "mongodb" ? "secrets-manager" : "mongodb" } },{ upsert: true });
    await expect(invoke(f,worker)).rejects.toThrow("access-denied");
    if (originalPin) await pins.replaceOne(storagePin,originalPin);
    else await pins.deleteOne(storagePin);

    const arrived = deferred<void>(), resume = deferred<string>();
    fixture.mockImplementationOnce(() => { arrived.resolve(); return resume.promise; });
    const pending = invoke(f,worker);
    const denied = expect(pending).rejects.toBeInstanceOf(SecretFailure);
    await arrived.promise;
    if (testProvider === "mongodb") {
      // Deliberately bypass lifecycle in this disposable database. Active metadata and revision survive.
      await f.peer.db.collection("secret_material").deleteOne({ ...selected.reference,deployment: "test" });
    } else {
      const retirement = f.other.storage.retirement();
      try { await retirement.scheduleDeletion(selected.reference); } finally { retirement.close(); }
    }
    resume.resolve(f.request.providerResourceId);
    await denied;
    await expect(invoke(f,worker)).rejects.toBeInstanceOf(SecretFailure);
    expect(fixture).toHaveBeenCalledTimes(ready.dispatches+1);
    expect(f.fixture.inputs).toHaveLength(ready.assumptions);
    expect(await f.db.collection("connector_credentials").findOne({ credentialId: selected.reference.credentialId }))
      .toMatchObject({ revision: 1,revokedAt: null });
  } finally { await f.close(); }
},70_000);

it.runIf(testProvider === "mongodb")("denies a warm session when its vault key is withdrawn or its deployment changes",async () => {
  const f = await installation();
  try {
    const selected = await activateFixture(f);
    const read = vi.fn(f.primary.storage.reader);
    const fixture = vi.fn(async () => f.request.providerResourceId);
    const worker = new AwsCredentialActionWorker(clock,ids,f.config,f.primary.lifecycle,{ reader: read },f.fixture.transport,fixture);
    await invoke(f,worker);
    read.mockImplementationOnce(async () => ({ ...mongoResolution(f.db,"other-deployment",
      keyring("fixture-v1",new Map([["fixture-v1",Buffer.alloc(32,7)]]))),close() {} }));
    await expect(invoke(f,worker)).rejects.toThrow("invalid-configuration");
    expect(fixture).toHaveBeenCalledTimes(1);
    await invoke(f,worker);
    const old = await f.db.collection("secret_material").findOne({ ...selected.reference,deployment: "test" });
    expect(old).not.toBeNull();
    // The canonical key operator refuses to retire a key with live dependencies. Simulate an unsupported withdrawal.
    const vault = f.peer.db.collection("secret_vault");
    const config = await vault.findOne({ deployment: "test" });
    if (!config) throw Error("missing synthetic vault");
    const oldKey = config.keys[0];
    await vault.updateOne({ _id: config._id },{ $set: { keys: [
      { ...oldKey,state: "retired" },{ ...oldKey,id: "replacement-kek",state: "active" }
    ] } });
    await expect(invoke(f,worker)).rejects.toBeInstanceOf(SecretFailure);
    expect(fixture).toHaveBeenCalledTimes(2);
    expect(f.fixture.inputs).toHaveLength(2);
  } finally { await f.close(); }
},45_000);

it("reconciles exact current projection, share, activated and desired tuples independently",async () => {
  const f = await installation();
  try {
    const { request,actor,primary,initial } = f, id = initial.id;
    const selected = await activateFixture(f);
    const { workspaceId,organisationId } = actor;
    const shares = f.db.collection("connector_shares"), projections = f.db.collection("connector_activations");
    const filter = { organisationId,workspaceId,connectorId: id }, projectionFilter = { organisationId,workspaceId,id };
    const share = await shares.findOne(filter), projection = await projections.findOne(projectionFilter);
    if (!share || !projection) throw Error("missing enrollment");
    const east = selected.aws?.targets.find(t => t.region === "us-east-1" && t.capability === request.capability);
    if (!east) throw Error("missing east test target");
    const read = (target: ConnectorTarget) => primary.lifecycle.active(actor,f.binding,{ ...f.use,...target });

    await expect(read(request)).resolves.toMatchObject({ revision: 1 });
    for (const targets of [[east],[{ ...request,region: "us-east-1" }],[{ ...request,capability: "lambda:inventory" }],[]]) {
      await shares.updateOne(filter,{ $set: { targets } });
      await expect(read(request)).rejects.toThrow();
    }
    await shares.updateOne(filter,{ $unset: { targets: "" } });
    await expect(read(request)).rejects.toThrow();
    await shares.updateOne(filter,{ $set: { targets: [request,east] } });
    await expect(read(request)).resolves.toMatchObject({ revision: 1 });
    await expect(read(east)).rejects.toThrow(); // Broader share and installation still need the local projection.
    const eastMember = { member: { ...projection.resources[0].member,providerResourceId: east.providerResourceId,region: east.region },
      capabilities: [east.capability] };
    await projections.updateOne(projectionFilter,{ $set: { resources: [...projection.resources,eastMember] } });
    await shares.updateOne(filter,{ $set: { targets: [request] } });
    await expect(read(east)).rejects.toThrow(); // Stale projection cannot replace a narrower share.
    await shares.updateOne(filter,{ $set: { targets: [request,east] } });
    await expect(read(east)).resolves.toMatchObject({ revision: 1 });
    const opFilter = { "command.connectorId": id };
    const operations = f.db.collection("connector_credential_operations");
    await operations.updateOne(opFilter,{ $set: { targets: [request] } });
    await expect(read(east)).rejects.toThrow(); // Current projection and share cannot replace verified active coverage.
    await expect(read(request)).resolves.toMatchObject({ revision: 1 });
    await shares.updateOne(filter,{ $set: { status: "revoked" } });
    await expect(read(request)).rejects.toThrow();
    await shares.updateOne(filter,{ $set: { status: "active",workspaceId: "other-workspace" } });
    await expect(read(request)).rejects.toThrow();
    await shares.updateOne({ ...filter,workspaceId: "other-workspace" },{ $set: { workspaceId,organisationId: "other-organisation" } });
    await expect(read(request)).rejects.toThrow();
  } finally { await f.close(); }
},45_000);

it.each(["before issue","material read","workload acquisition","STS issuance","warm dispatch","disclosure"])(
  "fences a workspace-only revision change at %s and gives restored authority a fresh cache entry",async phase => {
    const f = await installation();
    try {
      await activateFixture(f);
      const reached = deferred<void>(), resume = deferred<void>();
      async function hold() { reached.resolve(); await resume.promise; }
      const reader = vi.fn(f.primary.storage.reader), workload = vi.spyOn(f.fixture.transport,"workload");
      const assume = vi.spyOn(f.fixture.transport,"assume"), dispatch = vi.fn(async () => f.request.providerResourceId);
      const worker = new AwsCredentialActionWorker(clock,ids,f.config,f.primary.lifecycle,{ reader },f.fixture.transport,dispatch);
      if (phase.startsWith("warm") || phase === "disclosure") await invoke(f,worker);
      const { input,gateway } = await admit(f);
      if (phase === "before issue") {
        const action = gateway.credentialAction.bind(gateway);
        vi.spyOn(gateway,"credentialAction").mockImplementationOnce((...args) => {
          const port = action(...args);
          return { ...port,async current(...request) {
            if (request[1] === "issue") await hold();
            return port.current(...request);
          } };
        });
      } else if (phase === "material read") {
        reader.mockImplementationOnce(async () => {
          const opened = await f.primary.storage.reader();
          return { ...opened,async readExact(...args) { await hold(); return opened.readExact(...args); } };
        });
      } else if (phase === "workload acquisition") {
        workload.mockImplementationOnce(async () => { await hold(); return f.fixture.source; });
      } else if (phase === "STS issuance") {
        const original = f.fixture.transport.assume.bind(f.fixture.transport);
        assume.mockImplementationOnce(async (...args) => { const result = await original(...args); await hold(); return result; });
      } else if (phase === "warm dispatch") {
        dispatch.mockImplementationOnce(async () => { await hold(); return f.request.providerResourceId; });
      } else {
        reader.mockImplementationOnce(f.primary.storage.reader).mockImplementationOnce(async () => {
          const opened = await f.primary.storage.reader();
          return { ...opened,async readExact(...args) { const material = await opened.readExact(...args); await hold(); return material; } };
        });
      }
      const denied = expect(worker.execute(input,gateway)).rejects.toThrow("access-denied");
      try {
        await reached.promise;
        const { organisationId,workspaceId } = f.actor;
        const prior = await f.db.collection("workspace_modes").findOne({ organisationId,workspaceId });
        // Only the canonical workspace-authority counter changes. A renewed permission check still allows the actor.
        await f.peer.transaction("restore-workspace-authority",async tx => {
          const result = await tx.collection("workspace_modes").updateOne({ organisationId,workspaceId,authorityRevision: prior?.authorityRevision },
            { $inc: { authorityRevision: 2 } });
          expect(result.modifiedCount).toBe(1);
        });
        expect(await f.db.collection("workspace_modes").findOne({ organisationId,workspaceId })).toMatchObject({
          authorityRevision: prior!.authorityRevision+2,dependencyRevision: prior!.dependencyRevision });
      } finally { resume.resolve(); }
      await denied;
      if (phase === "before issue") expect(await f.db.collection("exec_attempts").findOne({ "value.attemptId": input.receipt.attemptId }))
        .toMatchObject({ issuedAt: null });
      const previous = f.fixture.inputs.length;
      await expect(invoke(f,worker)).resolves.toMatchObject({ status: "verified" });
      expect(f.fixture.inputs.length).toBe(previous+1);
    } finally { await f.close(); }
  },60_000
);

it.each(["STS issuance","warm provider request"])("denies a share restriction during %s across workers",async stage => {
  const f = await installation();
  try {
    await activateFixture(f);
    const reached = deferred<void>(), resume = deferred<void>();
    const dispatch = vi.fn(async () => f.request.providerResourceId);
    const worker = new AwsCredentialActionWorker(clock,ids,f.config,f.primary.lifecycle,f.primary.storage,f.fixture.transport,dispatch);
    if (stage === "warm provider request") {
      await invoke(f,worker);
      dispatch.mockImplementationOnce(async () => { reached.resolve(); await resume.promise; return f.request.providerResourceId; });
    } else {
      const assume = f.fixture.transport.assume.bind(f.fixture.transport);
      vi.spyOn(f.fixture.transport,"assume").mockImplementationOnce(async (...args) => {
        const result = await assume(...args);
        reached.resolve();
        await resume.promise;
        return result;
      });
    }
    const denied = expect(invoke(f,worker)).rejects.toThrow("access-denied");
    try {
      await reached.promise;
      await f.other.setup.restrictWorkspace(f.actor,f.initial.id,{ workspaceId: f.actor.workspaceId,expectedShareRevision: 1,resources: [] });
    } finally { resume.resolve(); }
    await denied;
    await expect(invoke(f,worker)).rejects.toThrow("access-denied");
    expect(dispatch).toHaveBeenCalledTimes(stage === "warm provider request" ? 2 : 0);
    expect(f.fixture.inputs).toHaveLength(1);
  } finally { await f.close(); }
},45_000);

it("rejects a membership removed and restored through canonical IAM during a warm provider call",async () => {
  const f = await installation();
  try {
    await activateFixture(f);
    const hold = deferred<void>(), resume = deferred<void>();
    const dispatch = vi.fn(async () => f.request.providerResourceId);
    const worker = new AwsCredentialActionWorker(clock,ids,f.config,f.primary.lifecycle,f.primary.storage,f.fixture.transport,dispatch);
    await invoke(f,worker);
    dispatch.mockImplementationOnce(async () => { hold.resolve(); await resume.promise; return f.request.providerResourceId; });
    const denied = expect(invoke(f,worker)).rejects.toThrow("access-denied");
    try {
      await hold.promise;
      const { workspaceId,organisationId } = f.actor;
      const mutate = <T>(work: (iam: IamPlatform,state: IamState) => Promise<T>) =>
        f.peer.transaction("restore-actor-membership",tx => {
          const state = new IamState(tx,organisationId);
          return work(new IamPlatform(state),state);
        });
      const membership = await mutate(async iam => iam.memberships.findByWorkspaceAndUser(workspaceId,f.actor.principalId));
      if (!membership) throw Error("missing membership");
      const audit = (action: string) => ({ id: ids.next(),organisationId,workspaceId,actorId: f.second.principalId,
        requestId: ids.next(),resourceType: "membership",resourceId: membership.id,action,outcome: "success" as const,
        timestamp: clock.now().toISOString(),metadata: {} });
      expect(await mutate(async (iam,state) => iam.removeMember(workspaceId,membership.id,clock.now(),audit("membership:remove"),await state.revision())))
        .toBe("updated");
      expect(await mutate(async (iam,state) => iam.addMember(membership,null,[audit("membership:add")],await state.revision()))).toBe("created");
    } finally { resume.resolve(); }
    await denied;
    await expect(invoke(f,worker)).resolves.toMatchObject({ status: "verified" });
    expect(f.fixture.inputs).toHaveLength(2);
  } finally { await f.close(); }
},50_000);

it.runIf(process.env.M68C_REVIEW_BENCHMARK === "1")("measures protected fixture custody overhead",async () => {
  const f = await installation();
  try {
    await activateFixture(f);
    let reads = 0, authorityChecks = 0;
    let authorityQueue = Promise.resolve();
    const storage = { reader: async () => {
      const reader = await f.primary.storage.reader();
      return { ...reader,async readExact(...args: Parameters<typeof reader.readExact>) {
        reads++;
        return reader.readExact(...args);
      } };
    } };
    const worker = () => new AwsCredentialActionWorker(clock,ids,f.config,f.primary.lifecycle,storage,f.fixture.transport,
      async () => f.request.providerResourceId);
    async function prepare(issued?: () => void) {
      const { input,gateway } = await admit(f);
      const action = gateway.credentialAction.bind(gateway);
      vi.spyOn(gateway,"credentialAction").mockImplementationOnce((...args) => {
        const port = action(...args);
        return { ...port,current(...request) {
          // Keep measured cache overlap independent of MongoDB write contention on the shared IAM fence.
          const pending = authorityQueue.then(async () => {
            authorityChecks++;
            const result = await port.current(...request);
            if (request[1] === "issue") issued?.();
            return result;
          });
          authorityQueue = pending.then(() => {},() => {});
          return pending;
        } };
      });
      return (active: AwsCredentialActionWorker) => active.execute(input,gateway);
    }
    function meter() {
      const start = performance.now(), previousReads = reads,previousAuthority = authorityChecks,previousSts = f.fixture.inputs.length;
      return () => ({ milliseconds: Number((performance.now()-start).toFixed(2)),reads: reads-previousReads,
        authorityChecks: authorityChecks-previousAuthority,assumes: f.fixture.inputs.length-previousSts });
    }
    const warmed = worker();
    const first = await prepare(), coldEnd = meter();
    await first(warmed);
    const cold = coldEnd();
    const warm = [];
    for (let n=0;n<10;n++) {
      const action = await prepare(), end = meter();
      await action(warmed);
      warm.push(end());
    }

    const parallel = worker(), unhold = deferred<void>();
    const original = f.fixture.transport.assume.bind(f.fixture.transport);
    const assume = vi.spyOn(f.fixture.transport,"assume").mockImplementationOnce(async (...args) => {
      await unhold.promise;
      return original(...args);
    });
    const issued = Array.from({ length: 10 },() => deferred<void>());
    const actions = [];
    for (const barrier of issued) actions.push(await prepare(() => barrier.resolve()));
    const pending: Promise<unknown>[] = [];
    const groupEnd = meter();
    try {
      for (const [n,action] of actions.entries()) {
        const running = action(parallel);
        pending.push(running);
        await Promise.race([issued[n]!.promise,running]);
      }
    } finally {
      unhold.resolve();
      await Promise.allSettled(pending);
      assume.mockRestore();
    }
    await Promise.all(pending);
    const concurrent = groupEnd();
    expect(cold.assumes).toBe(1);
    expect(warm.every(action => action.assumes === 0)).toBe(true);
    expect(concurrent.assumes).toBe(1);
    console.log("M68C_CUSTODY_METRICS "+JSON.stringify({ provider: testProvider,cold,warm,concurrent }));
  } finally { await f.close(); }
},120_000);

it("M6.8d prepares new trust before withdrawal and denies publication under the obsolete credential version",async () => {
  const f = await installation();
  const { initial:{ id },actor,primary,other } = f;
  try {
    const longer = { ...f.selection,resources: [{ ...f.selection.resources[0]!,capabilities: ["lambda:configuration","lambda:inventory"] as const }] };
    await primary.setup.enrollWorkspace(actor,id,{ ...longer,resources: [{ ...longer.resources[0]!,capabilities: [...longer.resources[0]!.capabilities] }] });
    await primary.setup.activateEnrollment(actor,id);
    await primary.setup.restrictWorkspace(actor,id,{ workspaceId: actor.workspaceId,expectedShareRevision: 1,resources: f.selection.resources });
    const old = await primary.lifecycle.active(actor,f.binding,f.use);
    const worker = sdkFixture(f,{ configuration: async () => ({ $metadata: {},FunctionArn: f.request.providerResourceId,
      FunctionName: "checkout",Version: "$LATEST",MemorySize: 512,Timeout: 8 }) });
    const pending = await admit(f,{ operation: "configuration",worker });
    const { value,result,outcome } = await resultForPublication(pending);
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
    await expect(pending.gateway.publish(pending.claim.receipt,outcome,result)).rejects.toThrow();
    await expect(pending.unwired().settle(pending.claim.receipt,pending.claim.revision,outcome,value)).rejects.toMatchObject({ code: "conflict" });
    await expectUnpublished(f,pending.claim.receipt);
    const retirement = primary.storage.retirement();
    try { await expect(primary.setup.retireInstallation(actor,id,2,retirement)).resolves.toMatchObject({ status: "retirement-scheduled" }); }
    finally { retirement.close(); }
    expect(await f.db.collection("connector_credentials").findOne({ "binding.connectorId": id }))
      .toMatchObject({ activeVersion: null,cleanup: "scheduled",revision: 2 });
  } finally { await f.close(); }
},45_000);
