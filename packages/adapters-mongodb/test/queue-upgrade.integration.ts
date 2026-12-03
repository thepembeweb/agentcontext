import { expect,it } from "vitest";
import { applyMigrations,migrationStatus,verifyFoundation } from "../src/migrations";
import { clock } from "./fixtures";
import { testDatabase } from "./database";
import { executionFixture } from "./execution-conformance";
import { MongoExecutionStore } from "../src/execution-store";
import { actor } from "./fixtures";

it("upgrades an admitted 003 execution without generating work or changing history",async () => {
  const f = await testDatabase();
  try {
    const execution = executionFixture();
    const store = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({
      revision: 1,validUntil: clock.now().getTime()+60000,role: "owner" }) },clock,{ next: prefix => prefix+"-fixture" });
    await store.create(execution,"accepted");
    const history = async () => Promise.all(["exec_records","exec_events","exec_starts","audit_events"].map(name => f.db.collection(name).find({}).toArray()));
    const before = await history();
    const registry = f.db.collection<{ _id: string; applied: { version: number }[] }>("schema_control");
    // Reconstruct the published schema in this disposable database using real 001–003 registry entries.
    await registry.updateOne({ _id: "registry" },{ $pull: { applied: { version: 4 } } });
    await f.db.collection("exec_outbox").drop();
    const previous = (await migrationStatus(f.db))!.applied;
    expect(previous.at(-1)?.checksum).toBe("7a93a2812503facdb05fdb44f9f6f2deb5772b11f1ea78f7f32e1b49324f9e67");
    await expect(verifyFoundation(f.db)).rejects.toMatchObject({ code: "migration_failed" });
    await applyMigrations(f.runtime,clock);
    expect((await migrationStatus(f.db))!.applied).toEqual([...previous,expect.objectContaining({ version: 4,id: "004-sqs-execution-workers" })]);
    expect(await f.db.collection("exec_outbox").countDocuments({})).toBe(0);
    expect(await history()).toEqual(before);
  } finally { await f.close(); }
});
