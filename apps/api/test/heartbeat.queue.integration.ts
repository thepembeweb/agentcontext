import { expect,it } from "vitest";
import { MongoExecutionOutbox } from "@agentcontext/adapters-mongodb";
import { disposableQueue } from "../../../packages/adapters-sqs/test/local";
import { clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { consumeOne,publishOne,ServiceSettings } from "../src/queue-services";
import { startFixture } from "./queue-execution-fixture";
import { composeExecution } from "./queue-model";
import { openDurableExecution } from "../src/durable-execution";
import { latch } from "./iam-fixture";

it.each([false,true])("keeps database and visibility uncertainty independent, visibility failure %s",async visibilityFailure => {
  const f = await startFixture(), local = await disposableQueue();
  const entered = latch(),release = latch(),transportTick = latch(),leaseTick = latch(),lost = latch();
  const events: string[] = [];
  const shutdown = new AbortController();
  let active: Promise<boolean> | undefined;
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "heartbeat" });
    const execution = composeExecution(f.runtime,0,async p => { if (p === "after-provider-entry") { entered.release(); await release.wait; } });
    const outbox = new MongoExecutionOutbox(f.runtime,clock);
    const queue = { publish: local.queue.publish.bind(local.queue),async poll(signal?: AbortSignal) {
      const receipt = await local.queue.poll(signal);
      if (!receipt || receipt === "invalid") return receipt;
      return { ...receipt,visibility: async (s: number) => {
        if (visibilityFailure) throw Error("Simulated lost visibility acknowledgement");
        await receipt.visibility(s);
      } };
    } };
    const d = { queue,outbox,execution,runtime: f.runtime,identity: "heartbeat",random: () => 0,
      config: ServiceSettings.parse({ leaseMs: 1000,renewMs: 200,visibilitySeconds: 2,visibilityRenewMs: 200 }),
      event: (event: string) => { events.push(event);
        if (event === "lease_renewed") leaseTick.release();
        if (event === "lease_lost") lost.release();
        if (event === (visibilityFailure ? "visibility_uncertain" : "visibility_renewed")) transportTick.release();
      } };
    await publishOne(d);
    active = consumeOne(d,shutdown.signal);
    await Promise.all([entered.wait,transportTick.wait,leaseTick.wait]);
    // A real competing host observes expiry at equality and fences off the original epoch.
    const advanced = composeExecution(f.runtime,1000);
    const replacement = await openDurableExecution(f.runtime,f.actor,1,advanced);
    const acquired = await replacement.store.acquireLease(e.id,"replacement",1000);
    expect(acquired.status).toBe("acquired");
    await lost.wait;
    release.release();
    await active;
    const row = await f.db.collection("exec_records").findOne({ executionId: e.id });
    expect(row).toMatchObject({ epoch: 2,lease: { workerId: "replacement" },value: { status: "running" } });
    expect(events).not.toContain("acknowledged");
    expect(await f.db.collection("exec_model_results").countDocuments({})).toBe(0);
    expect(await f.db.collection("fixture_model_entries").countDocuments({})).toBe(1);
    expect(await f.db.collection("exec_models").countDocuments({})).toBe(1);
  } finally { shutdown.abort(); release.release(); await active; await local.close(); await f.close(); }
},30000);

it("settles cancellation during provider work and an in-flight visibility renewal",async () => {
  const f = await startFixture(),local = await disposableQueue();
  const entered = latch(),releaseModel = latch(),changing = latch(),releaseVisibility = latch(),renewed = latch(),lost = latch();
  const shutdown = new AbortController();
  let processing: Promise<boolean> | undefined;
  const events: string[] = [];
  try {
    const execution = composeExecution(f.runtime,0,async point => {
      if (point === "after-provider-entry") { entered.release(); await releaseModel.wait; }
    });
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "cancel-issued" });
    const queue = { publish: local.queue.publish.bind(local.queue),async poll(signal?: AbortSignal) {
      const receipt = await local.queue.poll(signal);
      if (!receipt || receipt === "invalid") return receipt;
      return { ...receipt,visibility: async (seconds: number) => {
        await receipt.visibility(seconds);
        if (seconds === 2) { changing.release(); await releaseVisibility.wait; }
      } };
    } };
    const d = { runtime: f.runtime,queue,outbox: new MongoExecutionOutbox(f.runtime,clock),execution,identity: "cancellable-worker",
      random: () => 0,config: ServiceSettings.parse({ leaseMs: 1000,renewMs: 200,visibilitySeconds: 2,visibilityRenewMs: 200 }),
      event(name: string) { events.push(name); if (name === "lease_renewed") renewed.release(); if (name === "lease_lost") lost.release(); } };
    await publishOne(d);
    processing = consumeOne(d,shutdown.signal);
    await Promise.all([entered.wait,changing.wait,renewed.wait]);
    const running = await f.execution.store.findById(e.id);
    expect(await f.execution.store.requestCancellation(e.id,running.revision)).toMatchObject({ status: "updated" });
    await lost.wait;
    releaseModel.release(); releaseVisibility.release();
    await processing;
    expect(events).not.toContain("acknowledged");
    const intent = await f.db.collection("exec_outbox").findOne({ executionId: e.id });
    await queue.publish({ executionId: e.id,simulationGeneration: 1 },intent!.logicalId);
    await consumeOne(d,shutdown.signal);
    expect(await f.execution.store.findById(e.id)).toMatchObject({ status: "cancelled",workerAttempts: 1 });
    expect(events).toContain("acknowledged");
    expect(await f.db.collection("fixture_model_entries").countDocuments({})).toBe(1);
    expect(await f.db.collection("exec_model_results").countDocuments({})).toBe(0);
  } finally {
    shutdown.abort(); releaseModel.release(); releaseVisibility.release(); await processing; await local.close(); await f.close();
  }
},30000);
