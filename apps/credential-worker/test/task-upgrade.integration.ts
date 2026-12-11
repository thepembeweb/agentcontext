import { expect, it } from "vitest";
import { applyMigrations, migrationStatus, MongoExecutionStore, MongoInfrastructure, validateRecords, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { taskIndexes } from "../../../packages/adapters-mongodb/src/task-schema";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { executionFixture } from "../../../packages/adapters-mongodb/test/execution-conformance";
import { actor as executionActor } from "../../../packages/adapters-mongodb/test/fixtures";
import { awsSetupInput, awsSetupService } from "./aws-setup-fixture";
import { clock, openFixture } from "./fixture";

it("recovers migration 010 over populated 009 without changing the pending installation, credential, audit or execution history", async () => {
  const f = await openFixture();
  const ddl = await MongoInfrastructure.open({ ...testSettings(f.database), appName: "ac-task-upgrade-010" });
  const admin = f.db.admin();
  try {
    // Restore the fixture to the exact 009 registry and collection inventory.
    for (const name of new Set([...taskIndexes.map(i => i.collection), "github_connector_setups", "github_verified_coverage"])) {
      expect(await f.db.collection(name).countDocuments()).toBe(0);
      await f.db.collection(name).drop();
    }
    const registry = f.db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
    await registry.updateOne({ _id: "registry" }, { $pull: { applied: { version: { $gte: 10 } } }, $inc: { revision: -2 } });
    const baseline = (await migrationStatus(f.db))!.applied;
    expect(baseline).toHaveLength(9);
    expect(baseline.at(-1)).toMatchObject({ id: "009-aws-connector-setup", checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" });

    const { setup } = await awsSetupService(f.runtime);
    const original = await setup.create(f.actor,awsSetupInput);
    expect(original.status).toBe("pending_setup");
    const execution = new MongoExecutionStore(f.runtime,executionActor,1,{
      check: async () => ({ revision: 1,validUntil: clock.now().getTime()+60000,role: "owner" })
    },clock,{ next: prefix => prefix+"-010-upgrade" });
    expect(await execution.create(executionFixture(),"accepted-009")).toBe("created");
    const tables = ["aws_connector_setups","connector_credentials","connector_credential_versions",
      "connector_credential_operations","audit_events","exec_records","exec_events","exec_starts"];
    const snapshot = () => Promise.all(tables.map(name => f.db.collection(name).find().sort({ _id: 1 }).toArray()));
    const before = await snapshot(), indexes = await f.db.collection("aws_connector_setups").indexes();

    await admin.command({ configureFailPoint: "failCommand", mode: { times: 1 }, data: {
      failCommands: ["createIndexes"], appName: "ac-task-upgrade-010", errorCode: 2 } });
    await expect(applyMigrations(ddl,clock)).rejects.toThrow();
    expect(await migrationStatus(f.db)).toMatchObject({ outcome: "failed", applied: baseline });
    expect(await f.db.listCollections({ name: /^task_/u }).hasNext()).toBe(false);
    expect(await snapshot()).toEqual(before);

    await applyMigrations(f.runtime,clock);
    const upgraded = await migrationStatus(f.db);
    expect(upgraded?.applied).toEqual([...baseline,expect.objectContaining({ version: 10,
      id: "010-durable-tasks-and-artifacts", checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" }),
      expect.objectContaining({ version: 11, id: "011-github-onboarding", checksum: "7c4a933754f94b0666cc59cc598be0b26a2b5c379f47d382577224e1f9e178cc" }),
      expect.objectContaining({ version: 12,id: "012-atlassian-onboarding" }),
      expect.objectContaining({ version: 13,id: "013-atlassian-operational-authority" }),
      expect.objectContaining({ version: 14,id: "014-durable-task-delivery" })]);
    await applyMigrations(f.runtime,clock);
    await verifyFoundation(f.db);
    await validateRecords(f.db);
    expect(await migrationStatus(f.db)).toEqual(upgraded);
    expect(await f.db.collection("aws_connector_setups").indexes()).toEqual(indexes);
    expect(await snapshot()).toEqual(before);
    expect(await setup.inspect(f.actor,original.id)).toEqual(original);
  } finally {
    await admin.command({ configureFailPoint: "failCommand", mode: "off" });
    await ddl.close();
    await f.close();
  }
},30_000);
