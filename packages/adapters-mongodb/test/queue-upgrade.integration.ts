import { expect,it } from "vitest";
import { verifyPopulatedQueueUpgrade } from "./queue-upgrade-check";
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
    await verifyPopulatedQueueUpgrade(f.runtime,["exec_records","exec_events","exec_starts"]);
  } finally { await f.close(); }
});
