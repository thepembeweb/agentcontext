import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,validateRecords } from "../src/migrations";
import { seed,testDatabase } from "./database";
import { clock,timestamp } from "./fixtures";
import { OrganisationDto } from "@agentcontext/contracts";

it("installs 003 over populated 001 and 002 without changing their checksums or records",async () => {
  const f = await testDatabase(false);
  try {
    const old = indexes.filter(i => !i.collection.startsWith("knowledge_"));
    for (const i of old) await f.db.collection(i.collection).createIndex(Object.fromEntries(i.keys.map(k => [k,1])),{ name: i.name,unique: i.unique });
    const applied = [
      { version: 1,id: "001-workspace-migration-foundation",checksum: "341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9",appliedAt: timestamp },
      { version: 2,id: "002-durable-iam",checksum: "604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa",appliedAt: timestamp }
    ];
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({ _id: "registry",schemaVersion: 1,revision: 3,outcome: "applied",applied });
    await seed(f);
    const org = OrganisationDto.parse({ id: "org-fixture",name: "Prior",slug: "prior",status: "active",connectorPolicy: { allowIndependentConnectors: false },
      publicationPolicy: { requireIndependentReview: true },createdAt: timestamp,updatedAt: timestamp });
    await f.db.collection("iam_organisations").insertOne({ ...org,schemaVersion: 1,revision: 4,fence: 6,singleton: "organisation" });
    const names = [...new Set(old.map(i => i.collection))];
    const snapshot = () => Promise.all(names.map(n => f.db.collection(n).find({}).sort({ _id: 1 }).toArray()));
    const before = await snapshot();
    await applyMigrations(f.runtime,clock);
    await applyMigrations(f.runtime,clock);
    expect(await snapshot()).toEqual(before);
    expect((await migrationStatus(f.db))?.applied).toEqual([...applied,expect.objectContaining({
      version: 3,id: "003-durable-knowledge-workspace",checksum: "38b6b62b237985d067a415bdf39bbad66ef9a911da7946fb37b2f90eb33cc5ec" })]);
    await f.db.collection("knowledge_notes").insertOne({ schemaVersion: 2 });
    await expect(validateRecords(f.db)).rejects.toMatchObject({ code: "unsupported_schema" });
  } finally { await f.close(); }
});
