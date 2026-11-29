import { afterEach, expect, it, vi } from "vitest";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";
import { accept, current } from "./approval-test-fixture";
import { JiraTaskResultDto } from "@agentcontext/contracts/jira-write";
import { InMemoryToolResults } from "@agentcontext/adapters-mock/execution";

afterEach(() => vi.restoreAllMocks());
const reviewer = { ...owner, principalId: "user-maya" };
const start = (options: Parameters<typeof fixture>[0] = {}) => fixture({ jira: true, approvals: true, normalEntry: true, ...options });
type Env = Awaited<ReturnType<typeof start>>;
async function waitForReview(f: Env) {
  await f.process();
  expect(await f.inspect()).toMatchObject({ status: "waiting-human" });
  const [row] = f.state.executionRepository.waitingApprovals();
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
  return row!.ref;
}
async function approve(f: Env) {
  const ref = await waitForReview(f);
  await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current);
  await f.state.reconcileApprovals();
  return ref;
}

it.each(["observed", "lost", "malformed", "unavailable", "refused"] as const)("correlates a %s response with the original provider state", async mode => {
  const f = await start({
    jiraFaults: {
      beforeMutation: () => { if (mode === "refused") throw Error("closed before mutation"); },
      afterMutation: async e => { if (mode === "lost" || mode === "unavailable") throw Error("response lost"); return mode === "malformed" ? { issueKey: "CHECKOUT-999" } : e; },
      lookupUnavailable: () => mode === "unavailable"
    }
  });
  const ref = await approve(f); await f.process();
  const [row] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
  const issues = f.state.jira!.createdIssues();
  expect(row!.attempts).toHaveLength(1); expect(f.state.jira!.counters.entries).toBe(1);
  expect(issues).toHaveLength(mode === "refused" ? 0 : 1);
  expect(f.state.approvals.consumedWrite(f.record, ref.invocationId)?.binding.operationKey).toBe(row!.idempotencyKey);
  if (mode === "unavailable" || mode === "refused") {
    expect((await f.inspect())?.status).toBe("failed");
    expect(row!.status).toBe(mode === "refused" ? "failed" : "outcome-unknown");
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id, "jiraTask")).rejects.toThrow();
  } else {
    expect((await f.inspect())?.terminalOutcome).toMatchObject({ status: "succeeded" });
    const artifact = JiraTaskResultDto.parse(await f.state.executionService.getResult(owner, workspace, f.record.id, "jiraTask"));
    expect(artifact).toEqual({ kind: "jira-task", executionId: f.record.id, issue: issues[0]!.effect.issue, reconciled: mode !== "observed" });
    expect(row).toMatchObject({ status: "succeeded", attempts: [{ evidence: { effect: "completed", externalRef: issues[0]!.effect.issue.issueId } }] });
    await expect(f.state.executionService.getResult(reviewer, workspace, f.record.id, "jiraTask")).rejects.toThrow();
    f.state.jira!.setAccess(true, false);
    await expect(f.state.executionService.getResult(owner, workspace, f.record.id, "jiraTask")).rejects.toThrow();
  }
});

it.each(["denied", "expired", "cancelled", "reviewer revoked", "project withdrawn"] as const)("creates zero issues when %s wins", async mode => {
  const f = await start(), ref = await waitForReview(f);
  const detail = await f.state.approvals.detail(reviewer, workspace, ref.approvalId, current);
  expect(detail.data.preview).toMatchObject({
    operation: "jira-create-issue@1", issueType: "Task", provider: "synthetic-jira", parameters: {
      projectKey: "CHECKOUT", summary: "Investigate checkout latency", description: "Review the synthetic checkout investigation and verify the latency regression."
    }
  });
  await expect(f.state.approvals.resolve(owner, workspace, ref.approvalId, accept, current)).rejects.toThrow();
  if (mode === "expired") f.advance(1000);
  else if (mode === "cancelled") await f.state.executionService.cancel(owner, workspace, f.record.id);
  else {
    await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, mode === "denied" ? { ...accept, decision: "denied", reason: "insufficient-evidence" } : accept, current);
    if (mode === "project withdrawn") f.state.jira!.setAccess(true, false);
    if (mode === "reviewer revoked") await f.state.workspaces.changeMemberRole(owner, workspace, "membership-jira-reviewer", "viewer");
  }
  await f.state.reconcileApprovals(); await f.process();
  expect(["cancelled", "failed"]).toContain((await f.inspect())?.status);
  expect(f.state.jira!.counters.entries).toBe(0);
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
  expect(f.state.approvals.consumedWrite(f.record, ref.invocationId)).toBeNull();
});

