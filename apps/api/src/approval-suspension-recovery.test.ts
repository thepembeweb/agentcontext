import { afterEach, expect, it, vi } from "vitest";
import { InMemoryApprovals } from "@agentcontext/adapters-mock";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { accept, current } from "./approval-test-fixture";

afterEach(() => vi.restoreAllMocks());

async function suspend() {
  const f = await fixture({ approvals: true, principal: "user-alex", first: "single-tool" });
  await f.state.toolPolicies.save(owner, workspace, { ...demoToolPolicies.allowMetrics,
    subject: { kind: "user", userId: f.actor.principalId }, effect: "approval-required" }, current);
  await f.process();
  const repo = f.state.executionRepository;
  const [row] = repo.waitingApprovals();
  if (!row) throw new Error("Expected the native worker to suspend");
  const decide = (id: string) => f.state.approvals.resolve(owner, workspace, id, accept, current);
  return { ...f, repo, row, decide };
}
type Env = Awaited<ReturnType<typeof suspend>>;
const faults = ["missing checkpoint", "missing write", "malformed", "multiple", "approval ID", "invocation ID", "checkpoint ID",
  "execution ID", "generation", "changed proposal", "missing approval"] as const;
function corrupt(f: Env, fault: typeof faults[number]) {
  // Inject a storage fault into the actual native saver data, after normal suspension. No synthetic waiting handler.
  const chain = f.repo["checkpoints"].get(f.record.id)!.get("")!;
  const cp = chain.history.at(-1)!;
  const writes = f.repo["graphWrites"].get(JSON.stringify([f.record.id, f.record.simulationGeneration, cp.id]))!;
  const i = writes.findIndex(w => w.channel === "__interrupt__"), original = writes[i]!;
  if (i < 0) throw new Error("Expected a persisted native interrupt");
  switch (fault) {
    case "missing checkpoint": chain.history.pop(); break;
    case "missing write": writes.splice(i, 1); break;
    case "multiple": writes.push({ ...original, taskId: "different-task" }); break;
    case "malformed": writes[i] = { ...original, value: {} }; break;
    case "execution ID": Object.assign(cp, { threadId: "other-execution" }); break;
    case "generation": Object.assign(cp, { simulationGeneration: cp.simulationGeneration + 1 }); break;
    case "changed proposal": {
      const envelope = NativeGraphEnvelopeDto.parse(cp.state);
      const state = RuntimeGraphStateDto.parse(envelope.checkpoint.channel_values.data);
      if (state.outcome?.kind !== "tool-calls") throw new Error("Expected a native tool proposal");
      Object.assign(state.outcome.calls[0]!.arguments, { minutes: 45 });
      Object.assign(envelope.checkpoint.channel_values, { data: state });
      Object.assign(cp, { state: envelope });
      break;
    }
    case "missing approval": {
      const list = InMemoryApprovals.prototype.list;
      vi.spyOn(InMemoryApprovals.prototype, "list").mockImplementation(function (this: InMemoryApprovals, ...args) {
        return list.apply(this, args).filter(row => row.id !== f.row.ref.approvalId);
      });
      break;
    }
    default: {
      const ref = { ...f.row.ref };
      if (fault === "approval ID") ref.approvalId += "-other";
      if (fault === "invocation ID") ref.invocationId = "0".repeat(64);
      if (fault === "checkpoint ID") ref.checkpointId += "-other";
      writes[i] = { ...original, value: { id: "native-interrupt", value: ref } };
    }
  }
}

it.each(faults)("rejects %s in an approved native suspension at resolution and final queue CAS", async fault => {
  const f = await suspend();
  await f.decide(f.row.ref.approvalId);
  const authority = await f.state.approvals.resumeAuthority(f.row.execution, f.row.ref);
  corrupt(f, fault);
  expect(f.repo.resolveSuspension(f.row.execution, f.row.ref, "approved", authority).status).not.toBe("updated");
  await f.state.reconcileApprovals(); await f.state.reconcileApprovals();
  expect(await f.inspect()).toMatchObject({ status: "failed", revision: f.row.execution.revision + 1, budget: f.row.execution.budget,
    startedAt: f.row.execution.startedAt, terminalOutcome: { code: "INCOMPATIBLE_CHECKPOINT" } });
  expect(f.state.executionQueue.pendingCount()).toBe(0);
  expect(f.adapter.dispatchCount).toBe(0);
  const audit = await f.state.identity.audit.listByOrganisation(owner.organisationId);
  expect(audit.filter(event => event.action === "approval:consumed")).toHaveLength(0);
  expect((await f.repo.toolInvocations.listInvocations(f.scope))[0]?.attempts).toHaveLength(0);
});

