import { expect } from "vitest";
import type { MongoInfrastructure } from "../src/connection";
import { credentialIndexes } from "../src/credential-schema";
import { applyMigrations,migrationStatus,verifyFoundation } from "../src/migrations";
import { fingerprint } from "../src/schema";
import { testSettings } from "./database";
import { clock } from "./fixtures";

export async function verifyPopulatedCredentialUpgrade(runtime: MongoInfrastructure) {
  const db = runtime.db;
  testSettings(db.databaseName);
  const tables = new Set<string>(credentialIndexes.map(i => i.collection));
  const accepted = (await db.listCollections().toArray()).map(c => c.name).filter(n => n !== "schema_control" && !tables.has(n));
  const snapshot = () => Promise.all(accepted.map(async n => fingerprint(await db.collection(n).find({}).sort({ _id: 1 }).toArray())));
  const history = await snapshot();
  for (const name of tables) {
    expect(await db.collection(name).countDocuments()).toBe(0);
    await db.collection(name).drop();
  }
  const registry = db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
  await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: 6 } } });
  const before = (await migrationStatus(db))!.applied;
  expect(before.at(-1)?.checksum).toBe("a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146");
  await applyMigrations(runtime,clock); await applyMigrations(runtime,clock); await verifyFoundation(db);
  expect((await migrationStatus(db))!.applied.slice(0,5)).toEqual(before);
  expect(await snapshot()).toEqual(history);
  for (const name of tables) expect(await db.collection(name).countDocuments()).toBe(0);
}