it.each(["after-proposal-checkpoint", "after-intent", "before-approval-interrupt", "before-waiting-human"] as const)(
  "recovers the original write proposal after losing the worker at %s", async point => {
    const entered = latch(), release = latch(); let once = true;
    const f = await start({ barrier: async stage => { if (once && stage === point) { once = false; entered.open(); await release.wait; } } });
    const work = f.process();
    try {
      await Promise.race([entered.wait, work.then(() => { throw Error("Worker missed " + point); })]);
      expect(f.state.jira!.createdIssues()).toHaveLength(0);
      f.expire(); await f.replace(); expect((await f.inspect())?.status).toBe("waiting-human");
    } finally { release.open(); await work; }
    const ref = f.state.executionRepository.waitingApprovals()[0]!.ref;
    await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current);
    f.state.executionQueue.failNextEnqueue(); await f.state.reconcileApprovals(); await f.state.reconcileApprovals();
    await f.process();
    expect((await f.inspect())?.status).toBe("succeeded");
    expect(f.state.jira!.createdIssues()).toHaveLength(1);
    expect(await f.state.executionRepository.toolInvocations.invocationBudget(f.scope)).toMatchObject({ logicalInvocations: 1, dispatchAttempts: 1, retries: 0 });
  });

it.each(["after-resume-claim", "after-admission", "after-tool-effect", "after-tool-outcome", "before-terminal"] as const)(
  "fences the previous write worker at %s without another provider entry", async point => {
    const entered = latch(), release = latch(); let once = true;
    const f = await start({ barrier: async stage => { if (once && stage === point) { once = false; entered.open(); await release.wait; } } });
    const ref = await approve(f), work = f.process();
    try {
      await Promise.race([entered.wait, work.then(() => { throw Error("Worker missed " + point); })]);
      f.expire(); await f.replace();
    } finally { release.open(); await work; }
    const issued = point !== "after-admission";
    const [row] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
    expect(row!.attempts).toHaveLength(1);
    expect((await f.inspect())?.status).toBe(issued ? "succeeded" : "failed");
    expect(f.state.jira!.createdIssues()).toHaveLength(issued ? 1 : 0);
    expect(f.state.jira!.counters.entries).toBe(issued ? 1 : 0);
    if (issued) {
      expect(f.state.jira!.createdIssues()[0]!.effect.binding.operationKey).toBe(row!.idempotencyKey);
      expect(row!.attempts[0]!.attemptId).toBe(f.state.approvals.consumedWrite(f.record, ref.invocationId)!.receipt.attemptId);
    }
  });

it.each(["no policy", "allow-only", "explicit deny"] as const)("fails closed under %s", async mode => {
  const f = await start(), [row] = (await f.state.toolPolicies.list(owner, workspace, current)).data;
  if (mode !== "explicit deny") await f.state.toolPolicies.retire(owner, workspace, row!.id, row!.revision, current);
  if (mode !== "no policy") await f.state.toolPolicies.save(owner, workspace, {
    name: mode, agentProfileId: f.record.agentProfileId,
    subject: { kind: "members" }, scope: { kind: "any" }, tool: { kind: "exact", id: "jira-create-issue", version: 1 }, effect: mode === "allow-only" ? "allow" : "deny",
    status: "active", expiresAt: null
  }, current);
  await f.process(); expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_POLICY_DENIED" });
  expect((await f.state.approvals.list(owner, workspace, current)).data).toEqual([]);
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
});

it("preserves unknown terminal history while accepting later operational confirmation", async () => {
  let unavailable = true;
  const f = await start({ jiraFaults: { afterMutation: async () => { throw Error("lost"); }, lookupUnavailable: () => unavailable } });
  const ref = await approve(f); await f.process(); const terminal = await f.inspect();
  expect(terminal?.terminalOutcome).toMatchObject({ code: "TOOL_OUTCOME_UNKNOWN" });
  unavailable = false;
  const consumed = f.state.approvals.consumedWrite(f.record, ref.invocationId)!;
  f.state.jira!.setAccess(false, false);
  expect((await f.tools.observeWrite(f.record, ref.invocationId))?.observation.status).toBe("confirmed");
  expect(await f.state.executionRepository.toolInvocations.findLateEvidence(f.scope, ref.invocationId, consumed.receipt.attemptId))
    .toEqual({ effect: "completed", externalRef: f.state.jira!.createdIssues()[0]!.effect.issue.issueId });
  expect(await f.inspect()).toEqual(terminal); expect(f.state.jira!.counters.creations).toBe(1);
  await f.runtime.reset(); expect(await f.tools.observeWrite(f.record, ref.invocationId)).toBeNull();
});

