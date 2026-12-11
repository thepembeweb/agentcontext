import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,validateRecords,verifyIndexes } from "../src/migrations";
import { MongoConnectorMigrations } from "../src/connector-migration";
import { WriteBoundary } from "../src/records";
import { seed,testDatabase } from "./database";
import { actor,clock,review,tenant,timestamp } from "./fixtures";

it("upgrades the published 001 registry with populated review, activation, receipt, audit and immutable history",async () => {
  const f = await testDatabase(false);
  try {
    const foundation = indexes.filter(i => i.collection !== "secret_material" && !i.collection.startsWith("iam_") && !i.collection.startsWith("connector_credential") && !i.collection.startsWith("retrieval_") && !i.collection.startsWith("knowledge_") && !i.collection.startsWith("exec_"));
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
      expect.objectContaining({ version: 3,id: "003-durable-execution-state" }),
      expect.objectContaining({ version: 4,id: "004-durable-knowledge-workspace" }),
      expect.objectContaining({ version: 5,id: "005-sqs-execution-workers" }),
      expect.objectContaining({ version: 6,id: "006-production-retrieval",checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" }),
      expect.objectContaining({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" }),
      expect.objectContaining({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" }),
      expect.objectContaining({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" }),
      expect.objectContaining({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
    expect(await snapshot()).toEqual(before);
    await verifyIndexes(f.db);
    await validateRecords(f.db);
  } finally { await f.close(); }
});

it("adds execution, knowledge, queue and retrieval migrations to a populated published 002 registry and preserves both checksums",async () => {
  const f = await testDatabase(false);
  try {
    const previous = indexes.filter(i => i.collection !== "secret_material" && !i.collection.startsWith("exec_") && !i.collection.startsWith("connector_credential") && !i.collection.startsWith("retrieval_") && !i.collection.startsWith("knowledge_"));
    for (const spec of previous) await f.db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(k => [k,1])),
      { name: spec.name,unique: spec.unique });
    const applied = [
      { version: 1,id: "001-workspace-migration-foundation",checksum: "341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9",appliedAt: timestamp },
      { version: 2,id: "002-durable-iam",checksum: "604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa",appliedAt: timestamp }
    ];
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({
      _id: "registry",schemaVersion: 1,revision: 3,applied,outcome: "applied" });
    await seed(f);
    await f.db.collection("iam_grants").insertOne({ schemaVersion: 1,...tenant,id: "grant",value: {
      id: "grant",workspaceId: actor.workspaceId,subjectId: actor.principalId,subjectType: "user",resourceId: "agent",resourceType: "agent",
      actions: ["agent:execute"],effect: "allow",expiresAt: null,createdAt: timestamp,createdBy: actor.principalId } });
    const grants = await f.db.collection("iam_grants").find({}).toArray();
    await applyMigrations(f.runtime,clock);
    expect((await migrationStatus(f.db))?.applied).toEqual([...applied,
      expect.objectContaining({ version: 3,id: "003-durable-execution-state",checksum: "7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67" }),
      expect.objectContaining({ version: 4,id: "004-durable-knowledge-workspace" }),
      expect.objectContaining({ version: 5,id: "005-sqs-execution-workers" }),
      expect.objectContaining({ version: 6,id: "006-production-retrieval",checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" }),
      expect.objectContaining({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" }),
      expect.objectContaining({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" }),
      expect.objectContaining({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" }),
      expect.objectContaining({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
    expect(await f.db.collection("iam_grants").find({}).toArray()).toEqual(grants);
    await verifyIndexes(f.db);
    await validateRecords(f.db);
  } finally { await f.close(); }
});
