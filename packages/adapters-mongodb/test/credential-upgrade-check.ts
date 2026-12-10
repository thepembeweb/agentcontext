import { expect } from "vitest";
import type { MongoInfrastructure } from "../src/connection";
import { credentialIndexes } from "../src/credential-schema";
import { applyMigrations,migrationStatus,verifyFoundation } from "../src/migrations";
import { fingerprint } from "../src/schema";
import { testSettings } from "./database";
import { clock } from "./fixtures";

export async function verifyPopulatedCredentialUpgrade(runtime: MongoInfrastructure, validateDatabase: (name: string) => unknown = testSettings) {
  const db = runtime.db;
  validateDatabase(db.databaseName);
  const tables = new Set<string>(credentialIndexes.map(i => i.collection));
  for (const name of tables) {
    expect(await db.collection(name).countDocuments()).toBe(0);
    await db.collection(name).drop();
  }
  await db.collection("secret_material_metadata").drop();
  expect(await db.collection("secret_material").countDocuments()).toBe(0);
  await db.collection("secret_material").drop();
  for (const name of ["secret_vault","secret_vault_fence"]) {
    expect(await db.collection(name).countDocuments()).toBe(0);
    await db.collection(name).drop();
  }
  const registry = db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
  await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: { $gte: 7 } } } });
  await checkCredentialUpgrade(runtime);
}

// Read all pre-existing collections before installing 007. The calling fixture owns the disposable database.
export async function checkCredentialUpgrade(runtime: MongoInfrastructure) {
  const db = runtime.db;
  const tables = new Set<string>(credentialIndexes.map(i => i.collection));
  expect(await db.listCollections({ name: /^connector_credential/u }).hasNext()).toBe(false);
  const accepted = (await db.listCollections().toArray()).map(c => c.name).filter(n => n !== "schema_control" && !tables.has(n));
  const snapshot = () => Promise.all(accepted.map(async n => fingerprint(await db.collection<{ _id: string }>(n).find(n === "system.views" ? { _id: { $ne: db.databaseName+".secret_material_metadata" } } : {}).sort({ _id: 1 }).toArray())));
  const history = await snapshot();
  const before = (await migrationStatus(db))!.applied;
  expect(before).toHaveLength(6);
  expect(before.at(-1)).toMatchObject({ version: 6,id: "006-production-retrieval",checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" });
  await expect(verifyFoundation(db)).rejects.toMatchObject({ code: "migration_failed" });
  await applyMigrations(runtime,clock);
  const upgraded = await migrationStatus(db);
  expect(upgraded?.applied).toEqual([...before,expect.objectContaining({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" }),
      expect.objectContaining({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" }),
      expect.objectContaining({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" }),
      expect.objectContaining({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
  await applyMigrations(runtime,clock);
  expect(await migrationStatus(db)).toEqual(upgraded);
  await verifyFoundation(db);
  expect(await snapshot()).toEqual(history);
  for (const name of tables) expect(await db.collection(name).countDocuments()).toBe(0);
}
