import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { applyMigrations, fingerprint, migrationStatus, MongoExecutionStore, MongoInfrastructure, MongoTaskNotifications,
  MongoTriggers, reconcileTaskSchedules, retireTaskSchedules, validateRecords, verifyFoundation, verifyIndexes } from "@agentcontext/adapters-mongodb";
import { configureVault, loadKeyring } from "@agentcontext/adapters-mongodb/secrets";
import { testDatabase, testSettings } from "../../../packages/adapters-mongodb/test/database";
import { actor as executionActor, timestamp } from "../../../packages/adapters-mongodb/test/fixtures";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { taskRepositoryConformance, notificationConformance } from "../../../packages/adapters-mongodb/test/task-conformance";
import { owner } from "../../../packages/adapters-mongodb/test/task-fixture";
import { decode } from "../../../packages/adapters-mongodb/src/schema";
import { mountSettings } from "../src/provider";
import { clock, seedCredentialActors, testProvider } from "./fixture";
import { awsSetupInput, awsSetupService } from "./aws-setup-fixture";

const accepted = "4702dc7735c19af1d1bfa9049b7c81884441e71f";
const root = fileURLToPath(new URL("../../../",import.meta.url));
async function installAcceptedRegistry(database: string) {
  const settings = testSettings(database);
  const cache = join(root,"packages","adapters-mongodb",".agentcontext");
  await mkdir(cache,{ recursive: true });
  const directory = await mkdtemp(join(cache,"accepted-010-"));
  try {
    const archive = join(directory,"baseline.tar");
    execFileSync("git",["archive","--format=tar","-o",archive,accepted,"packages/adapters-mongodb/src"],{ cwd: root });
    execFileSync("tar",["-xf",archive,"-C",directory]);
    const src = join(directory,"packages","adapters-mongodb","src");
    // Run the accepted operator code in its own module graph. The fixture database starts empty.
    const init = `
      import { MongoInfrastructure } from ${JSON.stringify(pathToFileURL(join(src,"connection.ts")).href)};
      import { applyMigrations } from ${JSON.stringify(pathToFileURL(join(src,"migrations.ts")).href)};
      const runtime = await MongoInfrastructure.open(JSON.parse(process.argv[1]));
      try { await applyMigrations(runtime,{ now: () => new Date(process.argv[2]) }); }
      finally { await runtime.close(); }`;
    execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",init,JSON.stringify(settings),timestamp],{ cwd: root });
  } finally { await rm(directory,{ recursive: true,force: true }); }
}

