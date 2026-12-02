import { expect,it } from "vitest";
import { MongoInfrastructure } from "../src/connection";
import { applyMigrations,migrationStatus,verifyIndexes } from "../src/migrations";
import { databaseName,testDatabase,testSettings } from "./database";
import { clock } from "./fixtures";

it("rejects a reachable standalone and closes a failed startup",async () => {
  const settings = testSettings(databaseName());
  await expect(MongoInfrastructure.open({ ...settings,uri: "mongodb://127.0.0.1:27162/?directConnection=true" }))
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
  const other = await MongoInfrastructure.open(config);
  const admin = f.runtime.db.admin();
  try {
    await admin.command({ configureFailPoint: "failCommand",mode: { times: 1 },
      data: { failCommands: ["commitTransaction"],appName: config.appName,errorCode: 64,errorLabels: ["UnknownTransactionCommitResult"] } });
    let executions = 0;
    await other.transaction("test-commit",async session => {
      executions++;
      await other.db.collection("probe").insertOne({ marker: "original" },{ session });
    });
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
    expect(await migrationStatus(f.db)).toMatchObject({ outcome: "applied",applied: [{ version: 1 }] });
  } finally {
    await admin.command({ configureFailPoint: "failCommand",mode: "off" });
    await other.close(); await f.close();
  }
});
