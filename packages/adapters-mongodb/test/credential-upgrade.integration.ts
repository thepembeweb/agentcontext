import { expect,it } from "vitest";
import { applyMigrations,migrationStatus,verifyFoundation } from "../src/migrations";
import { credentialIndexes } from "../src/credential-schema";
import { seed,testDatabase } from "./database";
import { clock } from "./fixtures";

it("upgrades a populated 005 catalogue twice without modifying connector inventory or synthesising credential material",async () => {
  const f = await testDatabase();
  try {
    await seed(f);
    const registry = f.db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
    await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: 6 } } });
    const secretTables = new Set(credentialIndexes.map(i => i.collection));
    for (const name of secretTables) await f.db.collection(name).drop();
    const before = (await migrationStatus(f.db))!.applied;
    const names = (await f.db.listCollections().toArray()).map(c => c.name).filter(n => n !== "schema_control");
    const snapshot = () => Promise.all(names.map(n => f.db.collection(n).find({}).sort({ _id: 1 }).toArray()));
    const records = await snapshot();
    expect(before.at(-1)?.checksum).toBe("a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146");
    await applyMigrations(f.runtime,clock);
    const upgraded = await migrationStatus(f.db);
    expect(upgraded?.applied.slice(0,5)).toEqual(before);
    expect(upgraded?.applied.at(-1)).toMatchObject({ version: 6,id: "006-secret-management-foundation",
      checksum: "b33bb2f7244495d318c85ab1393323143a98b040ce36102d8c99f6bb302b9a54" });
    await applyMigrations(f.runtime,clock);
    await verifyFoundation(f.db);
    expect(await migrationStatus(f.db)).toEqual(upgraded);
    expect(await snapshot()).toEqual(records);
    for (const name of secretTables) expect(await f.db.collection(name).countDocuments()).toBe(0);
  } finally { await f.close(); }
});
