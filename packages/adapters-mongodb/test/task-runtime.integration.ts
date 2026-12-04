import { expect, it } from "vitest";
import { notificationConformance, taskRepositoryConformance } from "./task-conformance";
import { MongoTaskNotifications } from "../src/task-notifications";
import { MongoInfrastructure } from "../src/connection";
import { migrationStatus, prepareTaskIntegrationSchema, validateRecords, verifyTaskIndexes } from "../src/migrations";
import { decode } from "../src/schema";
import { MongoTriggers, reconcileTaskSchedules } from "../src/task-triggers";
import { testDatabase, testSettings } from "./database";
import { clock, timestamp } from "./fixtures";
import { event, initial, owner } from "./task-fixture";

it("upgrades populated 008, recovers a committed task, rolls back before commit and fences duplicate confirmations and stale writes", async () => {
  const f = await testDatabase();
  const other = await MongoInfrastructure.open(testSettings(f.database));
  try {
    await f.db.collection("iam_organisations").insertOne(decode("iam_organisations",{ id: owner.organisationId,
      name: "Fixture",slug: "fixture", status: "active",connectorPolicy: { allowIndependentConnectors: true },
      publicationPolicy: { requireIndependentReview: false },createdAt: timestamp,updatedAt: timestamp,
      schemaVersion: 1,revision: 1,fence: 1,singleton: "organisation" }));
    const before = await migrationStatus(f.db);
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
    const changes = await Promise.all([mutate(f.runtime,"paused"),mutate(other,"cancelled")]);
    expect(changes.filter(Boolean)).toHaveLength(1);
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
    await notificationConformance(operation => other.transaction("delivery-conformance",async tx => operation(await MongoTaskNotifications.open(tx,owner,
      { now: () => clock.now().getTime(),elapsed: () => 0 }))));
    await validateRecords(f.db);
  } finally { await other.close(); await f.close(); }
}, 90000);
