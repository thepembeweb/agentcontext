import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { applyMigrations, migrationStatus, MongoInfrastructure, validateRecords, type Diagnostic } from "@agentcontext/adapters-mongodb";
import { SecretFailure } from "@agentcontext/credential-management";
import { awsSetupInput, awsSetupService } from "./aws-setup-fixture";
import { clock, openChild, openFixture, testProvider, value } from "./fixture";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";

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
    const { setup } = await awsSetupService(f.runtime,storage => ({ ...storage,async writer() {
      const writer = await storage.writer();
      return { ...writer,async store(...args) { entered(); await release; await writer.store(...args); } };
    } }));
    const creating = setup.create(f.actor,awsSetupInput);
    await Promise.race([issued,creating.then(() => { throw new Error("Expected storage issue"); })]);
    try {
      const [pending] = (await setup.list(f.second,{})).items;
      expect(pending?.progress).toBe("preparing");
      await setup.change(f.second,pending!.id,{ operation: "disable",expectedRevision: pending!.setupRevision });
    } finally { resume(); }
    await expect(creating).resolves.toMatchObject({ status: "disabled" });
    expect(await f.db.collection("connector_credential_operations").findOne({})).toMatchObject({ state: "orphan" });
    expect(await f.db.collection("connector_credentials").findOne({})).toMatchObject({ activeVersion: null,cleanup: "due" });
  } finally { await f.close(); }
},15_000);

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

it("retains safe pending state during outage and preserves the populated 008 ledger and records on upgrade",async () => {
  const f = await openFixture();
  try {
    const service = await awsSetupService(f.runtime);
    const outage = await awsSetupService(f.runtime,storage => ({ ...storage,async writer() { throw new SecretFailure("unavailable"); } }));
    const writer = await service.storage.writer(), inspector = service.storage.inspector();
    try {
      await expect(service.lifecycle.submit(f.actor,f.binding,{ operationId: "prior-credential",connectorId: f.binding.connectorId,
        expectedRevision: 0,expiresAt: null },value(),writer,inspector)).resolves.toBe("stored");
    } finally { writer.close(); inspector.close(); }
    const registry = f.db.collection<{ _id: string; applied: unknown[]; revision: number }>("schema_control");
    const before = (await registry.findOne({ _id: "registry" }))!;
    await f.db.collection("aws_connector_setups").drop();
    await registry.updateOne({ _id: "registry" },{ $set: { applied: before.applied.slice(0,8),revision: before.revision-1 } });
    const collections = (await f.db.listCollections({ type: "collection" }).toArray()).map(c => c.name).filter(name => name !== "schema_control");
    const snapshots = await Promise.all(collections.map(name => f.db.collection(name).find().toArray()));
    await applyMigrations(f.runtime,clock);
    await applyMigrations(f.runtime,clock);
    expect((await migrationStatus(f.db))?.applied).toEqual(before.applied);
    expect(await Promise.all(collections.map(name => f.db.collection(name).find().toArray()))).toEqual(snapshots);

    const pending = await outage.setup.create(f.actor,{ ...awsSetupInput,operationId: randomUUID() });
    expect(pending.progress).toBe("storage_unavailable");
    await expect(outage.setup.template(f.actor,pending.id,pending.setupRevision)).rejects.toMatchObject({ code: "not_found" });
    await expect(service.setup.change(f.second,pending.id,{ operation: "resume",expectedRevision: pending.setupRevision })).resolves.toMatchObject({
      id: pending.id,createdBy: f.actor.principalId,progress: "template_ready" });
  } finally { await f.close(); }
},30_000);
