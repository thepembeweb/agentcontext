import { it } from "vitest";
import { verifyPopulatedQueueUpgrade } from "./queue-upgrade-check";
import { actor,clock,tenant,timestamp } from "./fixtures";
import { testDatabase } from "./database";
import { executionFixture } from "./execution-conformance";
import { MongoExecutionStore } from "../src/execution-store";
import { decode } from "../src/schema";

it("upgrades populated 004 knowledge and an admitted execution without generating work or changing history",async () => {
  const f = await testDatabase();
  try {
    const execution = executionFixture();
    const store = new MongoExecutionStore(f.runtime,actor,1,{ check: async () => ({
      revision: 1,validUntil: clock.now().getTime()+60000,role: "owner" }) },clock,{ next: prefix => prefix+"-fixture" });
    await store.create(execution,"accepted");
    const note = { id: "existing-note",workspaceId: actor.workspaceId,title: "Preserved note",content: "Prior knowledge",tags: [],
      createdBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp,status: "active",version: 1 };
    await f.db.collection("knowledge_notes").insertOne(decode("knowledge_notes",{ ...tenant,schemaVersion: 1,id: note.id,revision: 1,value: note }));
    await verifyPopulatedQueueUpgrade(f.runtime,["exec_records","exec_events","exec_starts","knowledge_notes"]);
  } finally { await f.close(); }
});