it.each(["summary", "description", "project", "stale receipt"] as const)("rejects changed %s at consumption", async fault => {
  const f = await start(), ref = await approve(f);
  const consume = f.state.approvals.consume.bind(f.state.approvals);
  vi.spyOn(f.state.approvals, "consume").mockImplementation((access, id, receipt, args, witness) => consume(access, id,
    fault === "stale receipt" ? { ...receipt, fence: { ...receipt.fence, fencingToken: receipt.fence.fencingToken + 1 } } : receipt,
    fault === "stale receipt" ? args : { ...args, [fault === "project" ? "projectKey" : fault]: fault === "project" ? "INVENTORY" : "Changed content" }, witness));
  await f.process();
  expect((await f.inspect())?.status).toBe("failed");
  expect(f.state.approvals.consumedWrite(f.record, ref.invocationId)).toBeNull(); expect(f.state.jira!.createdIssues()).toHaveLength(0);
});

it.each(["requester", "reviewer", "policy", "connector", "expiry", "cancel"] as const)("requires current %s authority after adapter preparation", async fault => {
  const f = await start(), ref = await approve(f), entered = latch(), release = latch();
  const prepare = f.state.jira!.prepareWrite.bind(f.state.jira);
  vi.spyOn(f.state.jira!, "prepareWrite").mockImplementation(async (...args) => { const op = await prepare(...args); entered.open(); await release.wait; return op; });
  const work = f.process();
  try {
    await Promise.race([entered.wait, work.then(() => { throw Error("Missing preparation"); })]);
    if (fault === "connector") f.state.jira!.setAccess(false, true);
    if (fault === "requester") await f.state.resourceGrants.add(owner, workspace, {
      resourceId: "jira-create-issue", resourceType: "tool",
      subjectType: "user", subjectId: owner.principalId, effect: "deny", actions: ["tool:execute"], expiresAt: null
    });
    if (fault === "reviewer") await f.state.workspaces.changeMemberRole(owner, workspace, "membership-jira-reviewer", "viewer");
    if (fault === "policy") { const [rule] = (await f.state.toolPolicies.list(owner, workspace, current)).data; await f.state.toolPolicies.retire(owner, workspace, rule!.id, rule!.revision, current); }
    if (fault === "expiry") f.advance(1001);
    if (fault === "cancel") await f.state.executionService.cancel(owner, workspace, f.record.id);
  } finally { release.open(); await work; }
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
  expect(f.state.jira!.counters.entries).toBe(0);
  expect(f.state.approvals.consumedWrite(f.record, ref.invocationId)).toBeNull();
});

it("keeps a false absence report unresolved when the provider recorded an issue", async () => {
  const f = await start({ jiraFaults: { afterMutation: async () => { throw Error("response lost"); } } });
  const ref = await approve(f);
  vi.spyOn(f.state.jira!, "reconcile").mockImplementation(binding => ({ status: "absent", binding }));
  await f.process();
  expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_OUTCOME_UNKNOWN" });
  expect(f.state.jira!.createdIssues()).toHaveLength(1);
  expect(f.state.jira!.counters.entries).toBe(1);
  expect(await f.state.executionRepository.toolInvocations.findLateEvidence(f.scope, ref.invocationId, ref.invocationId + ":a1")).toBeNull();
});

it("refuses a similar issue returned under a different operation key", async () => {
  const f = await start({ jiraFaults: { afterMutation: async () => { throw Error("response lost"); } } });
  const ref = await approve(f), lookup = f.state.jira!.reconcile.bind(f.state.jira);
  vi.spyOn(f.state.jira!, "reconcile").mockImplementation(b => {
    const actual = lookup(b);
    return actual.status !== "confirmed" ? actual : { ...actual, effect: { ...actual.effect, binding: { ...actual.effect.binding, operationKey: "f".repeat(64) } } };
  });
  await f.process(); expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_OUTCOME_UNKNOWN" });
  expect(f.state.jira!.createdIssues()).toHaveLength(1);
  expect(await f.state.executionRepository.toolInvocations.findLateEvidence(f.scope, ref.invocationId, ref.invocationId + ":a1")).toBeNull();
});

it("preserves the approved project and ledger correlation across duplicate resume delivery", async () => {
  const f = await start(), ref = await approve(f);
  await f.state.executionQueue.simulateDuplicate({ executionId: f.record.id, simulationGeneration: f.record.simulationGeneration });
  await Promise.all([f.process(), f.state.createExecutionWorker("duplicate").processNext()]);
  expect((await f.inspect())?.status).toBe("succeeded"); expect(f.state.jira!.createdIssues()).toHaveLength(1);
  const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
  expect(events.filter(e => e.action === "approval:consumed")).toHaveLength(1);
  const b = f.state.approvals.consumedWrite(f.record, ref.invocationId)!.binding;
  expect(events.find(e => e.action === "tool:write" && e.metadata.reasonCode === "WRITE_CONFIRMED")?.metadata)
    .toMatchObject({ operationKey: b.operationKey, invocationId: ref.invocationId, attemptId: b.attemptId, approvalId: ref.approvalId });
  expect(JSON.stringify(events)).not.toContain("verify the latency regression");
});

