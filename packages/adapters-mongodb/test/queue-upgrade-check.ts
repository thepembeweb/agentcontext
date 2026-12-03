import { expect } from "vitest";
import type { MongoInfrastructure } from "../src/connection";
import { applyMigrations,migrationStatus,verifyFoundation } from "../src/migrations";
import { testSettings } from "./database";
import { clock } from "./fixtures";
import { verifyPopulatedCredentialUpgrade } from "./credential-upgrade-check";

export async function verifyPopulatedQueueUpgrade(runtime: MongoInfrastructure,collections: string[]) {
  const { db } = runtime;
  testSettings(db.databaseName);
  await verifyPopulatedCredentialUpgrade(runtime);
  const history = () => Promise.all(collections.map(name => db.collection(name).find({}).sort({ _id: 1 }).toArray()));
  const before = await history();
  for (const [index,rows] of before.entries()) expect(rows.length,collections[index]).toBeGreaterThan(0);
  const registry = db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
  // Recreate the published 004 catalogue in this disposable database. All prior rows and indexes stay live.
  await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: { $gte: 5 } } } });
  await db.collection("exec_outbox").drop();
  await db.collection("exec_records").dropIndex("suspension_due");
  const previous = (await migrationStatus(db))!.applied;
  expect(previous.find(m => m.version === 3)?.checksum).toBe("7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67");
  expect(previous.at(-1)).toMatchObject({ version: 4,id: "004-durable-knowledge-workspace",checksum: "e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9" });
  await expect(verifyFoundation(db)).rejects.toMatchObject({ code: "migration_failed" });
  await applyMigrations(runtime,clock);
  await applyMigrations(runtime,clock);
  await verifyFoundation(db);
  expect((await migrationStatus(db))!.applied).toEqual([...previous,expect.objectContaining({ version: 5,id: "005-sqs-execution-workers",
    checksum: "a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146" }),
      expect.objectContaining({ version: 6,id: "006-secret-management-foundation",checksum: "2d78861bb9ec7c2f7ef2f078e2db767a8eee90071ab69f979115c57f7adb93f0" })]);
  expect(await db.collection("exec_outbox").countDocuments({})).toBe(0);
  expect(await history()).toEqual(before);
}
