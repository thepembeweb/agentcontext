import { expect, it } from "vitest";
import { notificationConformance, taskRepositoryConformance } from "./task-conformance";
import { MongoTaskNotifications } from "../src/task-notifications";
import { taskDeliveryIndexes,taskIndexes } from "../src/task-schema";
import { retireTaskSchedules } from "../src/task-retention";
import { MongoInfrastructure } from "../src/connection";
import { applyMigrations, migrationStatus, validateRecords, verifyIndexes } from "../src/migrations";
import { MongoTriggers, reconcileTaskSchedules } from "../src/task-triggers";
import { testDatabase, testSettings } from "./database";
import { clock, timestamp } from "./fixtures";
import { event, initial, organisationFixture, owner } from "./task-fixture";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait,release };
}

it.each(["before acknowledgement","after acknowledgement","after retention"] as const)(
  "repairs a stale provider write after lease takeover %s",async order => {
    const f = await testDatabase(), other = await MongoInfrastructure.open(testSettings(f.database));
    const first = gate(), allowFirst = gate(), second = gate(), allowSecond = gate();
    let now = Date.parse(timestamp), observed = "absent";
    const clock = { now: () => new Date(now) };
    async function apply(row: import("../src/task-triggers").ScheduleRow["desired"]) {
      observed = row.state;
      return { state: row.state,revision: row.revision };
    }
    try {
      await f.db.collection("iam_organisations").insertOne(organisationFixture());
      await f.runtime.transaction("seed",async tx => {
        const repo = await MongoTriggers.open(tx,owner);
        expect(await repo.commit(initial("takeover"),0,event("confirm","takeover"),() => true)).toBe(true);
      });
      const stale = reconcileTaskSchedules(f.runtime,{ async reconcile(row) {
        first.release(); await allowFirst.wait; return apply(row);
      } },clock);
      await first.wait;
      await other.transaction("cancel",async tx => {
        const repo = await MongoTriggers.open(tx,owner), task = repo.task("takeover")!;
        task.definition.status = "cancelled"; task.definition.revision++; task.definition.nextDue = null;
        expect(await repo.commit(task,1,event("cancel","takeover"),() => true)).toBe(true);
      });
      now += 60001;
      const replacement = reconcileTaskSchedules(other,{ async reconcile(row) {
        const reply = await apply(row); second.release(); await allowSecond.wait; return reply;
      } },clock);
      await second.wait;
      if (order !== "before acknowledgement") {
        allowSecond.release(); expect(await replacement).toBe(1);
        if (order === "after retention") expect(await retireTaskSchedules(other,owner,clock,{
          dryRun: false,retentionMs: 60000,status: "cancelled",limit: 1 })).toMatchObject({ compacted: 1 });
      }
      allowFirst.release(); expect(await stale).toBe(0);
      if (order === "before acknowledgement") { allowSecond.release(); expect(await replacement).toBe(0); }
      expect(observed).toBe("enabled");
      expect(await f.db.collection("task_schedules").findOne({})).toMatchObject({
        claimUntil: null,observedRevision: null,nextCheckAt: clock.now().toISOString() });
      expect(await reconcileTaskSchedules(other,{ reconcile: apply },clock)).toBe(1);
      expect(observed).toBe("absent");
      expect(await f.db.collection("task_schedules").findOne({})).toMatchObject({ observedRevision: 2 });
      if (order === "after retention") expect(await retireTaskSchedules(other,owner,clock,{
        dryRun: false,retentionMs: 60000,status: "cancelled",limit: 1 })).toMatchObject({ compacted: 0 });
    } finally { allowFirst.release(); allowSecond.release(); await other.close(); await f.close(); }
  },90000);

