import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,validateRecords,verifyFoundation } from "../src/migrations";
import { MongoExecutionStore } from "../src/execution-store";
import { executionFixture } from "./execution-conformance";
import { testDatabase } from "./database";
import { actor,clock,tenant,timestamp } from "./fixtures";
import { digestText } from "../src/knowledge-state";

it("adds retrieval 006 to populated published 001â€“005 without rewriting queue or knowledge history",async () => {
  const f = await testDatabase(false);
  try {
    for (const spec of indexes.filter(index => index.collection !== "secret_material" && !index.collection.startsWith("retrieval_") && !index.collection.startsWith("connector_credential"))) {
      await f.db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(k => [k,1])),{ name: spec.name,unique: spec.unique });
    }
    const applied = [
      ["001-workspace-migration-foundation","341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9"],
      ["002-durable-iam","604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa"],
      ["003-durable-execution-state","7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67"],
      ["004-durable-knowledge-workspace","e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9"],
      ["005-sqs-execution-workers","a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146"]
    ].map(([id,checksum],i) => ({ id,checksum,version: i+1,appliedAt: timestamp }));
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({
      _id: "registry",schemaVersion: 1,revision: 6,outcome: "applied",applied });
    const execution = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({
      revision: 1,validUntil: clock.now().getTime()+60000,role: "owner" }) },clock,{ next: prefix => prefix+"-fixture" });
    expect(await execution.create(executionFixture(),"accepted")).toBe("created");
    expect(await f.db.collection("exec_outbox").findOne(tenant)).toMatchObject({ kind: "admission",status: "pending" });
    const row = { ...tenant,schemaVersion: 1,revision: 1 };
    const content = "Original approved evidence";
    await f.db.collection("knowledge_chunks").insertOne({ ...row,id: "legacy-chunk",value: { id: "legacy-chunk",workspaceId: tenant.workspaceId,
      collectionId: "collection",documentId: "document",revisionId: "revision",publicationId: "publication",ordinal: 0,content,
      contentHash: digestText(content),headingPath: [],metadata: {},provenance: [],indexVersion: "simulated-v1",embeddingReference: null } });
    await f.db.collection("knowledge_generations").insertOne({ ...row,id: "legacy-generation",publicationId: "publication",revisionId: "revision",
      attempt: 1,count: 1,digest: digestText(content),status: "active" });
    await f.db.collection("knowledge_datasets").insertOne({ ...row,id: "dataset",nameKey: "baseline" });
    const previousCollections = [...new Set(indexes.filter(i => i.collection !== "secret_material" && !i.collection.startsWith("retrieval_") && !i.collection.startsWith("connector_credential")).map(i => i.collection))];
    const history = () => Promise.all(previousCollections.map(n => f.db.collection(n).find({}).sort({ _id: 1 }).toArray()));
    const before = await history();
    expect(await f.db.listCollections({ name: /^retrieval_/u }).hasNext()).toBe(false);
    expect((await migrationStatus(f.db))?.applied).toEqual(applied);
    await expect(verifyFoundation(f.db)).rejects.toMatchObject({ code: "migration_failed" });
    await applyMigrations(f.runtime,clock);
    const upgraded = await migrationStatus(f.db);
    await applyMigrations(f.runtime,clock);
    expect(await migrationStatus(f.db)).toEqual(upgraded);
    expect(upgraded?.applied).toEqual([...applied,expect.objectContaining({ id: "006-production-retrieval",version: 6,
      checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" }),
      expect.objectContaining({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" }),
      expect.objectContaining({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" }),
      expect.objectContaining({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" }),
      expect.objectContaining({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
    expect(await history()).toEqual(before);
    await verifyFoundation(f.db);
    for (const name of new Set(indexes.filter(i => i.collection.startsWith("retrieval_")).map(i => i.collection))) {
      expect(await f.db.collection(name).countDocuments({}),name).toBe(0);
    }
    await validateRecords(f.db);
    const registry = f.db.collection("schema_control");
    await registry.updateOne({ schemaVersion: 1 },{ $set: { "applied.5.checksum": "e179fbb2dcab2a6e791a9ced1fa5883a15c1b650bc18fcfc8af4de9e54e9237b" } });
    const reviewed = await registry.findOne({});
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "migration_failed" });
    expect(await registry.findOne({})).toEqual(reviewed);
    expect(await history()).toEqual(before);
  } finally { await f.close(); }
});
