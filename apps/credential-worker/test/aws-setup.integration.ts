import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { applyMigrations, migrationStatus, MongoExecutionStore, MongoInfrastructure, validateRecords, verifyIndexes, type Diagnostic } from "@agentcontext/adapters-mongodb";
import { SecretFailure, type SecretRetirement } from "@agentcontext/credential-management";
import { awsSetupInput, awsSetupService } from "./aws-setup-fixture";
import { clock, openChild, openFixture, testProvider, value } from "./fixture";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { actor as executionActor } from "../../../packages/adapters-mongodb/test/fixtures";

const exec = promisify(execFile);

it("admits a single exact unverified installation under concurrency and keeps the External ID off ordinary surfaces",async () => {
  const f = await openFixture(), peer = await openChild(f.database);
  try {
    const { setup } = await awsSetupService(f.runtime);
    const { setup: other } = await awsSetupService(peer);
    const command = { ...awsSetupInput,enabledRegions: [...awsSetupInput.enabledRegions] };
    const first = setup.create(f.actor,command);
    const second = other.create(f.second,{ ...awsSetupInput,operationId: "concurrent-duplicate" });
    command.accountId = "012345678999";
    command.operationId = "mutated";
    command.enabledRegions.splice(1);
    const outcomes = await Promise.allSettled([first,second]);
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
    const winner = outcomes.find(result => result.status === "fulfilled")!;
    const originalOperation = outcomes[0]?.status === "fulfilled" ? "initial-setup" : "concurrent-duplicate";
    const row = winner.value;
    expect(row).toMatchObject({ accountId: "000000000000",enabledRegions: ["af-south-1","us-east-1"],stackRegion: "eu-west-1",
      mode: "live",status: "pending_setup",progress: "template_ready",configurationRevision: 1,accessRevision: 1 });
    await expect(other.create(f.second,{ ...awsSetupInput,operationId: originalOperation,enabledRegions: ["af-south-1","us-east-1"] })).resolves.toEqual(row);
    await expect(other.create(f.second,{ ...awsSetupInput,operationId: originalOperation,accountId: "012345678901" })).rejects.toMatchObject({ code: "conflict" });
    await expect(setup.inspect({ ...f.actor,organisationId: "other-org" },row.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(setup.change(f.actor,row.id,{ operation: "acknowledge",expectedRevision: row.setupRevision })).rejects.toMatchObject({ code: "conflict" });
    const template = await setup.template(f.actor,row.id,row.setupRevision);
    const parameters = await other.parameters(f.second,row.id,row.setupRevision);
    expect(parameters).toMatchObject({ digest: template.digest,externalId: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    const acknowledged = await other.change(f.second,row.id,{ operation: "acknowledge",expectedRevision: row.setupRevision });
    expect(acknowledged).toMatchObject({ status: "pending_setup",progress: "awaiting_verification" });
    await expect(setup.parameters(f.actor,row.id,row.setupRevision)).rejects.toMatchObject({ code: "conflict" });

    const receipts = await f.db.collection("aws_connector_setups").find().toArray();
    const ops = await f.db.collection("connector_credential_operations").find().toArray();
    const versions = await f.db.collection("connector_credential_versions").find().toArray();
    const audits = await f.db.collection("audit_events").find().toArray();
    const active = await f.db.collection("connector_activations").countDocuments({ id: row.id });
    const shares = await f.db.collection("connector_shares").countDocuments({ connectorId: row.id });
    expect(receipts).toHaveLength(1);
    expect(ops).toHaveLength(1);
    expect(versions).toHaveLength(1);
    expect(ops[0]).toMatchObject({ state: "stored", targets: null,verifiedAt: null,original: { principalId: row.createdBy } });
    expect(versions[0]?.ref.store).toBe(testProvider === "mongodb" ? "mongodb" : "secrets-manager");
    expect(audits).toHaveLength(7);
    expect(active + shares).toBe(0);
    const plaintext = JSON.stringify([receipts,ops,versions,audits,row,acknowledged,template,
      await f.db.collection("secret_material").find().toArray()]).split(parameters.externalId).length-1;
    expect(plaintext).toBe(0);
    console.log(JSON.stringify({ provider: testProvider,managed: receipts.length,pending: 1,setupOperations: receipts.length,
      credentialOperations: ops.length,versions: versions.length,reference: versions[0]?.ref.store,configurationRevision: row.configurationRevision,
      templateVersion: row.templateVersion,audit: audits.length,duplicateRejections: 1,idempotentRecoveries: 1,active,shares,liveAwsRequests: 0,plaintext }));

    const revised = await setup.change(f.actor,row.id,{ operation: "configure",expectedRevision: acknowledged.setupRevision,
      settings: { name: "Updated",enabledRegions: ["af-south-1"],stackRegion: row.stackRegion,logFunctions: ["checkout"] } });
    expect(revised).toMatchObject({ progress: "template_ready",configurationRevision: 2,expectedRoleArn: row.expectedRoleArn,acknowledgedAt: null });
    await expect(setup.change(f.actor,row.id,{ operation: "configure",expectedRevision: revised.setupRevision,
      settings: { name: "Unexpected stack",enabledRegions: ["af-south-1"],stackRegion: "af-south-1",logFunctions: [] } })).rejects.toMatchObject({ code: "conflict" });
    const disabled = await setup.change(f.actor,row.id,{ operation: "disable",expectedRevision: revised.setupRevision });
    expect(disabled.status).toBe("disabled");
    await expect(setup.template(f.actor,row.id,disabled.setupRevision)).rejects.toMatchObject({ code: "not_found" });
    const replacement = await setup.create(f.actor,{ ...awsSetupInput,operationId: "replacement" });
    await setup.template(f.actor,replacement.id,replacement.setupRevision);
    const next = await setup.parameters(f.actor,replacement.id,replacement.setupRevision);
    expect(replacement.expectedRoleArn).not.toEqual(row.expectedRoleArn);
    expect(next.externalId).not.toEqual(parameters.externalId);
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
  } finally { await peer.close(); await f.close(); }
},30_000);

it.each(["before-admission","before-storage","after-storage","after-commit"])("recovers exact setup after process exit %s",async boundary => {
  const f = await openFixture();
  try {
    const child = fileURLToPath(new URL("./aws-setup-crash.ts",import.meta.url));
    await expect(exec(process.execPath,["--import","tsx",child,f.database,boundary])).rejects.toMatchObject({ code: 73 });
    const before = await f.db.collection("aws_connector_setups").findOne({ operationId: awsSetupInput.operationId });
    expect(!!before).toBe(boundary !== "before-admission");
    const { setup,storage } = await awsSetupService(f.runtime);
    if (boundary === "after-storage") {
      const inspector = storage.inspector();
      try { expect(await inspector.inspect(before?.ref)).toBe("present"); }
      finally { inspector.close(); }
    }
    const resumed = await setup.create(f.second,awsSetupInput);
    expect(resumed.progress).toBe("template_ready");
    if (before) expect(resumed.id).toBe(before.id);
    expect(await f.db.collection("aws_connector_setups").countDocuments()).toBe(1);
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
  } finally { await f.close(); }
},30_000);

it("blocks disclosure when management authority is revoked during the protected read",async () => {
  const f = await openFixture();
  try {
    const { setup } = await awsSetupService(f.runtime,storage => ({ ...storage,async reader() {
      const reader = await storage.reader();
      return { ...reader,async readExact(...args) {
        const material = await reader.readExact(...args);
        await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { revokedAt: clock.now().toISOString() } });
        return material;
      } };
    } }));
    const pending = await setup.create(f.actor,awsSetupInput);
    await setup.template(f.actor,pending.id,pending.setupRevision);
    await expect(setup.parameters(f.actor,pending.id,pending.setupRevision)).rejects.toMatchObject({ code: "not_found" });
    expect(await f.db.collection("audit_events").countDocuments({ action: "aws-setup:parameters-disclosed" })).toBe(0);
  } finally { await f.close(); }
},15_000);

it("recovers an admitted setup after an ambiguous MongoDB commit on a separate client",async () => {
  const f = await openFixture(), appName = `aws-setup-ack-${randomUUID()}`;
  const diagnostics: Diagnostic[] = [];
  const writer = await MongoInfrastructure.open({ ...testSettings(f.database),appName,retries: 0 },event => diagnostics.push(event));
  const admin = f.db.admin();
  try {
    const { setup } = await awsSetupService(writer);
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { failCommands: ["commitTransaction"],appName,
      writeConcernError: { code: 64,errmsg: "Controlled ambiguous setup acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
    const first = await Promise.allSettled([setup.create(f.actor,awsSetupInput)]);
    const outcome = first[0]!;
    expect(diagnostics).toContainEqual(expect.objectContaining({ operation: "aws-setup",result: "unknown_outcome",commitAttempts: 1 }));
    if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ code: "conflict" });
    const { setup: recovered } = await awsSetupService(f.runtime);
    const result = await recovered.create(f.second,awsSetupInput);
    expect(result.progress).toBe("template_ready");
    if (outcome.status === "fulfilled") expect(result).toEqual(outcome.value);
    expect(await f.db.collection("aws_connector_setups").countDocuments()).toBe(1);
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(1);
    expect(await f.db.collection("audit_events").countDocuments({ action: "aws-setup:admitted" })).toBe(1);
  } finally { await admin.command({ configureFailPoint: "failCommand",mode: "off" }); await writer.close(); await f.close(); }
},15_000);

it("settles storage after disablement as historical orphan evidence",async () => {
  const f = await openFixture();
  try {
    let entered!: () => void, resume!: () => void;
    const issued = new Promise<void>(resolve => { entered = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const { setup,recover } = await awsSetupService(f.runtime,storage => ({ ...storage,async writer() {
      const writer = await storage.writer();
      return { ...writer,async store(...args) { entered(); await release; await writer.store(...args); } };
    } }));
    const creating = setup.create(f.actor,awsSetupInput);
    await Promise.race([issued,creating.then(() => { throw new Error("Expected storage issue"); })]);
    const stop = async () => {
      const [pending] = (await setup.list(f.second,{})).items;
      expect(pending?.progress).toBe("preparing");
      const disabled = await setup.change(f.second,pending!.id,{ operation: "disable",expectedRevision: pending!.setupRevision });
      await expect(recover(f.second,disabled,"reconcile")).resolves.toMatchObject({ status: "unobserved" });
      await expect(recover(f.second,disabled,"cleanup",port => ({ ...port,async scheduleDeletion() { throw new Error("must await exact provider observation"); } })))
        .resolves.toMatchObject({ status: "unobserved" });
      return disabled;
    };
    const disabled = await stop().finally(resume);
    await expect(creating).resolves.toMatchObject({ status: "disabled" });
    expect(await f.db.collection("connector_credential_operations").findOne({})).toMatchObject({ state: "orphan" });
    expect(await f.db.collection("connector_credentials").findOne({})).toMatchObject({ activeVersion: null,cleanup: "due" });
    await expect(recover(f.second,disabled,"cleanup")).resolves.toMatchObject({ status: "retirement-scheduled" });
  } finally { await f.close(); }
},15_000);

it("recovers a lost initial write acknowledgement after disablement and preserves the replacement during cleanup retries",async () => {
  const f = await openFixture();
  try {
    const { setup,recover,storage,lifecycle } = await awsSetupService(f.runtime,ports => ({ ...ports,async writer() {
      const writer = await ports.writer();
      return { ...writer,async store(...args) { await writer.store(...args); throw new SecretFailure("unknown-outcome"); } };
    } }));
    const initial = await setup.create(f.actor,awsSetupInput);
    expect(initial.progress).toBe("storage_unavailable");
    await expect(recover(f.second,initial,"inspect")).rejects.toMatchObject({ code: "not_found" });
    const disabled = await setup.change(f.actor,initial.id,{ operation: "disable",expectedRevision: initial.setupRevision });
    const { setup: normal } = await awsSetupService(f.runtime);
    const replacement = await normal.create(f.second,{ ...awsSetupInput,operationId: "replacement-after-loss" });
    const old = await f.db.collection("aws_connector_setups").findOne({ id: disabled.id });
    const successor = await f.db.collection("aws_connector_setups").findOne({ id: replacement.id });
    expect(old?.ref).not.toEqual(successor?.ref);
    const bindings = await f.db.collection("connector_credentials").findOne({ credentialId: old?.ref.credentialId });
    await expect(lifecycle.inspect({ ...f.second,workspaceId: f.second.organisationId },bindings?.binding,old?.command.operationId))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(recover(f.second,{ ...disabled,setupRevision: disabled.setupRevision-1 },"cleanup")).rejects.toMatchObject({ code: "conflict" });
    await expect(recover({ ...f.second,organisationId: "other-org" },disabled,"reconcile")).rejects.toMatchObject({ code: "not_found" });
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-member" } });
    for (const action of ["inspect","reconcile","cleanup"] as const) {
      await expect(recover(f.actor,disabled,action)).rejects.toMatchObject({ code: "not_found" });
    }
    await f.db.collection("iam_accounts").updateOne({ id: f.actor.principalId },{ $set: { organisationRole: "organisation-owner" } });
    await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { expiresAt: clock.now().toISOString() } });
    await expect(recover(f.actor,disabled,"reconcile")).rejects.toMatchObject({ code: "not_found" });
    await f.db.collection("iam_memberships").deleteOne({ userId: f.second.principalId });

    await expect(recover(f.second,disabled,"inspect")).resolves.toMatchObject({ status: "unobserved",storageProvider: testProvider });
    await expect(recover(f.second,disabled,"reconcile")).resolves.toMatchObject({ status: "retirement-due" });
    const history = await f.db.collection("connector_credential_operations").findOne({ operationId: old?.command.operationId });
    expect(history).toMatchObject({ state: "orphan",ref: old?.ref,original: { principalId: f.actor.principalId },
      recoveredBy: { principalId: f.second.principalId },verifiedAt: null,targets: null });
    const failBefore = (port: SecretRetirement) => ({ ...port,
      async scheduleDeletion() { throw new SecretFailure("unavailable"); } });
    await expect(recover(f.second,disabled,"cleanup",failBefore)).rejects.toMatchObject({ code: "unavailable" });
    await expect(recover(f.second,disabled,"cleanup",port => ({ ...port,async scheduleDeletion(ref) {
      expect(ref).toEqual(old?.ref);
      await port.scheduleDeletion(ref);
      throw new SecretFailure("unknown-outcome");
    } }))).rejects.toMatchObject({ code: "unknown-outcome" });
    await expect(recover(f.second,disabled,"inspect")).resolves.toMatchObject({ status: "retirement-due" });
    await expect(recover(f.second,disabled,"cleanup")).resolves.toMatchObject({ status: "retirement-scheduled" });
    await expect(recover(f.second,disabled,"cleanup",failBefore)).resolves.toMatchObject({ status: "retirement-scheduled" });
    expect(await f.db.collection("connector_credential_operations").findOne({ operationId: old?.command.operationId })).toEqual(history);
    expect(await f.db.collection("audit_events").countDocuments({ action: "credential:cleanup-scheduled",workspaceId: null })).toBe(1);
    const reader = await storage.reader();
    try {
      await expect(reader.readExact(old!.ref,"managed-role")).rejects.toBeInstanceOf(SecretFailure);
      await expect(reader.readExact(successor!.ref,"managed-role")).resolves.toMatchObject({ authentication: "managed-role" });
    } finally { reader.close(); }
    expect(await f.db.collection("connector_activations").countDocuments({ id: { $in: [disabled.id,replacement.id] } })).toBe(0);
    expect(await f.db.collection("connector_shares").countDocuments({ connectorId: { $in: [disabled.id,replacement.id] } })).toBe(0);
    expect(await f.db.collection("connector_credentials").countDocuments({ activeVersion: { $ne: null } })).toBe(0);
    if (testProvider === "mongodb") {
      expect(await f.db.collection("secret_material").findOne(old!.ref)).toMatchObject({ retired: true,removed: true });
    }
  } finally { await f.close(); }
},30_000);

it("uses the workspace-free stdin operator before admission and after successful storage",async () => {
  const f = await openFixture();
  try {
    const { setup } = await awsSetupService(f.runtime,ports => ({ ...ports,async writer() { throw new SecretFailure("unavailable"); } }));
    const initial = await setup.create(f.actor,awsSetupInput);
    const disabled = await setup.change(f.actor,initial.id,{ operation: "disable",expectedRevision: initial.setupRevision });
    await f.db.collection("iam_memberships").deleteMany({});
    const forbidden = [f.sessionToken,f.csrfToken];
    async function command(action: string,row: typeof disabled) {
      const child = spawn(process.execPath,["--import","tsx",fileURLToPath(new URL("../src/operator.ts",import.meta.url))],{
        stdio: ["pipe","pipe","pipe"],windowsHide: true,env: { ...process.env,MONGODB_DATABASE: f.database,
          MONGODB_URI: "mongodb://127.0.0.1:27171/?replicaSet=acrs&directConnection=true",CREDENTIAL_PROVIDER_MODE: "local-test",
          CREDENTIAL_NAMESPACE: "test",SECRET_MANAGEMENT_PROVIDER: testProvider,CREDENTIAL_REGION: "us-east-1",CREDENTIAL_AWS_ACCOUNT: "123456789012",
          CREDENTIAL_RECEIPT_KEY: createHash("sha256").update(`offline-setup-test/${f.database}`).digest("hex") } });
      let stdout = "", stderr = "";
      child.stdout.on("data",chunk => { stdout += chunk.toString(); });
      child.stderr.on("data",chunk => { stderr += chunk.toString(); });
      const closed = once(child,"close");
      child.stdin.end(JSON.stringify({ action,organisationId: f.actor.organisationId,connectorId: row.id,
        expectedSetupRevision: row.setupRevision,sessionToken: f.sessionToken,csrfToken: f.csrfToken }));
      const [code] = await closed;
      expect(forbidden.some(secret => (stdout+stderr).includes(secret))).toBe(false);
      expect(code,stderr).toBe(0);
      return JSON.parse(stdout);
    }
    expect(await command("aws-setup-cleanup",disabled)).toEqual({ connectorId: disabled.id,setupRevision: disabled.setupRevision,
      storageProvider: testProvider,status: "not-admitted" });
    expect(await f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
    expect(await f.db.collection("connector_credential_versions").countDocuments()).toBe(0);

    const { setup: normal } = await awsSetupService(f.runtime);
    const stored = await normal.create(f.actor,{ ...awsSetupInput,operationId: "stored-after-abandonment" });
    await normal.template(f.actor,stored.id,stored.setupRevision);
    forbidden.push((await normal.parameters(f.actor,stored.id,stored.setupRevision)).externalId);
    const retired = await normal.change(f.actor,stored.id,{ operation: "disable",expectedRevision: stored.setupRevision });
    expect(await command("aws-setup-reconcile",retired)).toMatchObject({ status: "retirement-due" });
    expect(await command("aws-setup-cleanup",retired)).toMatchObject({ status: "retirement-scheduled" });
    expect(await f.db.collection("connector_credential_operations").findOne()).toMatchObject({ state: "stored",verifiedAt: null });
  } finally { await f.close(); }
},30_000);

it("preserves exact storage evidence when the creating administrator loses authority before settlement",async () => {
  const f = await openFixture();
  try {
    const { setup } = await awsSetupService(f.runtime,storage => ({ ...storage,async writer() {
      const writer = await storage.writer();
      return { ...writer,async store(...args) {
        await writer.store(...args);
        await f.db.collection("iam_sessions").updateOne({ id: f.actor.sessionId },{ $set: { revokedAt: clock.now().toISOString() } });
      } };
    } }));
    await expect(setup.create(f.actor,awsSetupInput)).rejects.toMatchObject({ code: "not_found" });
    const [pending] = (await setup.list(f.second,{})).items;
    expect(pending).toMatchObject({ progress: "preparing",createdBy: f.actor.principalId });
    expect(await f.db.collection("connector_credential_operations").findOne({})).toMatchObject({ state: "stored",verifiedAt: null });
    const recovered = await setup.change(f.second,pending!.id,{ operation: "resume",expectedRevision: pending!.setupRevision });
    expect(recovered).toMatchObject({ status: "pending_setup",progress: "template_ready",createdBy: f.actor.principalId });
    await expect(setup.template(f.actor,recovered.id,recovered.setupRevision)).rejects.toMatchObject({ code: "not_found" });
  } finally { await f.close(); }
},15_000);

it("applies 009 to populated 008, preserves the catalogue on interruption and rejects altered checksums",async () => {
  const f = await openFixture();
  const ddl = await MongoInfrastructure.open({ ...testSettings(f.database),appName: "ac-aws-009-ddl" });
  const admin = f.db.admin();
  try {
    const service = await awsSetupService(f.runtime);
    const outage = await awsSetupService(f.runtime,storage => ({ ...storage,async writer() { throw new SecretFailure("unavailable"); } }));
    const writer = await service.storage.writer(), inspector = service.storage.inspector();
    try {
      await expect(service.lifecycle.submit(f.actor,f.binding,{ operationId: "prior-credential",connectorId: f.binding.connectorId,
        expectedRevision: 0,expiresAt: null },value(),writer,inspector)).resolves.toBe("stored");
    } finally { writer.close(); inspector.close(); }
    const executions = new MongoExecutionStore(f.runtime,executionActor,1,{
      check: async () => ({ revision: 1,validUntil: clock.now().getTime()+60000,role: "owner" })
    },clock,{ next: prefix => prefix+"-aws-upgrade" });
    await expect(executions.create(executionFixture(),"accepted-008")).resolves.toBe("created");
    const registry = f.db.collection<{ _id: string; applied: {version: number; id: string; checksum: string}[]; revision: number }>("schema_control");
    const before = (await registry.findOne({ _id: "registry" }))!;
    const published = [
      ["001-workspace-migration-foundation","341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9"],
      ["002-durable-iam","604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa"],
      ["003-durable-execution-state","7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67"],
      ["004-durable-knowledge-workspace","e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9"],
      ["005-sqs-execution-workers","a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146"],
      ["006-production-retrieval","6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf"],
      ["007-secret-management-foundation","c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6"],
      ["008-mongodb-secret-provider","9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d"],
      ["009-aws-connector-setup","6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450"],
      ["010-durable-tasks-and-artifacts","1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee"],
      ["011-github-onboarding","7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc"]
    ];
    expect(before.applied.slice(0,11).map(({ id,checksum }) => [id,checksum])).toEqual(published);
    expect(before.applied.map(({ version }) => version)).toEqual([1,2,3,4,5,6,7,8,9,10,11,12,13,14]);
    await f.db.collection("aws_connector_setups").drop();
    const accepted = before.applied.slice(0,8);
    await registry.updateOne({ _id: "registry" },{ $set: { applied: accepted,revision: before.revision-(before.applied.length-accepted.length) } });
    const collections = (await f.db.listCollections({ type: "collection" }).toArray()).map(c => c.name).filter(name => name !== "schema_control");
    const snapshot = () => Promise.all(collections.map(name => f.db.collection(name).find().sort({ _id: 1 }).toArray()));
    const snapshots = await snapshot();
    await registry.updateOne({ _id: "registry" },{ $set: { "applied.7.checksum": "0".repeat(64) } });
    const corrupted = await registry.findOne({ _id: "registry" });
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "migration_failed" });
    expect(await registry.findOne({ _id: "registry" })).toEqual(corrupted);
    expect(await f.db.listCollections({ name: "aws_connector_setups" }).hasNext()).toBe(false);
    await registry.updateOne({ _id: "registry" },{ $set: { applied: accepted } });
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
      failCommands: ["createIndexes"],appName: "ac-aws-009-ddl",errorCode: 2 } });
    await expect(applyMigrations(ddl,clock)).rejects.toThrow();
    await expect(migrationStatus(f.db)).resolves.toMatchObject({ applied: accepted,outcome: "failed" });
    expect(await f.db.listCollections({ name: "aws_connector_setups" }).hasNext()).toBe(false);
    await applyMigrations(f.runtime,clock);
    const upgraded = await migrationStatus(f.db);
    await applyMigrations(f.runtime,clock);
    expect(upgraded?.applied).toEqual(before.applied);
    expect(await migrationStatus(f.db)).toEqual(upgraded);
    await expect(verifyIndexes(f.db)).resolves.toBeUndefined();
    expect(await snapshot()).toEqual(snapshots);
    expect(await f.db.collection("aws_connector_setups").countDocuments()).toBe(0);

    const pending = await outage.setup.create(f.actor,{ ...awsSetupInput,operationId: randomUUID() });
    expect(pending.progress).toBe("storage_unavailable");
    await expect(outage.setup.template(f.actor,pending.id,pending.setupRevision)).rejects.toMatchObject({ code: "not_found" });
    await expect(service.setup.change(f.second,pending.id,{ operation: "resume",expectedRevision: pending.setupRevision })).resolves.toMatchObject({
      id: pending.id,createdBy: f.actor.principalId,progress: "template_ready" });
  } finally { await admin.command({ configureFailPoint: "failCommand",mode: "off" }); await ddl.close(); await f.close(); }
},30_000);

