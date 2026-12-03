import { fork } from "node:child_process";
import { once } from "node:events";
import { expect,it } from "vitest";
import { MongoExecutionOutbox } from "@agentcontext/adapters-mongodb";
import { InMemoryExecutionQueue } from "@agentcontext/adapters-mock/execution";
import type { QueueSettings } from "@agentcontext/adapters-sqs";
import { clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { disposableQueue } from "../../../packages/adapters-sqs/test/local";
import { startFixture } from "./queue-execution-fixture";
import { composeExecution } from "./queue-model";
import { openDurableExecution } from "../src/durable-execution";

function child(db: string,config: QueueSettings,role: string,point = "",ms = 0) {
  const proc = fork(new URL("./queue-child.ts",import.meta.url),[db,JSON.stringify(config),role,point,String(ms)],
    { execArgv: ["--import","tsx"],stdio: ["ignore","ignore","inherit","ipc"] });
  const events: string[] = [];
  let notify = () => {};
  const exit = once(proc,"exit").then(([code]) => {
    events.push("exit-"+String(code)); notify();
  });
  proc.on("message",m => {
    const data = m as { point?: string; event?: string; handled?: boolean; events?: string[] };
    if (data.point) events.push(data.point);
    if (data.event) events.push(data.event);
    if (data.events) events.push(...data.events);
    notify();
  });
  return { async wait(name: string) {
    while (!events.includes(name)) {
      if (events.some(e => e.startsWith("exit-"))) throw Error("Missing process evidence "+name+" "+events.join(","));
      await new Promise<void>(resolve => { notify = resolve; });
    }
  }, async finish() { await exit; expect(events).toContain("exit-0"); return events; },
    async kill() { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); await exit; },
    resume() { proc.send({ release: true }); } };
}

it.each(["after-checkpoint","after-reservation","after-provider-entry","before-delete"])("recovers the original graph and queue delivery after OS termination at %s",async cut => {
  const f = await startFixture();
  const local = await disposableQueue();
  const processes: ReturnType<typeof child>[] = [];
  const spawn = (role: string,point = "",offset = 0) => {
    const proc = child(f.database,local.config,role,point,offset);
    processes.push(proc); return proc;
  };
  try {
    const input = { agentProfileId: "agent",idempotencyKey: "same" };
    const a = await f.execution.admit(input);
    expect((await f.execution.admit(input)).id).toBe(a.id);
    if (cut === "after-checkpoint") {
      const original = spawn("publisher","after-send");
      await original.wait("after-send");
      const competing = spawn("publisher");
      expect(await competing.finish()).not.toContain("publication_attempt");
      await original.kill();
    }
    expect(await spawn("publisher","",1001).finish()).toContain("published");
    const gate = spawn("worker",cut,1002);
    await gate.wait(cut);
    if (cut !== "before-delete") await gate.wait("heartbeat-at-rest");
    if (cut === "after-checkpoint") {
      await gate.wait("lease_renewed");
      await gate.wait("visibility_renewed");
      const other = await spawn("worker","",1003).finish();
      expect(other).toContain("worker_outcome-busy");
      expect(await f.db.collection("exec_records").findOne({ executionId: a.id })).toMatchObject({ epoch: 1,claimed: true });
    }
    await gate.kill();
    if (cut === "after-provider-entry" || cut === "after-reservation") {
      const recovery = await openDurableExecution(f.runtime,f.actor,1,composeExecution(f.runtime,2500));
      expect(await recovery.store.reconcileDelivery(a.id,1,"redrive-unresolved")).toBe("unresolved");
    }
    const takeover = spawn("worker","",2500);
    // Each killed receipt has a bounded visibility timeout. A new poll may legitimately be empty.
    if (!(await takeover.finish()).includes("acknowledged")) expect(await spawn("worker","",2501).finish()).toContain("acknowledged");
    const record = await f.db.collection("exec_records").findOne({ executionId: a.id });
    const success = cut === "after-checkpoint" || cut === "before-delete";
    expect(record?.value.status,JSON.stringify(record?.value.terminalOutcome)).toBe(success ? "succeeded" : "failed");
    const leases = (await f.db.collection("exec_traces").find({ executionId: a.id,"value.detail.kind": "lease" }).toArray()).map(r => r.value.detail);
    expect(record?.epoch,JSON.stringify(leases)).toBe(cut === "before-delete" ? 1 : 2);
    expect(record?.firstClaimMs).toBe(clock.now().getTime()+1002);
    for (const [name,count] of Object.entries({ exec_records: 1,exec_starts: 1,exec_outbox: 1,exec_models: 1,
      fixture_model_entries: cut === "after-reservation" ? 0 : 1,exec_model_results: success ? 1 : 0 })) {
      expect(await f.db.collection(name).countDocuments({}),name).toBe(count);
    }
    const publications = cut === "after-checkpoint" ? 2 : 1;
    expect(await f.db.collection("exec_outbox").findOne({})).toMatchObject({ status: "published",attempts: publications,epoch: publications });
    expect(await f.db.collection("exec_checkpoints").countDocuments({})).toBeGreaterThan(0);
    expect(record?.value.budget.tokens.unknownUsage).toBe(!success);
  } finally {
    await Promise.all(processes.map(p => p.kill())); await local.close(); await f.close();
  }
},90000);

