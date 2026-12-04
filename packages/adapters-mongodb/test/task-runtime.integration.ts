import { expect, it } from "vitest";
import { notificationConformance, taskRepositoryConformance } from "./task-conformance";
import { MongoTaskNotifications } from "../src/task-notifications";
import { retireTaskSchedules } from "../src/task-retention";
import { MongoInfrastructure } from "../src/connection";
import { migrationStatus, prepareTaskIntegrationSchema, validateRecords, verifyTaskIndexes } from "../src/migrations";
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
      await prepareTaskIntegrationSchema(f.runtime);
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
          dryRun: false,retentionMs: 60000,status: "cancelled",limit: 1 })).toMatchObject({ removed: 1 });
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
        dryRun: false,retentionMs: 60000,status: "cancelled",limit: 1 })).toMatchObject({ removed: 1 });
    } finally { allowFirst.release(); allowSecond.release(); await other.close(); await f.close(); }
  },90000);

it("stages task DDL over populated 009, recovers a committed task, rolls back before commit and fences duplicate confirmations and stale writes", async () => {
  const f = await testDatabase();
  const other = await MongoInfrastructure.open(testSettings(f.database));
  try {
    await f.db.collection("iam_organisations").insertOne(organisationFixture());
    const before = await migrationStatus(f.db);
    expect(before?.applied.at(-1)).toMatchObject({ version: 9,id: "009-aws-connector-setup",
      checksum: "6e1605a3e0b31a5ed638103b5be8dc4751d579d96717e584c0039a19736b8450" });
    await prepareTaskIntegrationSchema(f.runtime);
    await prepareTaskIntegrationSchema(f.runtime);
    expect(await migrationStatus(f.db)).toEqual(before);
    await verifyTaskIndexes(f.db);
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
    expect(await retireTaskSchedules(other,owner,later,policy)).toMatchObject({ eligible: 1,removed: 0 });
    expect(await retireTaskSchedules(other,owner,later,{ ...policy,dryRun: false })).toMatchObject({ removed: 1 });
    expect(await retireTaskSchedules(other,owner,later,{ ...policy,dryRun: false })).toMatchObject({ removed: 0 });
    const time = { now: () => clock.now().getTime(),elapsed: () => 0 };
    await notificationConformance(operation => other.transaction("delivery-conformance",async tx => operation(await MongoTaskNotifications.open(tx,owner,time))));
    await validateRecords(f.db);
  } finally { await other.close(); await f.close(); }
}, 90000);

it("discards a staged chat reservation when delivery is blocked and preserves the denial across transactions",async () => {
  const f = await testDatabase();
  try {
    await prepareTaskIntegrationSchema(f.runtime);
    await f.db.collection("iam_organisations").insertOne(organisationFixture());
    await taskRepositoryConformance(operation => f.runtime.transaction("seed-task",async tx => operation(await MongoTriggers.open(tx,owner))));
    await notificationConformance(operation => f.runtime.transaction("blocked-delivery",async tx =>
      operation(await MongoTaskNotifications.open(tx,owner,{ now: () => clock.now().getTime(),elapsed: () => 0 }))),"blocked");
  } finally { await f.close(); }
},90000);
