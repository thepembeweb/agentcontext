import { expect,it } from "vitest";
import { applyMigrations,indexes,migrationStatus,verifyFoundation } from "../src/migrations";
import { checkCredentialUpgrade } from "./credential-upgrade-check";
import { seed,testDatabase } from "./database";
import { clock,timestamp } from "./fixtures";

it("upgrades a populated 006 catalogue twice without modifying connector inventory or synthesising credential material",async () => {
  const f = await testDatabase(false);
  try {
    const published = [
      ["001-workspace-migration-foundation","341691d436e49ffcb508dec06c21787584baceb50e6765806669ccb2ccc17af9"],
      ["002-durable-iam","604a03aaa63f59ced8200cc3e4b29c66198bcc8a15038c529501f88abfcc33aa"],
      ["003-durable-execution-state","7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67"],
      ["004-durable-knowledge-workspace","e84448f361820b20e4e05478a8312c68adc8bd0ef8ad7e76f48e0a45320508b9"],
      ["005-sqs-execution-workers","a1f03352167abb242b730cb471e9859a47b7280c5c1b056f93f44dc04bc80146"],
      ["006-production-retrieval","6470d9be5fbef4c7df9ac3df30fe0bed3a51c8d0fcdbec94f925b28e8696afbf"]
    ].map(([id,checksum],i) => ({ version: i+1,id,checksum,appliedAt: timestamp }));
    for (const spec of indexes.filter(i => !i.collection.startsWith("connector_credential"))) {
      await f.db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(key => [key,1])),{ name: spec.name,unique: spec.unique });
    }
    await f.db.collection<{ _id: string } & Record<string,unknown>>("schema_control").insertOne({
      _id: "registry",schemaVersion: 1,revision: 7,applied: published,outcome: "applied" });
    await seed(f);
    expect(await f.db.listCollections({ name: /^connector_credential/u }).hasNext()).toBe(false);
    await checkCredentialUpgrade(f.runtime);
  } finally { await f.close(); }
});

it.each([
  "b33bb2f7244495d318c85ab1393323143a98b040ce36102d8c99f6bb302b9a54",
  "2d78861bb9ec7c2f7ef2f078e2db767a8eee90071ab69f979115c57f7adb93f0"
])("refuses unpublished credential 006 (%s) before changing its ledger, indexes or evidence",async checksum => {
  const f = await testDatabase();
  try {
    const registry = f.db.collection<{ _id: string; applied: { version: number; id: string; checksum: string }[] }>("schema_control");
    const credentialId = "a".repeat(64);
    await f.db.collection("connector_credentials").insertOne({ schemaVersion: 1,organisationId: "org",credentialId,
      binding: { organisationId: "org",workspaceId: null,ownerId: null,originId: "installation",connectorId: "connector",
        provider: "github",authentication: "github-installation" },createdBy: "manager",createdAt: 0,initialOperation: "old",
      revision: 0,activeVersion: null,revokedAt: null,cleanup: "none" });
    const snapshot = await f.db.collection("connector_credentials").findOne({ credentialId });
    await f.db.collection("connector_credential_operations").dropIndex("candidate_revision");
    const ledger = (await registry.findOne({ _id: "registry" }))!;
    const applied = ledger.applied.slice(0,6);
    applied[5] = { ...applied[5]!,id: "006-secret-management-foundation",checksum };
    await registry.updateOne({ _id: "registry" },{ $set: { applied } });
    const before = await registry.findOne({});
    await expect(migrationStatus(f.db)).rejects.toMatchObject({ code: "migration_failed" });
    await expect(verifyFoundation(f.db)).rejects.toMatchObject({ code: "migration_failed" });
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "migration_failed" });
    expect(await registry.findOne({})).toEqual(before);
    expect(await f.db.collection("connector_credential_operations").indexExists("candidate_revision")).toBe(false);
    expect(await f.db.collection("connector_credentials").findOne({ credentialId })).toEqual(snapshot);
    expect(await f.db.collection("connector_credential_operations").countDocuments()).toBe(0);
  } finally { await f.close(); }
});
