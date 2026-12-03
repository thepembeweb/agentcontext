import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,validateRecords } from "../src/migrations";
import { testDatabase } from "./database";
import { clock,tenant,timestamp } from "./fixtures";
import { digestText } from "../src/knowledge-state";

it("upgrades populated published 004 without rewriting historical chunk, generation or evaluation history",async () => {
  const f = await testDatabase(false);
  try {
    for (const spec of indexes.filter(index => !index.collection.startsWith("retrieval_"))) {
      await f.db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(k => [k,1])),{ name: spec.name,unique: spec.unique });
    }
    const applied = [
      ["001-workspace-migration-foundation","341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9"],
      ["002-durable-iam","604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa"],
      ["003-durable-execution-state","7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67"],
      ["004-durable-knowledge-workspace","e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9"]
    ].map(([id,checksum],i) => ({ id,checksum,version: i+1,appliedAt: timestamp }));
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({
      _id: "registry",schemaVersion: 1,revision: 5,outcome: "applied",applied });
    const row = { ...tenant,schemaVersion: 1,revision: 1 };
    const content = "Original approved evidence";
    await f.db.collection("knowledge_chunks").insertOne({ ...row,id: "legacy-chunk",value: { id: "legacy-chunk",workspaceId: tenant.workspaceId,
      collectionId: "collection",documentId: "document",revisionId: "revision",publicationId: "publication",ordinal: 0,content,
      contentHash: digestText(content),headingPath: [],metadata: {},provenance: [],indexVersion: "simulated-v1",embeddingReference: null } });
    await f.db.collection("knowledge_generations").insertOne({ ...row,id: "legacy-generation",publicationId: "publication",revisionId: "revision",
      attempt: 1,count: 1,digest: digestText(content),status: "active" });
    await f.db.collection("knowledge_datasets").insertOne({ ...row,id: "dataset",nameKey: "baseline" });
    const history = () => Promise.all(["knowledge_chunks","knowledge_generations","knowledge_datasets"].map(n => f.db.collection(n).find({}).toArray()));
    const before = await history();
    await applyMigrations(f.runtime,clock);
    await applyMigrations(f.runtime,clock);
    expect((await migrationStatus(f.db))?.applied).toEqual([...applied,expect.objectContaining({ id: "005-production-retrieval",version: 5,
      checksum: "e179fbb2dcab2a6e791a9ced1fa5883a15c1b650bc18fcfc8af4de9e54e9237b" })]);
    expect(await history()).toEqual(before);
    expect(await f.db.collection("retrieval_active").countDocuments({})).toBe(0);
    await validateRecords(f.db);
    const registry = f.db.collection("schema_control");
    await registry.updateOne({ schemaVersion: 1 },{ $set: { "applied.4.checksum": "6b183d8c0abfb956500080584acfb4552fe18b3aeaa1f582111c2ec916ebc0c7" } });
    const reviewed = await registry.findOne({});
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "migration_failed" });
    expect(await registry.findOne({})).toEqual(reviewed);
    expect(await history()).toEqual(before);
  } finally { await f.close(); }
});
