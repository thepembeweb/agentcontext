import { expect } from "vitest";
import type { MongoInfrastructure } from "../src/connection";
import { applyMigrations,migrationStatus,verifyFoundation } from "../src/migrations";
import { credentialIndexes } from "../src/credential-schema";
import { retrievalIndexes } from "../src/retrieval-schema";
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
  for (const name of new Set([...retrievalIndexes,...credentialIndexes].map(index => index.collection))) {
    expect(await db.collection(name).countDocuments({}),name).toBe(0);
    await db.collection(name).drop();
  }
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
    checksum: "a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146" }),expect.objectContaining({ version: 6,id: "006-production-retrieval",checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" }),
      expect.objectContaining({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" }),
      expect.objectContaining({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" }),
      expect.objectContaining({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" }),
      expect.objectContaining({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
  expect(await db.collection("exec_outbox").countDocuments({})).toBe(0);
  expect(await history()).toEqual(before);
}