it("upgrades a populated database created by the accepted 010 operator after interrupted 011 DDL",async () => {
  const f = await testDatabase(false), ddl = await MongoInfrastructure.open({ ...testSettings(f.database),appName: "ac-github-upgrade" });
  try {
    await installAcceptedRegistry(f.database);
    const before = (await migrationStatus(f.db))!;
    expect(before.applied).toHaveLength(10);
    expect(before.applied[9]).toMatchObject({ id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" });
    if (testProvider === "mongodb") {
      const keys = await loadKeyring(mountSettings(process.env));
      await configureVault(f.runtime,"test",keys,clock,"initialize",keys.active);
    }
    const { actor } = await seedCredentialActors(f.runtime,owner.organisationId);
    const { setup } = await awsSetupService(f.runtime);
    expect((await setup.create(actor,awsSetupInput)).status).toBe("pending_setup");
    const execution = new MongoExecutionStore(f.runtime,executionActor,1,{
      check: async () => ({ revision: 1,validUntil: clock.now().getTime()+60000,role: "owner" })
    },clock,{ next: prefix => prefix+"-011-upgrade" });
    expect(await execution.create(executionFixture(),"accepted-010")).toBe("created");
    await taskRepositoryConformance(op => f.runtime.transaction("fixture-task",async tx => op(await MongoTriggers.open(tx,owner))));
    await notificationConformance(op => f.runtime.transaction("fixture-notification",async tx =>
      op(await MongoTaskNotifications.open(tx,owner,{ now: () => clock.now().getTime(),elapsed: () => 0 }))));
    const later = { now: () => new Date(clock.now().getTime()+60001) };
    await reconcileTaskSchedules(f.runtime,{ reconcile: async row => ({ revision: row.revision,state: row.state }) },later);
    expect(await retireTaskSchedules(f.runtime,owner,later,{ retentionMs: 60000,limit: 8,status: "completed",dryRun: false }))
      .toMatchObject({ compacted: 1 });
    const source = { kind: "lambda-investigation",executionId: "execution-1" } as const;
    const id = "artifact-"+fingerprint([owner,source]), digest = fingerprint("fixture report");
    const provenance = { source,principalId: owner.ownerId,agentProfileId: "agent",agentProfileVersionId: "v1",
      graph: { id: "graph-investigator",version: 2 },compositionDigest: fingerprint("composition"),evidence: [],authorities: [],citations: [] };
    await f.db.collection("task_artifacts").insertOne(decode("task_artifacts",{ ...owner,id,schemaVersion: 1,
      value: { ...owner,id,kind: source.kind,title: "Report",latestVersion: 1,revision: 1,status: "active",createdAt: timestamp,updatedAt: timestamp },
      versions: [{ artifactId: id,version: 1,parentVersion: null,createdBy: owner.ownerId,createdAt: timestamp,schema: source.kind,
        schemaVersion: 1,digest,size: 14,mode: "simulated-graph",completeness: "complete",storageRef: id+"/1",source,provenance,
        fingerprint: fingerprint([id,digest,provenance]) }] }));
    const names = (await f.db.listCollections({ type: "collection" }).toArray()).map(c => c.name).filter(n => n !== "schema_control");
    const snapshot = () => Promise.all(names.map(async name => ({
      name, records: await f.db.collection(name).find().sort({ _id: 1 }).toArray(),indexes: await f.db.collection(name).indexes()
    })));
    const data = await snapshot();
    for (const name of ["aws_connector_setups","connector_credentials","connector_credential_versions","connector_credential_operations",
      "exec_records","audit_events","task_triggers","task_schedules","task_deliveries","task_messages","task_artifacts"]) {
      expect(data.find(c => c.name === name)?.records.length,name).toBeGreaterThan(0);
    }
    expect(await f.db.listCollections({ name: /^github_/u }).hasNext()).toBe(false);
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
      failCommands: ["createIndexes"],appName: "ac-github-upgrade",errorCode: 2 } });
    await expect(applyMigrations(ddl,clock)).rejects.toThrow();
    expect(await migrationStatus(f.db)).toMatchObject({ applied: before.applied,outcome: "failed" });
    expect(await f.db.listCollections({ name: /^github_/u }).hasNext()).toBe(false);
    await applyMigrations(f.runtime,clock);
    const after = await migrationStatus(f.db);
    expect(after?.applied).toEqual([...before.applied,expect.objectContaining({ version: 11,id: "011-github-onboarding",
      checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
    await applyMigrations(f.runtime,clock);
    await verifyFoundation(f.db);
    await validateRecords(f.db);
    expect(await migrationStatus(f.db)).toEqual(after);
    const upgraded = await snapshot();
    expect(upgraded.find(c => c.name === "task_deliveries")?.indexes.find(i => i.name === "due_task_delivery"))
      .toMatchObject({ name: "due_task_delivery",key: { dueAt: 1,id: 1 } });
    expect(upgraded.map(c => c.name === "task_deliveries" ?
      { ...c,indexes: c.indexes.filter(i => i.name !== "due_task_delivery") } : c)).toEqual(data);
    const coverage = f.db.collection("github_verified_coverage");
    await coverage.dropIndex("github_coverage_revision");
    await expect(verifyIndexes(f.db)).rejects.toMatchObject({ code: "incompatible_index" });
    await coverage.createIndex({ id: 1 },{ name: "github_coverage_revision",unique: true });
    await expect(verifyIndexes(f.db)).rejects.toMatchObject({ code: "incompatible_index" });
  } finally { await ddl.close(); await f.close(); }
},60_000);