it("isolates a corrupt pending wait while publishing a prior queue retry, resuming another approval and expiring a third wait", async () => {
  const f = await suspend();
  f.advance(150);
  const create = async (actor = f.actor) => (await f.state.executionService.create(actor, workspace, { agentProfileId: f.record.agentProfileId })).id;
  const expired = f.record.id, bad = await create(), retry = await create(), good = await create();
  for (let i = 0; i < 3; i++) await f.process();
  const rows = f.repo.waitingApprovals(), ref = (id: string) => rows.find(r => r.execution.id === id)!.ref;
  await f.decide(ref(retry).approvalId);
  f.state.executionQueue.failNextEnqueue();
  await f.state.reconcileApprovals();
  expect(f.state.executionQueue.pendingCount()).toBe(0);
  await f.decide(ref(good).approvalId);
  const badChain = f.repo["checkpoints"].get(bad)!.get("")!;
  badChain.history.pop();
  const unrelated = await create(owner);
  f.advance(f.record.effectiveLimits.maxDurationMs - 150);
  await Promise.all([f.state.reconcileApprovals(), f.state.reconcileApprovals()]);
  expect((await f.repo.findById(expired))?.terminalOutcome).toMatchObject({ code: "APPROVAL_EXPIRED" });
  expect((await f.repo.findById(bad))?.terminalOutcome).toMatchObject({ code: "INCOMPATIBLE_CHECKPOINT" });
  expect(f.state.executionQueue.pendingCount()).toBe(3);
  for (let i = 0; i < 3; i++) await f.process();
  for (const id of [retry, good, unrelated]) expect((await f.repo.findById(id))?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(3);
});

it.each(["pending", "approved"] as const)("isolates a transient %s IAM failure, then resumes the unchanged original operation", async phase => {
  const f = await suspend();
  if (phase === "approved") await f.decide(f.row.ref.approvalId);
  const require = f.state.authorisation.requireForWrite.bind(f.state.authorisation);
  const outage = vi.spyOn(f.state.authorisation, "requireForWrite").mockImplementation(async (...args) => {
    if (args[0].principalId === f.actor.principalId) throw new Error("IAM read temporarily unavailable");
    return require(...args);
  });
  const other = await f.state.executionService.create(owner, workspace, { agentProfileId: f.record.agentProfileId });
  expect(await f.state.reconcileApprovals()).toBe(1000);
  await f.process();
  expect((await f.repo.findById(other.id))?.status).toBe("succeeded");
  expect(await f.inspect()).toEqual(f.row.execution);
  outage.mockRestore();
  if (phase === "pending") await f.decide(f.row.ref.approvalId);
  await f.state.reconcileApprovals(); await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(2);
});

it("rotates past an entire batch of registrations whose parent no longer exists", async () => {
  const f = await suspend();
  await f.decide(f.row.ref.approvalId);
  const waits = f.repo["waiting"];
  const ref = waits.get(f.record.id)!;
  waits.delete(f.record.id);
  for (let i = 0; i < 32; i++) waits.set("missing-parent-" + i, ref);
  waits.set(f.record.id, ref);
  expect(await f.state.reconcileApprovals()).toBe(1000);
  expect(f.state.executionQueue.pendingCount()).toBe(0);
  await f.state.reconcileApprovals();
  await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(1);
});

it("rechecks an incompatible assessment after native evidence is restored before the lifecycle CAS", async () => {
  const f = await suspend();
  await f.decide(f.row.ref.approvalId);
  const key = JSON.stringify([f.record.id, f.record.simulationGeneration, f.row.ref.checkpointId]);
  const writes = f.repo["graphWrites"].get(key)!;
  f.repo["graphWrites"].delete(key);
  expect(f.repo.inspectSuspension(f.row.execution, f.row.ref)).toBeNull();
  f.repo["graphWrites"].set(key, writes);
  expect(f.repo.resolveSuspension(f.row.execution, f.row.ref, null, () => false,
    { status: "failed", code: "INCOMPATIBLE_CHECKPOINT", message: "Invalid checkpoint" }).status).toBe("stale");
  expect(await f.inspect()).toEqual(f.row.execution);
  await f.state.reconcileApprovals(); await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(1);
});

it("retries a failed expiry audit independently of ready queue work", async () => {
  const f = await suspend();
  f.advance(f.record.effectiveLimits.maxDurationMs);
  const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
  const audit = vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementation((...args) => {
    if (args[0].action === "approval:expired") throw new Error("Temporary audit outage");
    return commit(...args);
  });
  const other = await f.state.executionService.create(owner, workspace, { agentProfileId: f.record.agentProfileId });
  const pump = f.state.investigationContext();
  await pump.processQueued();
  expect(await f.inspect()).toEqual(f.row.execution);
  expect((await f.repo.findById(other.id))?.status).toBe("succeeded");
  audit.mockRestore();
  await f.state.reconcileApprovals();
  expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "APPROVAL_EXPIRED" });
  const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
  expect(events.filter(e => e.action === "approval:expired")).toHaveLength(1);
  expect(events.filter(e => e.action === "approval:consumed")).toHaveLength(0);
  await f.state.stopWorker();
});

