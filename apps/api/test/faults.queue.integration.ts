import { expect,it } from "vitest";
import { MongoExecutionOutbox,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { QueueFailure } from "@agentcontext/adapters-sqs";
import type { ExecutionNotificationQueue } from "@agentcontext/ports/execution";
import { clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { latch } from "./iam-fixture";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { disposableQueue } from "../../../packages/adapters-sqs/test/local";
import { composeExecution } from "./queue-model";
import { startFixture } from "./queue-execution-fixture";
import { consumeOne,publishOne,ServiceSettings } from "../src/queue-services";

it("recovers real send and delete ambiguity with one logical run and a single provider dispatch",async () => {
  const f = await startFixture(), local = await disposableQueue();
  const config = testSettings(f.database);
  const trace: string[] = [];
  const db = await MongoInfrastructure.open({ ...config,appName: "m65-publication-commit" },d => {
    if (d.operation === "outbox-settle" && d.commitAttempts > 1) trace.push("commit_retried");
  });
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "uncertain" });
    let now = clock.now().getTime(),sent = 0,deleted = 0;
    const outbox = new MongoExecutionOutbox(db,{ now: () => new Date(now) });
    const transport: ExecutionNotificationQueue = {
      async publish(message,id) {
        const result = await local.queue.publish(message,id);
        if (++sent === 1) throw new QueueFailure("unknown");
        return result;
      },
      async poll(signal) {
        const item = await local.queue.poll(signal);
        return item && item !== "invalid" ? { ...item,acknowledge: async () => {
          await item.acknowledge(); if (++deleted === 1) throw new QueueFailure("unknown");
        } } : item;
      }
    };
    const d = { outbox,queue: transport,identity: "test-publisher",event: (name: string) => trace.push(name),
      random: () => 0,config: ServiceSettings.parse({ backoffMs: 200,publicationAttempts: 2 }),runtime: f.runtime,execution: composeExecution(f.runtime) };
    expect(await publishOne(d)).toBe(true);
    expect(await publishOne(d)).toBe(false);
    const found = await f.db.collection("exec_outbox").findOne({});
    expect(found).toMatchObject({ status: "pending",error: "unknown_send",attempts: 1,dueMs: now+100 });
    now += 100;
    await publishOne({ ...d,barrier: async point => {
      if (point === "after-send") await db.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },
        data: { failCommands: ["commitTransaction"],appName: "m65-publication-commit",errorCode: 64,errorLabels: ["UnknownTransactionCommitResult"] } });
    } });
    const signal = new AbortController().signal;
    await consumeOne(d,signal); await consumeOne(d,signal);
    expect(trace).toEqual(expect.arrayContaining(["commit_retried","acknowledgement_unknown","acknowledged"]));
    expect(await f.db.collection("exec_records").findOne({ executionId: e.id })).toMatchObject({ epoch: 1,value: { status: "succeeded",workerAttempts: 1 } });
    expect(await f.db.collection("fixture_model_entries").countDocuments({})).toBe(1);
    expect(await f.db.collection("exec_outbox").findOne({})).toMatchObject({ status: "published",attempts: 2,logicalId: found!.logicalId });
    expect(await f.execution.store.reconcileDelivery(e.id,2,"inspect-terminal")).toBe("terminal");
  } finally {
    await db.db.admin().command({ configureFailPoint: "failCommand",mode: "off" });
    await db.close(); await local.close(); await f.close();
  }
},30000);

it("rolls back failed claim and retry writes without losing the original publisher epoch",async () => {
  const f = await startFixture();
  const appName = "rollback-"+f.database.slice(-12);
  const writer = await MongoInfrastructure.open({ ...testSettings(f.database),appName,retries: 0 });
  const outbox = new MongoExecutionOutbox(writer,clock);
  const failNextWrite = () => writer.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },
    data: { appName,failCommands: ["update"],errorCode: 2 } });
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "publication-rollback" });
    const intent = () => f.db.collection("exec_outbox").findOne({ executionId: e.id });
    const pending = await intent();
    await failNextWrite();
    await expect(outbox.claim("publisher",1000,2)).rejects.toThrow();
    expect(await intent()).toEqual(pending);
    const claim = await outbox.claim("publisher",1000,2);
    if (!claim) throw Error("Expected the original pending intent");
    const claimed = await intent();
    await failNextWrite();
    const retry = { status: "pending" as const,error: "unknown_send" as const,delayMs: 500 };
    await expect(outbox.settle(claim,retry)).rejects.toThrow();
    expect(await intent()).toEqual(claimed);
    expect(await outbox.settle(claim,retry)).toBe(true);
    expect(await intent()).toMatchObject({ status: "pending",attempts: 1,epoch: 1,dueMs: clock.now().getTime()+500 });
  } finally {
    await writer.db.admin().command({ configureFailPoint: "failCommand",mode: "off" });
    await writer.close(); await f.close();
  }
},20000);

