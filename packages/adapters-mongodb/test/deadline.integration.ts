import { MongoClient } from "mongodb";
import { expect,it } from "vitest";
import { MongoInfrastructure, type Diagnostic } from "../src/connection";
import { runTransaction } from "../src/transaction";
import { fail } from "../src/errors";
import { advanceWorkspaceRevision, appendAudit, replaceGroup, WriteBoundary } from "../src/records";
import { repositories,testDatabase,testSettings } from "./database";
import { actor,clock,event,group,tenant,workspace } from "./fixtures";

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait,release };
}

it.each(["admission","sequential operations","retry backoff"] as const)("001 A/B/E: %s spends the original deadline",async phase => {
  const f = await testDatabase();
  const config = testSettings(f.database);
  const client = new MongoClient(config.uri,{ monitorCommands: true });
  const limits: number[] = [];
  client.on("commandStarted",e => { if (e.commandName === "find") limits.push(e.command.maxTimeMS); });
  const events: Diagnostic[] = [];
  let clockReads = 0, ms = 0, reads = 0, writes = 0, calls = 0, slept = 0;
  try {
    await client.connect();
    const db = client.db(f.database);
    await expect(runTransaction(client,db,{ operationMS: 500,transactionMS: 200,retries: 2 },phase,async tx => {
      calls++;
      await tx.collection("resource_groups").insertOne({ ...group,schemaVersion: 1 });
      writes++;
      if (phase === "retry backoff") { ms = 192; fail("write_conflict"); }
      for (let i = 0; i < 3; i++) {
        ms += 74;
        await tx.collection("resource_groups").findOne(tenant);
        reads++;
      }
    },"snapshot",e => events.push(e),{
      now: () => phase === "admission" && clockReads++ > 0 ? 201 : ms,
      sleep: async amount => { slept += amount; ms += amount; }
    })).rejects.toMatchObject({ code: "timeout" });
    const attempts = phase === "admission" ? 0 : 1;
    expect(events).toMatchObject([{ result: "timeout",attempts,bodyCalls: attempts,commitAttempts: 0 }]);
    expect([calls,writes,reads,slept]).toEqual([attempts,attempts,phase === "sequential operations" ? 2 : 0,phase === "retry backoff" ? 8 : 0]);
    expect(limits).toEqual(phase === "sequential operations" ? [126,52] : []);
    expect(await db.collection("resource_groups").countDocuments(tenant)).toBe(0);
  } finally { await client.close(); await f.close(); }
});

it.each(["resolve","reject"] as const)("001 C/D/F/G/H/J: retired writer can %s only after independent fence recovery",async late => {
  const f = await testDatabase();
  const entered = latch(), release = latch(), finished = latch();
  const events: Diagnostic[] = [];
  const held = await MongoInfrastructure.open({ ...testSettings(f.database),transactionMS: 600 },e => events.push(e));
  const fresh = await repositories(f.database,"eligible");
  const proof = async () => ({ revision: 1,validUntil: clock.now().getTime()+60000 });
  const boundary = new WriteBoundary(held,clock,{ evaluate: proof });
  let aborted = false, calls = 0;
  try {
    await f.db.collection("workspace_modes").insertOne(workspace);
    const pending = boundary.authorized(actor,"group-write",group.id,async tx => {
      calls++;
      await replaceGroup(tx,group);
      await appendAudit(tx,event("held-audit"));
      await advanceWorkspaceRevision(tx,tenant,"dependencyRevision",1);
      const records = tx.collection("resource_groups");
      tx.signal.addEventListener("abort",() => { aborted = true; },{ once: true });
      entered.release();
      await release.wait;
      try {
        await expect(records.insertOne({ ...group,id: "late" })).rejects.toMatchObject({ code: "timeout" });
        if (late === "reject") throw new Error("retired callback finished with an error");
        return true;
      } finally { finished.release(); }
    });
    // Observe rejection immediately, including when a test setup assertion fails.
    const outcome = pending.then(() => "committed",e => e.code);
    await entered.wait;
    const revocation = late === "reject" ? f.runtime.transaction("change-authority",tx =>
      advanceWorkspaceRevision(tx,tenant,"authorityRevision",1)) : undefined;
    const authorityResult = revocation?.then(() => true,() => false);
    expect(await outcome).toBe("timeout");
    if (authorityResult) expect(await authorityResult).toBe(true);
    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(events.filter(e => e.operation === "group-write")).toMatchObject([
      { result: "timeout",attempts: 1,bodyCalls: 1,commitAttempts: 0 }
    ]);
    async function counts() {
      return Promise.all(["resource_groups","resource_group_versions","operation_receipts","audit_events"]
        .map(name => f.db.collection(name).countDocuments(tenant)));
    }
    expect(await counts()).toEqual([0,0,0,0]);
    expect(await f.db.collection("workspace_modes").findOne(tenant)).toMatchObject({
      fence: 1,revision: 1,dependencyRevision: 1,authorityRevision: authorityResult ? 2 : 1
    });
    if (authorityResult) {
      await expect(fresh.groups.save(actor,group,event("eligible-audit"))).rejects.toMatchObject({ code: "not_found" });
    } else {
      expect(await fresh.groups.save(actor,group,event("eligible-audit"))).toBe(true);
    }
    release.release();
    await finished.wait;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await outcome).toBe("timeout");
    expect(await counts()).toEqual(authorityResult ? [0,0,0,0] : [1,1,0,1]);
    expect(await f.db.collection("audit_events").countDocuments({ id: "held-audit" })).toBe(0);
    expect(await f.db.collection("workspace_modes").findOne(tenant)).toMatchObject({
      fence: authorityResult ? 1 : 2,revision: 1,dependencyRevision: authorityResult ? 1 : 2,authorityRevision: authorityResult ? 2 : 1
    });
  } finally { release.release(); await fresh.close(); await held.close(); await f.close(); }
});