it.each(["before-send","after-publication-commit"])("recovers publication across OS death at %s",async point => {
  const f = await startFixture(),local = await disposableQueue();
  let process: ReturnType<typeof child> | undefined;
  try {
    await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "publisher-cut" });
    process = child(f.database,local.config,"publisher",point);
    await process.wait(point);
    await process.kill();
    const replacement = child(f.database,local.config,"publisher","",1001);
    const events = await replacement.finish();
    const attempts = point === "before-send" ? 2 : 1;
    expect(events.includes("published")).toBe(point === "before-send");
    expect(await f.db.collection("exec_outbox").findOne({})).toMatchObject({ status: "published",attempts });
    const received = await local.queue.poll();
    if (!received || received === "invalid") throw Error("Missing committed notification");
    await received.acknowledge();
    expect(await local.queue.poll()).toBeNull();
    expect(await f.db.collection("exec_records").countDocuments({ epoch: 0 })).toBe(1);
  } finally { await process?.kill(); await local.close(); await f.close(); }
},30000);

it("rolls back admission on intent conflict and requires an authorised operation for a pre-outbox queued record",async () => {
  const f = await startFixture();
  try {
    const a = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "accepted" });
    const row = await f.db.collection("exec_outbox").findOne({ executionId: a.id });
    expect(row?.kind).toBe("admission");
    // A conflicting unique index deterministically rejects the next intent insert.
    await f.db.collection("exec_outbox").createIndex({ kind: 1 },{ unique: true,name: "fixture_reject_second" });
    await expect(f.execution.admit({ agentProfileId: "agent",idempotencyKey: "rejected" })).rejects.toThrow();
    for (const name of ["exec_records","exec_starts","exec_outbox","exec_events"]) expect(await f.db.collection(name).countDocuments({})).toBe(1);
    await f.db.collection("exec_outbox").deleteOne({ executionId: a.id });
    expect(await f.execution.store.reconcileDelivery(a.id,0,"upgrade")).toBe("pending");
    expect(await f.execution.store.reconcileDelivery(a.id,0,"upgrade")).toBe("pending");
    expect(await f.db.collection("exec_outbox").findOne({})).toMatchObject({ kind: "recovery",revision: 1 });
    const outbox = new MongoExecutionOutbox(f.runtime,clock);
    const claim = await outbox.claim("original",1000,2);
    if (!claim) throw Error("Missing claim");
    const later = new MongoExecutionOutbox(f.runtime,{ now: () => new Date(clock.now().getTime()+1001) });
    expect(await later.claim("replacement",1000,2)).toMatchObject({ epoch: 2,attempts: 2 });
    expect(await later.settle(claim,{ status: "published",providerId: "old" })).toBe(false);
  } finally { await f.close(); }
},30000);

it("routes malformed bodies to the emulator DLQ and keeps execution disposition independent",async () => {
  const local = await disposableQueue();
  try {
    await local.poison();
    expect(await local.queue.poll()).toBe("invalid");
    await expect.poll(async () => {
      await local.unhidePoison();
      return (await local.queue.health()).deadLettered;
    },{ timeout: 12000 }).toBe(1);
    expect((await local.deadLetter())?.Body).toBe("invalid");
  } finally { await local.close(); }
},20000);

it.each(["memory","sqs"])("shares publication, receipt, retry and acknowledgement semantics with %s",async kind => {
  const local = kind === "sqs" ? await disposableQueue() : null;
  const memory = new InMemoryExecutionQueue();
  const message = { executionId: "once",simulationGeneration: 1 };
  const logical = "a".repeat(64);
  try {
    if (local) await local.queue.publish(message,logical); else await memory.enqueue(message);
    async function receive() {
      if (local) return local.queue.poll();
      const d = await memory.receive();
      return d && { ...d,visibility: () => memory.retry(d.deliveryId),acknowledge: () => memory.acknowledge(d.deliveryId) };
    }
    const first = await receive();
    if (!first || first === "invalid") throw Error("Expected first receipt");
    expect(first.message).toEqual(message);
    await first.visibility(0);
    const retry = await receive();
    if (!retry || retry === "invalid") throw Error("Expected second receipt");
    expect(retry.attempt).toBe(2);
    await retry.acknowledge();
    expect(await receive()).toBeNull();
  } finally { await local?.close(); }
},15000);
