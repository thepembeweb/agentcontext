import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,validateRecords } from "../src/migrations";
import { seed,testDatabase } from "./database";
import { clock,timestamp } from "./fixtures";
import { OrganisationDto } from "@agentcontext/contracts";

it("installs knowledge 004 over populated 001â€“003 without changing their checksums or records",async () => {
  const f = await testDatabase(false);
  try {
    const old = indexes.filter(i => i.collection !== "secret_material" && !i.collection.startsWith("knowledge_") && !i.collection.startsWith("connector_credential") && !i.collection.startsWith("retrieval_") &&
      i.collection !== "exec_outbox" && i.name !== "suspension_due");
    for (const i of old) await f.db.collection(i.collection).createIndex(Object.fromEntries(i.keys.map(k => [k,1])),{ name: i.name,unique: i.unique });
    const applied = [
      { version: 1,id: "001-workspace-migration-foundation",checksum: "341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9",appliedAt: timestamp },
      { version: 2,id: "002-durable-iam",checksum: "604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa",appliedAt: timestamp },
      { version: 3,id: "003-durable-execution-state",checksum: "7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67",appliedAt: timestamp }
    ];
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({ _id: "registry",schemaVersion: 1,revision: 4,outcome: "applied",applied });
    await seed(f);
    const org = OrganisationDto.parse({ id: "org-fixture",name: "Prior",slug: "prior",status: "active",connectorPolicy: { allowIndependentConnectors: false },
      publicationPolicy: { requireIndependentReview: true },createdAt: timestamp,updatedAt: timestamp });
    await f.db.collection("iam_organisations").insertOne({ ...org,schemaVersion: 1,revision: 4,fence: 6,singleton: "organisation" });
    await f.db.collection("exec_starts").insertOne({ schemaVersion: 1,organisationId: org.id,workspaceId: "prior-workspace",
      principalId: "prior-user",executionId: "prior-execution",simulationGeneration: 1,key: "prior-start",fingerprint: "a".repeat(64) });
    const names = [...new Set(old.map(i => i.collection))];
    const snapshot = () => Promise.all(names.map(n => f.db.collection(n).find({}).sort({ _id: 1 }).toArray()));
    const before = await snapshot();
    await applyMigrations(f.runtime,clock);
    await applyMigrations(f.runtime,clock);
    expect(await snapshot()).toEqual(before);
    expect((await migrationStatus(f.db))?.applied).toEqual([...applied,expect.objectContaining({
      version: 4,id: "004-durable-knowledge-workspace",checksum: "e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9" }),
      expect.objectContaining({ version: 5,id: "005-sqs-execution-workers",checksum: "a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146" }),
      expect.objectContaining({ version: 6,id: "006-production-retrieval",checksum: "6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf" }),
      expect.objectContaining({ version: 7,id: "007-secret-management-foundation",checksum: "c112a2aac549b07bbe83c03d0c93bf846190d9892002a398fac430d40c010bd6" }),
      expect.objectContaining({ version: 8,id: "008-mongodb-secret-provider",checksum: "9f7345c3800c8659448b48fdeb9cfdc7b9c9825011595c0c376c679c3bdf251d" }),
      expect.objectContaining({ version: 9,id: "009-aws-connector-setup",checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" }),
      expect.objectContaining({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11,id: "011-github-onboarding",checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
    await f.db.collection("knowledge_notes").insertOne({ schemaVersion: 2 });
    await expect(validateRecords(f.db)).rejects.toMatchObject({ code: "unsupported_schema" });
  } finally { await f.close(); }
});
