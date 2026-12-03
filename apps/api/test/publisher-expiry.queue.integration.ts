import { expect,it } from "vitest";
import { MongoExecutionOutbox,MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { testSettings } from "../../../packages/adapters-mongodb/test/database";
import { clock } from "../../../packages/adapters-mongodb/test/fixtures";
import { startFixture } from "./queue-execution-fixture";
import { latch } from "./iam-fixture";

it.each(["published","pending","failed"] as const)("rolls back %s settlement when original ownership expires during the write",async status => {
  const f = await startFixture(),entered = latch(),resume = latch();
  let now = clock.now().getTime();
  const time = { now: () => new Date(now) };
  const writer = new MongoExecutionOutbox(f.runtime,time,async () => { entered.release(); await resume.wait; });
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "expire-write" });
    const claim = (await writer.claim("original",1000,4))!;
    const row = () => f.db.collection("exec_outbox").findOne({ executionId: e.id });
    const original = (await row())!;
    const evidence = status === "published" ? { status,providerId: "original-send" } : { status,error: "unknown_send" as const,delayMs: 500 };
    const settle = writer.settle(claim,evidence);
    try {
      await Promise.race([entered.wait,settle.then(() => { throw Error("Missing write barrier"); })]);
      now = original.dueMs;
    } finally { resume.release(); }
    await expect(settle).rejects.toMatchObject({ code: "conflict" });
    expect(await row()).toEqual(original);
    const fresh = new MongoExecutionOutbox(f.runtime,time);
    expect(await fresh.settle(claim,evidence)).toBe(false);
    now++;
    expect(await fresh.settle(claim,evidence)).toBe(false);
    const next = (await fresh.claim("replacement",1000,4))!;
    expect(next).toMatchObject({ epoch: claim.epoch+1,logicalId: claim.logicalId });
    expect(await fresh.settle(claim,{ status: "published",providerId: "wrong-send" })).toBe(false);
    now += 999;
    expect(await fresh.settle(next,{ status: "published",providerId: "replacement-send" })).toBe(true);
    expect(await row()).toMatchObject({ logicalId: claim.logicalId,owner: null,epoch: next.epoch,settledOwner: next.owner,providerId: "replacement-send" });
    expect(await f.db.collection("exec_outbox").countDocuments({ executionId: e.id })).toBe(1);
  } finally { resume.release(); await f.close(); }
},30000);

it("recognises only the exact committed receipt after uncertain acknowledgement and exclusive expiry",async () => {
  const f = await startFixture();
  const config = { ...testSettings(f.database),appName: "m65-historical-publication",retries: 0 };
  const writer = await MongoInfrastructure.open(config);
  const reader = await MongoInfrastructure.open(testSettings(f.database));
  let now = clock.now().getTime();
  const time = { now: () => new Date(now) };
  try {
    const e = await f.execution.admit({ agentProfileId: "agent",idempotencyKey: "uncertain-settle" });
    const outbox = new MongoExecutionOutbox(writer,time);
    const claim = (await outbox.claim("publisher",1000,3))!;
    now += 999;
    const receipt = { status: "published" as const,providerId: "original-sqs-ack" };
    await f.db.admin().command({ configureFailPoint: "failCommand",mode: { times: 1 },data: { failCommands: ["commitTransaction"],
      appName: config.appName,writeConcernError: { code: 64,errmsg: "test acknowledgement" },errorLabels: ["UnknownTransactionCommitResult"] } });
    await expect(outbox.settle(claim,receipt)).rejects.toMatchObject({ code: "unknown_outcome" });
    await writer.close();
    now += 2;
    const fresh = new MongoExecutionOutbox(reader,time);
    const read = () => reader.db.collection("exec_outbox").findOne({ executionId: e.id });
    // The injected write-concern failure can precede visibility on a majority reader.
    await expect.poll(async () => (await read())?.status).toBe("published");
    const before = await read();
    expect(before).toMatchObject({ status: "published",owner: null,settledOwner: claim.owner,publishedMs: now-2 });
    expect(await fresh.settle(claim,receipt)).toBe(true);
    expect(await fresh.settle({ ...claim,owner: "other" },receipt)).toBe(false);
    expect(await fresh.settle(claim,{ ...receipt,providerId: "substituted" })).toBe(false);
    expect(await read()).toEqual(before);
  } finally { await f.db.admin().command({ configureFailPoint: "failCommand",mode: "off" }); await reader.close(); await writer.close(); await f.close(); }
},30000);
