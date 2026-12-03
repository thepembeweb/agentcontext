import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,validateRecords,verifyIndexes } from "../src/migrations";
import { MongoConnectorMigrations } from "../src/connector-migration";
import { WriteBoundary } from "../src/records";
import { seed,testDatabase } from "./database";
import { actor,clock,review,timestamp } from "./fixtures";

it("upgrades the published 001 registry with populated review, activation, receipt, audit and immutable history",async () => {
  const f = await testDatabase(false);
  try {
    const foundation = indexes.filter(i => !i.collection.startsWith("iam_") && !i.collection.startsWith("knowledge_"));
    for (const spec of foundation) await f.db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(k => [k,1])),
      { name: spec.name,unique: spec.unique });
    const first = { version: 1,id: "001-workspace-migration-foundation",checksum: "341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9",appliedAt: timestamp };
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({
      _id: "registry",schemaVersion: 1,revision: 2,applied: [first],outcome: "applied" });
    await seed(f);
    let ordinal = 0;
    const migrations = new MongoConnectorMigrations(new WriteBoundary(f.runtime,clock,
      { evaluate: async () => ({ revision: 1,validUntil: clock.now().getTime()+600000 }) }),{ next: () => "m61-audit-"+ ++ordinal });
    const digest = await migrations.recordReview(actor,review,"review");
    await migrations.confirm(actor,review.plan.id,digest,"confirm");
    const names = [...new Set(foundation.map(i => i.collection))];
    const snapshot = () => Promise.all(names.map(name => f.db.collection(name).find({}).sort({ _id: 1 }).toArray()));
    const before = await snapshot();
    await applyMigrations(f.runtime,clock);
    await applyMigrations(f.runtime,clock);
    expect((await migrationStatus(f.db))?.applied).toEqual([first,expect.objectContaining({ version: 2,id: "002-durable-iam" }),
      expect.objectContaining({ version: 3,id: "003-durable-knowledge-workspace" })]);
    expect(await snapshot()).toEqual(before);
    await verifyIndexes(f.db);
    await validateRecords(f.db);
  } finally { await f.close(); }
});