it("recovers a committed task, rolls back before commit and fences duplicate confirmations and stale writes", async () => {
  const f = await testDatabase();
  const other = await MongoInfrastructure.open(testSettings(f.database));
  try {
    await f.db.collection("iam_organisations").insertOne(organisationFixture());
    const before = await migrationStatus(f.db);
    expect(before?.applied[9]).toMatchObject({ version: 10,id: "010-durable-tasks-and-artifacts",checksum: "1c1ab012d43df156c7bc65190f7661918000cf91bff77c845081f5bd871b3dee" });
    await applyMigrations(f.runtime,clock);
    expect(await migrationStatus(f.db)).toEqual(before);
    await verifyIndexes(f.db);
    const first = initial("one");
    await expect(f.runtime.transaction("interrupted-task",async tx => {
      const repo = await MongoTriggers.open(tx,owner);
      expect(await repo.commit(first,0,event("rollback","one"),() => true)).toBe(true);
      throw Error("interrupt");
    })).rejects.toThrow();
    expect(await f.db.collection("task_triggers").countDocuments()).toBe(0);
    expect(await f.db.collection("task_schedules").countDocuments()).toBe(0);
    expect(await f.db.collection("audit_events").countDocuments()).toBe(0);
    const create = (runtime: MongoInfrastructure, id: string) => runtime.transaction("confirm",async tx => {
      const repo = await MongoTriggers.open(tx,owner);
      return repo.commit(initial(id),0,event("confirm-"+id,id),() => true);
    });
    const results = await Promise.allSettled([create(f.runtime,"one"),create(other,"two")]);
    expect(results.filter(r => r.status === "fulfilled" && r.value)).toHaveLength(1);
    const id = (await other.transaction("recover", async tx => (await MongoTriggers.open(tx,owner)).taskSummaries()))[0]!.id;
    expect(await other.transaction("other-owner",async tx => (await MongoTriggers.open(tx,{ ...owner,ownerId: "outsider" })).task(id))).toBeNull();
    const mutate = (runtime: MongoInfrastructure, status: "paused" | "cancelled") => runtime.transaction("lifecycle",async tx => {
      const repo = await MongoTriggers.open(tx,owner), task = repo.task(id)!;
      task.definition.status = status; task.definition.revision = 2; task.definition.nextDue = null;
      return repo.commit(task,1,event(status,id),() => true);
    });
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(done => { entered = done; }), wait = new Promise<void>(done => { release = done; });
    const inFlight = reconcileTaskSchedules(f.runtime,{ async reconcile(row) {
      entered(); await wait; return { revision: row.revision,state: row.state };
    } },clock);
    await started;
    try {
      const changes = await Promise.all([mutate(f.runtime,"paused"),mutate(other,"cancelled")]);
      expect(changes.filter(Boolean)).toHaveLength(1);
      expect(await reconcileTaskSchedules(other,{ reconcile: async () => { throw Error("Already claimed"); } },clock)).toBe(0);
    } finally { release(); }
    expect(await inFlight).toBe(0);
    expect(await f.db.collection("task_schedules").findOne({})).toMatchObject({ claimUntil: null,observedRevision: null,nextCheckAt: timestamp });
    await f.runtime.transaction("edit-history",async tx => {
      const repo = await MongoTriggers.open(tx,owner), task = repo.task(id)!;
      task.definition.revision++; task.task!.versions[0]!.configuration.name = "substituted";
      expect(await repo.commit(task,2,event("invalid",id),() => true)).toBe(false);
    });
    let attempts = 0;
    const provider = { async reconcile(desired: import("../src/task-triggers").ScheduleRow["desired"]) {
      if (++attempts === 1) throw Error("unknown acknowledgement");
      return { revision: desired.revision,state: desired.state };
    } };
    expect(await reconcileTaskSchedules(f.runtime,provider,clock)).toBe(0);
    expect(await reconcileTaskSchedules(other,provider,{ now: () => new Date(Date.parse(timestamp)+6000) })).toBe(1);
    expect(await f.db.collection("task_schedules").findOne({})).toMatchObject({ observedRevision: 2,failures: 0 });
    await taskRepositoryConformance(operation => other.transaction("task-conformance",async tx => operation(await MongoTriggers.open(tx,owner))));
    const later = { now: () => new Date(Date.parse(timestamp)+90000) };
    const policy = { status: "completed" as const,retentionMs: 60000,limit: 16,dryRun: true };
    expect(await retireTaskSchedules(other,owner,later,policy)).toMatchObject({ eligible: 0 });
    await reconcileTaskSchedules(other,provider,later);
    expect(await retireTaskSchedules(other,owner,later,policy)).toMatchObject({ eligible: 1,compacted: 0 });
    expect(await retireTaskSchedules(other,owner,later,{ ...policy,dryRun: false })).toMatchObject({ compacted: 1 });
    expect(await retireTaskSchedules(other,owner,later,{ ...policy,dryRun: false })).toMatchObject({ compacted: 0 });
    const time = { now: () => clock.now().getTime(),elapsed: () => 0 };
    await notificationConformance(operation => other.transaction("delivery-conformance",async tx => operation(await MongoTaskNotifications.open(tx,owner,time))));
    await validateRecords(f.db);
  } finally { await other.close(); await f.close(); }
}, 90000);