it("enforces all three 009 unique indexes and detects malformed setup records through the repository codec",async () => {
  const f = await openFixture();
  try {
    const { setup } = await awsSetupService(f.runtime);
    const original = await setup.create(f.actor,awsSetupInput);
    const table = f.db.collection("aws_connector_setups");
    expect((await table.indexes()).filter(index => index.name !== "_id_")).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "aws_setup_identity",unique: true,key: { organisationId: 1,id: 1 } }),
      expect.objectContaining({ name: "aws_setup_operation",unique: true,key: { organisationId: 1,operationId: 1 } }),
      expect.objectContaining({ name: "aws_setup_account_profile",unique: true,key: { organisationId: 1,uniquenessKey: 1 } })
    ]));
    const { _id,...row } = (await table.findOne({ id: original.id }))!;
    const distinct = { ...row,id: "another-installation",operationId: "another-operation",uniquenessKey: "another-scope" };
    for (const field of ["id","operationId","uniquenessKey"] as const) {
      await expect(table.insertOne({ ...distinct,[field]: row[field] })).rejects.toMatchObject({ code: 11000,keyPattern: { organisationId: 1,[field]: 1 } });
    }
    await table.updateOne({ _id },{ $set: { "data.accountId": "invalid", "data.externalId": "synthetic-forbidden-field" } });
    await expect(validateRecords(f.db)).rejects.toMatchObject({ code: "invalid_record" });
    await expect(setup.inspect(f.actor,original.id)).rejects.toMatchObject({ code: "invalid_record" });
    await table.updateOne({ _id },{ $set: { data: row.data } });
    await expect(validateRecords(f.db)).resolves.toBeUndefined();
  } finally { await f.close(); }
},15_000);
