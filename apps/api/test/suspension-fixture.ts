import { expect } from "vitest";
import { MongoSuspensionRecovery } from "@agentcontext/adapters-mongodb";
import { disposableQueue } from "../../../packages/adapters-sqs/test/local";
import { governedJourney,type SuspendedFixture } from "./governed-journey";
import { reconcileSuspensions } from "../src/queue-services";

export async function suspended(inspect: (s: SuspendedFixture) => Promise<void>) {
  const local = await disposableQueue();
  try { await governedJourney("suspension-inspection",local.queue,inspect); } finally { await local.close(); }
}
export const record = (s: SuspendedFixture) => s.f.db.collection("exec_records").findOne({ executionId: s.id });
export const recovery = (s: SuspendedFixture) => new MongoSuspensionRecovery(s.f.runtime,s.services.execution.clock,s.services.execution.ids);
export const decision = (s: SuspendedFixture,decision: "denied"|"approved") =>
  s.review.resolve(s.id,s.approvalId,{ expectedRevision: 1,decision,reason: "reviewed" });
export async function pass(s: SuspendedFixture,overrides: Partial<Parameters<typeof reconcileSuspensions>[0]> = {}) {
  const events: string[] = [];
  await reconcileSuspensions({ ...s.services,event: (name,f) => events.push(f?.classification ?? name),...overrides },new AbortController().signal);
  return events;
}
export async function terminal(s: SuspendedFixture,code: string) {
  const db = s.f.db,scope = { executionId: s.id };
  const row = await record(s);
  expect(row).toMatchObject({ value: { revision: 4,workerAttempts: 1,status: "failed",terminalOutcome: { code },budget: { tokens: { consumed: 48,reserved: 0 } } } });
  expect(row).not.toHaveProperty("recovery");
  expect(await db.collection("audit_events").countDocuments({ resourceId: s.id,action: "execution:recover" })).toBe(1);
  expect(await db.collection("exec_events").countDocuments({ ...scope,"value.type": "failed" })).toBe(1);
  expect(await db.collection("exec_traces").countDocuments({ ...scope,"value.detail.kind": "execution","value.detail.state": "failed" })).toBe(1);
  for (const name of ["exec_invocations","exec_models","exec_model_results","exec_approvals"]) expect(await db.collection(name).countDocuments(scope),name).toBe(1);
  expect(await db.collection("exec_approvals").findOne(scope)).toMatchObject({ value: { id: s.approvalId,consumption: null } });
  expect(await db.collection("exec_checkpoints").countDocuments(scope)).toBeGreaterThan(0);
  expect(await db.collection("exec_attempts").countDocuments(scope)).toBe(0);
  expect(await db.collection("exec_evidence").countDocuments(scope)).toBe(0);
  expect(await db.collection("exec_content").countDocuments({ ...scope,kind: "result" })).toBe(0);
  expect(s.entries()).toBe(1); expect(s.issues()).toBe(0);
}
