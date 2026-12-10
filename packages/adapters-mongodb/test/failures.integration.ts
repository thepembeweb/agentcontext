import { expect,it } from "vitest";
import { type Diagnostic, MongoInfrastructure } from "../src/connection";
import { applyMigrations,migrationStatus,verifyIndexes } from "../src/migrations";
import { databaseName,standaloneUri,testDatabase,testSettings } from "./database";
import { openRepositories } from "../src";
import { repositories,seed } from "./database";
import { actor,clock,review,tenant } from "./fixtures";

it("rejects a reachable standalone and closes a failed startup",async () => {
  const settings = testSettings(databaseName());
  await expect(MongoInfrastructure.open({ ...settings,uri: standaloneUri }))
    .rejects.toMatchObject({ code: "unsupported_topology" });
});

it("rejects incompatible named indexes with wrong key order, uniqueness, collation, partial filter or expiry",async () => {
  const f = await testDatabase();
  const collection = f.db.collection("audit_events"), name = "organisation_timeline";
  try {
    for (const [key,options] of [
      [{ timestamp: 1,organisationId: 1,id: 1 },{}],
      [{ organisationId: 1,timestamp: 1,id: 1 },{ unique: true }],
      [{ organisationId: 1,timestamp: 1,id: 1 },{ collation: { locale: "en" } }],
      [{ organisationId: 1,timestamp: 1,id: 1 },{ partialFilterExpression: { outcome: "success" } }],
      [{ timestamp: 1 },{ expireAfterSeconds: 60 }]
    ] as const) {
      await collection.dropIndex(name);
      await collection.createIndex(key,{ ...options,name });
      await expect(verifyIndexes(f.db)).rejects.toMatchObject({ code: "incompatible_index" });
    }
  } finally { await f.close(); }
});

it("retries the original commit without rerunning its body after an ambiguous driver response",async () => {
  const f = await testDatabase();
  const config = { ...testSettings(f.database),appName: "ac-commit-fault" };
  const events: Diagnostic[] = [];
  const other = await MongoInfrastructure.open(config,e => events.push(e));
  const admin = f.runtime.db.admin();
  try {
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },
      data: { failCommands: ["commitTransaction"],appName: config.appName,errorCode: 64,errorLabels: ["UnknownTransactionCommitResult"] } });
    let executions = 0;
    await other.transaction("test-commit",async tx => {
      executions++;
      await tx.collection("probe").insertOne({ marker: "original" });
    });
    expect(events.filter(e => e.operation === "test-commit")).toMatchObject([{ attempts: 1,bodyCalls: 1,commitAttempts: 2,result: "committed" }]);
    expect(executions).toBe(1);
    expect(await f.db.collection("probe").countDocuments({ marker: "original" })).toBe(1);
  } finally {
    await admin.command({ configureFailPoint: "failCommand",mode: "off" });
    await other.close(); await f.close();
  }
});

it("interrupts transactional DDL and restarts the failed migration from a fresh connection",async () => {
  const f = await testDatabase(false);
  const config = { ...testSettings(f.database),appName: "ac-ddl-fault" };
  const other = await MongoInfrastructure.open(config);
  const admin = f.db.admin();
  try {
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },
      data: { failCommands: ["createIndexes"],appName: config.appName,errorCode: 2 } });
    await expect(applyMigrations(other,clock)).rejects.toThrow();
    await other.close();
    expect(await migrationStatus(f.db)).toMatchObject({ outcome: "failed",applied: [] });
    expect(await f.db.listCollections({ name: "workspace_modes" }).hasNext()).toBe(false);
    await applyMigrations(f.runtime,clock);
    expect(await migrationStatus(f.db)).toMatchObject({ outcome: "applied",applied: [{ version: 1 },{ version: 2 },{ version: 3 },{ version: 4 },{ version: 5 },{ version: 6 },{ version: 7 },{ version: 8 },{ version: 9 },{ version: 10 },{ version: 11 },{ version: 12 },{ version: 13 },{ version: 14 }] });
  } finally {
    await admin.command({ configureFailPoint: "failCommand",mode: "off" });
    await other.close(); await f.close();
  }
});

it("001-I: fresh repository recovers a committed receipt after an uncertain majority acknowledgement",async () => {
  const f = await testDatabase();
  const config = { ...testSettings(f.database),appName: "ac-uncertain-receipt",retries: 0 };
  const events: Diagnostic[] = [];
  let ids = 0;
  const writer = await openRepositories(config,{ clock,ids: { next: () => "op-"+ ++ids },
    iam: { evaluate: async () => ({ revision: 1,validUntil: clock.now().getTime()+600000 }) },observe: e => events.push(e) });
  const admin = f.db.admin();
  try {
    await seed(f);
    const digest = await writer.migrations.recordReview(actor,review,"original-assessment");
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
      failCommands: ["commitTransaction"],appName: config.appName,
      writeConcernError: { code: 64,errmsg: "test acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"]
    } });
    await expect(writer.migrations.confirm(actor,review.plan.id,digest,"original-confirm")).rejects.toMatchObject({ code: "unknown_outcome" });
    expect(events.filter(e => e.operation === "migration-confirm")).toMatchObject([
      { attempts: 1,bodyCalls: 1,commitAttempts: 1,result: "unknown_outcome" }
    ]);
    await writer.close();
    const reader = await repositories(f.database,"recovery");
    try {
      const receipt = await reader.migrations.recover(actor,review.plan.id);
      expect(receipt).toMatchObject({ id: review.plan.id,status: "completed",auditId: "op-2" });
      expect(await f.db.collection("operation_receipts").findOne(tenant)).toMatchObject({ fingerprint: digest,requestId: "original-confirm",result: receipt });
      expect(await f.db.collection("operation_receipts").countDocuments(tenant)).toBe(1);
      expect(await f.db.collection("audit_events").countDocuments({ ...tenant,action: "connector-migration:commit" })).toBe(1);
    } finally { await reader.close(); }
  } finally {
    await admin.command({ configureFailPoint: "failCommand",mode: "off" });
    await writer.close(); await f.close();
  }
});

it("001-H: retires a write that is still in the driver and drains its session on shutdown",async () => {
  const f = await testDatabase();
  const config = { ...testSettings(f.database),appName: "ac-delayed-write",transactionMS: 400,operationMS: 4000 };
  const events: Diagnostic[] = [];
  const writer = await MongoInfrastructure.open(config,e => events.push(e));
  const admin = f.db.admin();
  try {
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },data: {
      failCommands: ["insert"],appName: config.appName,blockConnection: true,blockTimeMS: 2000
    } });
    let lateCommits = 0;
    await expect(writer.transaction("delayed-insert",async tx => {
      await tx.collection("probe").insertOne({ marker: 1 });
      await tx.collection("probe").insertOne({ marker: 2 });
      lateCommits++;
    })).rejects.toMatchObject({ code: "timeout" });
    await writer.close();
    expect(lateCommits).toBe(0);
    expect(events.filter(e => e.operation === "delayed-insert")).toMatchObject([{ result: "timeout",attempts: 1,bodyCalls: 1,commitAttempts: 0 }]);
    expect(await f.db.collection("probe").countDocuments()).toBe(0);
  } finally {
    await admin.command({ configureFailPoint: "failCommand",mode: "off" });
    await writer.close(); await f.close();
  }
});