it("rejects a replaced native write proposal before scheduling resume", async () => {
  const f = await start(), ref = await waitForReview(f);
  await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current);
  const cp = f.state.executionRepository["checkpoints"].get(f.record.id)!.get("")!.history.at(-1)!;
  Object.assign(cp, { threadId: "other-execution" });
  await f.state.reconcileApprovals();
  expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "INCOMPATIBLE_CHECKPOINT" });
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
  expect(f.state.approvals.consumedWrite(f.record, ref.invocationId)).toBeNull();
});

it("keeps separate approvals and issue identities for two identical task descriptions", async () => {
  const f = await start(), first = await approve(f); await f.process();
  const other = await f.state.executionService.create(owner, workspace, {
    agentProfileId: f.record.agentProfileId,
    jiraTask: { question: "Create a follow-up task for the checkout investigation." }
  });
  await f.process(); const second = f.state.executionRepository.waitingApprovals()[0]!.ref;
  await f.state.approvals.resolve(reviewer, workspace, second.approvalId, accept, current); await f.state.reconcileApprovals(); await f.process();
  expect((await f.state.executionRepository.findById(other.id))?.status).toBe("succeeded");
  const [a, b] = f.state.jira!.createdIssues();
  expect(a!.input).toEqual(b!.input); expect(a!.effect.binding.argumentHash).toBe(b!.effect.binding.argumentHash);
  expect(first.approvalId).not.toBe(second.approvalId); expect(a!.effect.binding.operationKey).not.toBe(b!.effect.binding.operationKey);
  expect([a!.effect.issue.issueKey, b!.effect.issue.issueKey]).toEqual(["CHECKOUT-1", "CHECKOUT-2"]);
});

it.each(["read connector", "other project", "other workspace", "Independent mode"] as const)("denies the %s as a Jira write selector", async fault => {
  const f = await start(), [existing] = (await f.state.toolPolicies.list(owner, workspace, current)).data;
  const { name, subject, tool, agentProfileId, approval, effect, status, expiresAt } = existing!;
  if (fault === "Independent mode") {
    const ws = await f.state.identity.workspaces.findById(workspace);
    await f.state.workspaces.update(owner, workspace, { name: ws!.name, description: ws!.description, connectorAccessMode: "independent" });
  }
  await expect(f.state.toolPolicies.save(owner, fault === "other workspace" ? "workspace-cloud" : workspace,
    {
      name, subject, tool, agentProfileId, approval, effect, status, expiresAt, scope: {
        kind: "jira-project", capability: "jira:issue:create",
        projectKey: fault === "other project" ? "INVENTORY" : "CHECKOUT", connectorId: fault === "read connector" ? "connector-jira-read" : "connector-northstar-jira-writes"
      }
    }, current)).rejects.toThrow();
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
});

it("keeps an observed effect and the terminal budget when cancellation wins after mutation", async () => {
  const entered = latch(), release = latch();
  const f = await start({ jiraFaults: { afterMutation: async e => { entered.open(); await release.wait; return e; } } });
  const ref = await approve(f), work = f.process();
  try { await entered.wait; expect(f.state.jira!.createdIssues()).toHaveLength(1); await f.state.executionService.cancel(owner, workspace, f.record.id); }
  finally { release.open(); await work; }
  const terminal = await f.inspect();
  expect(terminal?.status).toBe("cancelled");
  f.state.jira!.setAccess(false, false);
  expect((await f.tools.observeWrite(f.record, ref.invocationId))?.observation.status).toBe("confirmed");
  expect(await f.inspect()).toEqual(terminal); expect(f.state.jira!.counters.entries).toBe(1);
  await expect(f.state.executionService.getResult(owner, workspace, f.record.id, "jiraTask")).rejects.toThrow();
});

it.each(["before claim", "after claim"] as const)("does not issue when the committed witness fails %s", async point => {
  const f = await start(), ref = await approve(f);
  const original = InMemoryToolResults.prototype.claim;
  vi.spyOn(InMemoryToolResults.prototype, "claim").mockImplementation(function(this: InMemoryToolResults, ...args) {
    if (point === "after claim") original.apply(this, args);
    throw Error("Injected claim failure");
  });
  await f.process();
  expect(f.state.approvals.consumedWrite(f.record, ref.invocationId)).not.toBeNull();
  expect((await f.inspect())?.status).toBe("failed"); expect(f.state.jira!.counters.entries).toBe(0);
  expect(f.state.jira!.createdIssues()).toHaveLength(0);
  expect((await f.tools.observeWrite(f.record, ref.invocationId))?.observation.status).toBe("unknown");
});