it("discards a staged chat reservation when delivery is blocked and preserves the denial across transactions",async () => {
  const f = await testDatabase();
  try {
    await f.db.collection("iam_organisations").insertOne(organisationFixture());
    await taskRepositoryConformance(operation => f.runtime.transaction("seed-task",async tx => operation(await MongoTriggers.open(tx,owner))));
    await notificationConformance(operation => f.runtime.transaction("blocked-delivery",async tx =>
      operation(await MongoTaskNotifications.open(tx,owner,{ now: () => clock.now().getTime(),elapsed: () => 0 }))),"blocked");
  } finally { await f.close(); }
},90000);


it.each(["cancelled","completed"] as const)("repairs a delayed creation after %s retention when the original worker dies", async status => {
  const f = await testDatabase(), abandoned = await MongoInfrastructure.open(testSettings(f.database));
  const peer = await MongoInfrastructure.open(testSettings(f.database));
  let now = Date.parse(timestamp);
  const time = { now: () => new Date(now) };
  const started = gate();
  let enabled = false, lateCreation!: () => void;
  const provider = { async reconcile(row: import("../src/task-triggers").ScheduleRow["desired"]) {
    const changed = enabled;
    enabled = row.state === "enabled";
    return { revision: row.revision, state: row.state, changed };
  } };
  try {
    await f.db.collection("iam_organisations").insertOne(organisationFixture());
    await f.runtime.transaction("create", async tx => {
      const repo = await MongoTriggers.open(tx,owner);
      expect(await repo.commit(initial("late"),0,event("create","late"),() => true)).toBe(true);
    });
    void reconcileTaskSchedules(abandoned,{ async reconcile(row) {
      expect(row.state).toBe("enabled");
      lateCreation = () => { enabled = true; };
      started.release();
      // No acknowledgement or database continuation from this worker, even after the external write.
      return new Promise<never>(() => {});
    } },time);
    await started.wait;
    await abandoned.close();
    await peer.transaction("terminal", async tx => {
      const repo = await MongoTriggers.open(tx,owner), task = repo.task("late")!;
      task.definition.status = status; task.definition.revision++; task.definition.nextDue = null;
      expect(await repo.commit(task,1,event("terminal","late"),() => true)).toBe(true);
    });
    const history = await f.db.collection("task_triggers").findOne({});
    now += 60001;
    expect(await reconcileTaskSchedules(peer,provider,time)).toBe(1);
    expect(await retireTaskSchedules(peer,owner,time,{ dryRun: false,retentionMs: 60000,status,limit: 1 }))
      .toMatchObject({ compacted: 1 });
    const tombstone = await f.db.collection("task_schedules").findOne({});
    expect(tombstone?.desired).toMatchObject({ state: "absent", revision: 2 });
    expect(tombstone?.desired).not.toHaveProperty("schedule");
    lateCreation();
    now += 300000;
    const restarted = await MongoInfrastructure.open(testSettings(f.database));
    try {
      expect(await reconcileTaskSchedules(restarted,{ async reconcile() { throw Error("private provider diagnostic"); } },time)).toBe(0);
      expect(enabled).toBe(true);
      now += 2000;
      const claimed = gate(), release = gate();
      const repair = reconcileTaskSchedules(restarted,{ async reconcile(row) {
        claimed.release(); await release.wait; return provider.reconcile(row);
      } },time);
      await claimed.wait;
      try { expect(await reconcileTaskSchedules(peer,provider,time)).toBe(0); }
      finally { release.release(); }
      expect(await repair).toBe(1);
      expect(enabled).toBe(false);
      const audit = f.db.collection("audit_events");
      const count = await audit.countDocuments();
      now += 3600000;
      expect(await reconcileTaskSchedules(peer,provider,time)).toBe(1);
      expect(await audit.countDocuments()).toBe(count);
      expect(await audit.countDocuments({ action: "trigger:schedule_retention" })).toBe(1);
      expect(await f.db.collection("task_triggers").findOne({})).toEqual(history);
      expect(await f.db.collection("task_schedules").findOne({})).toMatchObject({ observedRevision: 2, failures: 0 });
      await validateRecords(f.db);
    } finally { await restarted.close(); }
  } finally { await peer.close(); await abandoned.close(); await f.close(); }
},90000);

