import { expect,it } from "vitest";
import { IamState } from "@agentcontext/adapters-mongodb";
import { decision,pass,record,recovery,suspended } from "./suspension-fixture";

it.each(["contiguous","gap"])("continues ordered %s authority history across bounded passes",async mode => suspended(async s => {
  const actor = s.host.store.actor,original = (await record(s))!,start = original.authorityRevision;
  const changes = s.f.db.collection("iam_changes");
  async function unrelated(n: number) {
    await s.f.runtime.transaction("unrelated-authority",async tx => {
      await new IamState(tx,actor.organisationId).change({ organisationId: actor.organisationId,workspaceId: actor.workspaceId,
        id: "irrelevant-"+n,actorId: actor.principalId,requestId: "irrelevant",resourceType: "user",resourceId: "someone-else",
        timestamp: original.value.createdAt,action: "user:update",outcome: "success",metadata: {} },{ principalId: "someone-else" });
    });
  }
  for (let i=0;i<65;i++) await unrelated(i);
  const scope = { executionId: s.id,operationId: "continuation" };
  const read = () => s.f.db.collection("exec_continuity").findOne(scope);
  expect(await pass(s)).toContain("suspension_pending");
  const first = (await read())!;
  expect(first).toMatchObject({ start,scanned: start+32,watermark: start+65,outcome: "pending",sessionId: actor.sessionId });
  await unrelated(66);
  if (mode === "gap") expect((await changes.deleteOne({ organisationId: actor.organisationId,revision: first.scanned+2 })).deletedCount).toBe(1);
  s.setTime((await record(s))!.recovery.dueMs);
  if (mode === "gap") {
    expect(await pass(s)).toContain("suspension_gap");
    expect(await read()).toMatchObject({ pinHash: first.pinHash,scanned: first.scanned+1,watermark: first.watermark,outcome: "gap" });
    const next = (await record(s))!.recovery;
    s.setTime(next.dueMs);
    expect(await pass(s)).toContain("suspension_gap");
    expect((await record(s))!.recovery.dueMs-next.dueMs).toBe(2*s.services.config.backoffMs);
    await expect(decision(s,"approved")).rejects.toThrow();
  } else {
    expect(await pass(s)).toContain("suspension_pending");
    expect(await read()).toMatchObject({ pinHash: first.pinHash,scanned: start+64,watermark: first.watermark });
    s.setTime((await record(s))!.recovery.dueMs);
    expect(await pass(s)).toContain("suspension_pending");
    expect(await read()).toMatchObject({ scanned: start+65,watermark: first.watermark });
    s.setTime((await record(s))!.recovery.dueMs);
    expect(await pass(s)).toContain("suspension_waiting-human");
    expect(await read()).toMatchObject({ pinHash: first.pinHash,scanned: start+66,watermark: start+66 });
    await decision(s,"approved");
    expect(await s.host.store.resume(s.id,3)).toMatchObject({ status: "updated",execution: { status: "queued" } });
  }
  expect(await s.f.db.collection("audit_events").countDocuments({ resourceId: s.id,action: "execution:recover" })).toBe(0);
  expect(s.entries()).toBe(1); expect(s.issues()).toBe(0);
}),60000);

it("selects every due suspension in order within a shared candidate budget",async () => suspended(async s => {
  const start = s.services.execution.clock.now().getTime(),ids = [s.id],db = s.f.db;
  for (let n=1;n<6;n++) { s.setTime(start+n*10000); ids.push(await s.suspendAnother("fair-"+n)); }
  for (const n of [2,5]) {
    const row = await db.collection("exec_approvals").findOne({ executionId: ids[n] });
    await s.review.resolve(ids[n]!,row!.value.id,{ decision: "denied",expectedRevision: 1,reason: "reviewed" });
  }
  await s.host.store.requestCancellation(ids[3]!,3);
  // Genuine missing native evidence in the earliest suspension keeps it fail-closed.
  await db.collection("exec_pending").deleteOne({ executionId: ids[0],"write.channel": "__interrupt__" });
  s.setTime(start+100000);
  expect(await recovery(s).health()).toMatchObject({ due: 5,oldestDueMs: 100000 });
  const plan = await db.collection("exec_records").find({ "value.status": { $in: ["waiting-human","waiting-tool"] },
    $or: [{ "recovery.dueMs": null },{ "recovery.dueMs": { $lte: start+100000 } }] })
    .sort({ "recovery.dueMs": 1,executionId: 1 }).hint("suspension_due").limit(1).explain("executionStats");
  expect(plan.executionStats.nReturned).toBe(1);
  expect(plan.executionStats.totalDocsExamined).toBeLessThanOrEqual(2);
  const config = { ...s.services.config,suspensionCandidates: 2,suspensionConcurrency: 2 };
  const first = await pass(s,{ config });
  expect(first.filter(e => e === "suspension_attempt")).toHaveLength(2);
  expect(first).toContain("suspension_unproven");
  expect(await db.collection("exec_records").findOne({ executionId: ids[1] })).toMatchObject({ value: { terminalOutcome: { code: "APPROVAL_EXPIRED" } } });
  const second = await pass(s,{ config }),third = await pass(s,{ config });
  expect(second.filter(e => e === "suspension_attempt")).toHaveLength(2);
  expect(third.filter(e => e === "suspension_attempt")).toHaveLength(1);
  expect(await recovery(s).health()).toMatchObject({ due: 0 });
  for (const n of [2,5]) expect(await db.collection("exec_records").findOne({ executionId: ids[n] })).toMatchObject({ value: { terminalOutcome: { code: "APPROVAL_DENIED" } } });
  expect((await record(s))!.value.status).toBe("waiting-human");
  expect(await db.collection("exec_records").findOne({ executionId: ids[3] })).toMatchObject({ value: { status: "cancelled" } });
  expect(await db.collection("exec_records").findOne({ executionId: ids[4] })).toMatchObject({ value: { status: "waiting-human" } });
  expect(await db.collection("audit_events").countDocuments({ action: "execution:recover" })).toBe(3);
  expect(s.entries()).toBe(6); expect(s.issues()).toBe(0);
}),120000);