it("captures delivery identity, publication ownership and receipt capabilities before waiting",async () => {
  const f = await startFixture(),local = await disposableQueue();
  const entered = latch(),release = latch();
  try {
    const original = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "original" });
    const other = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "other" });
    const found = await f.db.collection("exec_outbox").findOne({ executionId: original.id });
    const another = await f.db.collection("exec_outbox").findOne({ executionId: other.id });
    const route = { executionId: original.id,simulationGeneration: 1 };
    await local.queue.publish(route,found!.logicalId);
    const receipt = await local.queue.poll();
    if (!receipt || receipt === "invalid") throw Error("Missing delivery");
    let hijacked = false;
    const mutable = { ...receipt,message: route };
    const outbox = new MongoExecutionOutbox(f.runtime,clock);
    const processing = consumeOne({ runtime: f.runtime,execution: composeExecution(f.runtime),outbox,
      queue: { poll: async () => mutable,publish: local.queue.publish.bind(local.queue) },identity: "worker",random: () => 0,
      event: () => {},config: ServiceSettings.parse({}),barrier: async p => { if (p === "after-receive") { entered.release(); await release.wait; } }
    },new AbortController().signal);
    await entered.wait;
    route.executionId = other.id;
    mutable.logicalId = another!.logicalId;
    mutable.acknowledge = async () => { hijacked = true; };
    release.release(); await processing;
    expect(hijacked).toBe(false);
    expect(await f.execution.store.findById(original.id)).toMatchObject({ status: "succeeded" });
    expect(await f.execution.store.findById(other.id)).toMatchObject({ status: "queued",workerAttempts: 0 });
    // Skip a terminal unpublished row if it sorts first.
    const claim = await outbox.claim("publisher",1000,2) ?? await outbox.claim("publisher",1000,2);
    if (!claim) throw Error("Expected other admission intent");
    const cmd = { ...claim },evidence = { status: "published" as const,providerId: "accepted" };
    const settling = outbox.settle(cmd,evidence);
    cmd.logicalId = found!.logicalId; cmd.epoch++; evidence.providerId = "substituted";
    expect(await settling).toBe(true);
    expect(await f.db.collection("exec_outbox").findOne({ executionId: other.id })).toMatchObject({ providerId: "accepted" });
  } finally { release.release(); await local.close(); await f.close(); }
},30000);

it("retains definitive failure and exhausted uncertain sends until a specific authorised repair",async () => {
  const f = await startFixture();
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "budget" });
    let now = clock.now().getTime(),attempts = 0;
    const outbox = new MongoExecutionOutbox(f.runtime,{ now: () => new Date(now) });
    const d = { outbox,identity: "publisher",config: ServiceSettings.parse({ publicationAttempts: 2 }),random: () => 0,event: () => {},
      queue: { poll: async () => null,publish: async () => { throw new QueueFailure(++attempts === 1 ? "configuration" : "unknown"); } } };
    await publishOne(d);
    expect(await f.db.collection("exec_outbox").findOne({})).toMatchObject({ status: "failed",error: "configuration",epoch: 1 });
    expect(await f.execution.store.reconcileDelivery(e.id,0,"stale")).toBe("stale");
    expect(await f.execution.store.reconcileDelivery(e.id,1,"approved")).toBe("pending");
    for (let n=0;n<3;n++) { now += 10000; await publishOne(d); }
    expect(attempts).toBe(3);
    expect(await f.db.collection("exec_outbox").findOne({})).toMatchObject({ status: "failed",error: "budget",attempts: 3 });
    expect(await f.execution.store.reconcileDelivery(e.id,1,"approved")).toBe("failed");
  } finally { await f.close(); }
},20000);

it("retires a cancelled unpublished intent without sending and handles a previously sent notification",async () => {
  const f = await startFixture(), local = await disposableQueue();
  try {
    const outbox = new MongoExecutionOutbox(f.runtime,clock);
    for (const publish of [false,true]) {
      const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "cancel-"+String(publish) });
      const d = { outbox,queue: local.queue,identity: "worker",config: ServiceSettings.parse({}),random: () => 0,event: () => {},
        runtime: f.runtime,execution: composeExecution(f.runtime) };
      if (publish) await publishOne(d);
      expect(await f.execution.store.requestCancellation(e.id,1)).toMatchObject({ status: "updated",execution: { status: "cancelled" } });
      if (publish) await consumeOne(d,new AbortController().signal);
      else expect(await publishOne(d)).toBe(false);
      expect(await f.db.collection("exec_outbox").findOne({ executionId: e.id })).toMatchObject({ status: publish ? "published" : "obsolete" });
    }
    expect(await f.db.collection("fixture_model_entries").countDocuments({})).toBe(0);
    expect(await f.db.collection("exec_records").countDocuments({ epoch: 0 })).toBe(2);
  } finally { await local.close(); await f.close(); }
},20000);