it("restores a pending decision after tool access returns with its original identity and expiry", async () => {
  const f = await suspend();
  const before = f.state.approvals.suspensionState(f.row.execution, f.row.ref);
  const denied = await f.state.resourceGrants.add(owner, workspace, { resourceId: "lambda-metrics", resourceType: "tool",
    subjectType: "user", subjectId: f.actor.principalId, effect: "deny", actions: ["tool:execute"], expiresAt: null });
  expect(await f.state.approvals.pendingAuthority(f.row.execution, f.row.ref)).toBe("authority-unavailable");
  await f.state.reconcileApprovals(); f.advance(20);
  await f.state.resourceGrants.remove(owner, workspace, denied.id);
  expect(await f.state.approvals.pendingAuthority(f.row.execution, f.row.ref)).toBe("awaiting-decision");
  expect(f.state.approvals.suspensionState(f.row.execution, f.row.ref)).toEqual(before);
  expect(f.repo.waitingApprovals()[0]).toEqual(f.row);
  await f.decide(f.row.ref.approvalId); await f.state.reconcileApprovals(); await f.process();
  expect(f.adapter.dispatchCount).toBe(1);
});

it.each(["decision", "invalidation", "reset"] as const)("fences a stale pending scan after %s wins", async winner => {
  const f = await suspend();
  const entered = latch(), release = latch();
  const pending = f.state.approvals.pendingAuthority.bind(f.state.approvals);
  vi.spyOn(f.state.approvals, "pendingAuthority").mockImplementationOnce(async (...args) => {
    const value = await pending(...args); entered.open(); await release.wait; return value;
  });
  const scan = f.state.reconcileApprovals();
  await entered.wait;
  try {
    if (winner === "decision") await f.decide(f.row.ref.approvalId);
    else if (winner === "reset") await f.runtime.reset();
    else corrupt(f, "missing write");
    if (winner !== "reset") await f.state.executionService.cancel(f.actor, workspace, f.record.id);
  } finally { release.open(); await scan; }
  await f.state.reconcileApprovals();
  expect(f.repo.resolveSuspension(f.row.execution, f.row.ref, null, () => false, {
    status: "failed", code: "INCOMPATIBLE_CHECKPOINT", message: "Invalid checkpoint"
  }).status).toBe("stale");
  if (winner === "reset") expect(await f.runtime.state.executionRepository.findById(f.record.id)).toBeNull();
  else expect((await f.inspect())?.status).toBe("cancelled");
  expect(f.state.executionQueue.pendingCount()).toBe(0);
  expect(f.adapter.dispatchCount).toBe(0);
});