it("installs and verifies all task indexes through the registry and rejects invalid stored rows", async () => {
  const f = await testDatabase(false);
  try {
    await applyMigrations(f.runtime,clock);
    const indexes = [...taskIndexes,...taskDeliveryIndexes];
    const groups = new Set(indexes.map(i => i.collection));
    expect(groups.size).toBe(8);
    expect(taskIndexes).toHaveLength(12);
    expect(indexes).toHaveLength(13);
    for (const name of groups) {
      const actual = (await f.db.collection(name).indexes()).filter(i => i.name !== "_id_");
      const required = indexes.filter(i => i.collection === name);
      expect(actual).toHaveLength(required.length);
      for (const spec of required) {
        const index = actual.find(i => i.name === spec.name);
        expect(Object.entries(index!.key)).toEqual(spec.keys.map(k => [k,1]));
        expect(Boolean(index!.unique)).toBe(spec.unique);
      }
      const table = f.db.collection(name);
      const invalid = await table.insertOne({ schemaVersion: 1, id: "invalid-fixture" });
      await expect(validateRecords(f.db)).rejects.toMatchObject({ code: "invalid_record" });
      await table.deleteOne({ _id: invalid.insertedId });
    }
    const applied = await migrationStatus(f.db);
    expect(applied?.applied.at(-1)).toMatchObject({ id: "014-durable-task-delivery" });
    await applyMigrations(f.runtime,clock);
    expect(await migrationStatus(f.db)).toEqual(applied);

    const id = "retained-delivery", deliveries = f.db.collection("task_deliveries");
    const retained = { ...owner,id,schemaVersion: 1,revision: 1,readAt: null,delivery: { id: "delivery-"+id,notificationId: id,
      status: "pending",reason: null,attempts: 0,lastAttemptAt: null,nextAttemptAt: null,reference: null,
      history: [{ at: timestamp,status: "pending",reason: null }] } };
    await deliveries.insertOne(retained);
    const registry = f.db.collection<{ _id: string; applied: NonNullable<typeof applied>["applied"]; outcome: string }>("schema_control");
    const preceding = applied!.applied.slice(0,-1);
    await deliveries.dropIndex("due_task_delivery");
    await registry.updateOne({ _id: "registry" },{ $set: { applied: preceding } });
    await applyMigrations(f.runtime,clock);
    expect(await deliveries.findOne({ id })).toMatchObject(retained);
    expect((await migrationStatus(f.db))?.applied).toEqual(applied?.applied);

    // Represent an interrupted index build whose index committed before its registry entry.
    await registry.updateOne({ _id: "registry" },{ $set: { applied: preceding,outcome: "failed" } });
    await applyMigrations(f.runtime,clock);
    expect(await deliveries.findOne({ id })).toMatchObject(retained);
    expect((await migrationStatus(f.db))?.applied).toEqual(applied?.applied);
    const schedules = f.db.collection("task_schedules");
    await schedules.dropIndex("due_schedule");
    await expect(verifyIndexes(f.db)).rejects.toMatchObject({ code: "incompatible_index" });
    await schedules.createIndex({ id: 1 },{ name: "due_schedule" });
    await expect(verifyIndexes(f.db)).rejects.toMatchObject({ code: "incompatible_index" });
  } finally { await f.close(); }
},30000);
