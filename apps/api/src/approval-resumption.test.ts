import { afterEach, expect, it, vi } from "vitest";
import { ToolRegistry } from "@agentcontext/application/execution";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { InMemoryToolResults, SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";
import { privateDraft } from "./management-test-fixture";
import { investigationDecision } from "./scripted-investigation";
import { knowledgeDecision } from "./scripted-knowledge";
import { accept, current } from "./approval-test-fixture";

afterEach(() => { vi.restoreAllMocks(); });

const reviewer = { ...owner, principalId: "user-maya" };
async function journey(kind: "lambda" | "knowledge", options: Parameters<typeof fixture>[0] = {}) {
  const provider = new SyntheticLambdaData(), config = vi.spyOn(provider, "configuration");
  const f = await fixture({ approvals: true, ...(kind === "lambda" ? {
    investigation: { question: "What is the current checkout Lambda configuration?" }, script: investigationDecision, lambdaData: provider
  } : { question: "Which service handles checkout order processing?", script: knowledgeDecision }), ...options });
  await f.state.workspaces.addMember(owner, workspace, "maya@example.test", "owner");
  const policy = kind === "lambda" ? demoToolPolicies.reviewConfiguration : demoToolPolicies.reviewCitation;
  await f.state.toolPolicies.save(owner, workspace, { ...policy, approval: { minimumRole: "owner", lifetimeMs: 800 } }, current);
  const issueCount = async () => (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e =>
    e.action === "tool:issue" && e.resourceId === policy.tool.id).length;
  const exactRead = vi.fn();
  if (kind === "knowledge") {
    const internal = ToolRegistry.prototype.internal;
    vi.spyOn(ToolRegistry.prototype, "internal").mockImplementation(function (this: ToolRegistry, def) {
      const registered = internal.call(this, def);
      if (!registered || def.id !== "exact-citation") return registered;
      return { ...registered, read: (...args) => { exactRead(); return registered.read(...args); } };
    });
  }
  return { ...f, config, policy, issueCount, exactRead };
}

async function batch(options: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture({ approvals: true, first: "multiple-tools", principal: "user-alex", ...options });
  await f.state.toolPolicies.save(owner, workspace, { ...demoToolPolicies.allowMetrics, effect: "approval-required" }, current);
  return f;
}
it("fences migration across a pending approval and an approved interrupted execution", async () => {
  const f = await journey("lambda");
  const admin = {...owner,principalId:"user-olivia"};
  await f.state.workspaces.addMember(owner,workspace,"olivia@example.test","owner");
  const assess = async () => (await f.state.migrations.assess(admin,workspace,{to:"independent",groupAction:"retain",
    generation:f.state.simulationGeneration},"approval-migration",current)).data;
  await f.process();
  const ref = waiting(f);
  expect((await assess()).blockers).toContain("ACTIVE_WORK");
  expect(await f.issueCount()).toBe(0); expect(f.config).toHaveBeenCalledTimes(0);
  await f.state.approvals.resolve(reviewer,workspace,ref.approvalId,accept,current);
  expect((await assess()).blockers).toContain("ACTIVE_WORK");
  expect((await f.state.identity.workspaces.findById(workspace))?.connectorAccessMode).toBe("managed");
  await f.state.reconcileApprovals(); await f.process();
  expect(await f.issueCount()).toBe(1); expect(f.config).toHaveBeenCalledTimes(1);
});

type Env = Awaited<ReturnType<typeof fixture>>;
function waiting(f: Env) {
  const suspended = f.state.executionRepository.waitingApprovals().find(r => r.execution.id === f.record.id);
  if (!suspended) throw new Error("Expected a correlated waiting execution");
  return suspended.ref;
}
async function approve(f: Env) {
  const ref = waiting(f);
  await f.state.approvals.resolve(owner, workspace, ref.approvalId, accept, current);
  await f.state.reconcileApprovals();
  return ref;
}

it("resumes two governed ordinals in order with zero fault allowance and no duplicate model or tool charge", async () => {
  const f = await batch({ limits: { maxRetries: 0 } });
  await f.process();
  const first = await approve(f);
  await f.process();
  expect(await f.inspect()).toMatchObject({ status: "waiting-human", workerAttempts: 2 });
  expect(f.adapter.dispatchCount).toBe(1);
  const second = await approve(f);
  expect(first.checkpointId).toBe(second.checkpointId);
  expect(first.invocationId).not.toBe(second.invocationId);
  expect(first.approvalId).not.toBe(second.approvalId);
  await f.state.executionQueue.simulateDuplicate({ executionId: f.record.id, simulationGeneration: f.record.simulationGeneration });
  await Promise.all([f.process(), f.replace()]);
  expect(await f.inspect()).toMatchObject({ status: "succeeded", workerAttempts: 3 });
  expect(f.requests.map(r => r.modelCallId)).toEqual(["turn-1", "turn-2"]);
  expect(f.adapter.dispatchCount).toBe(2);
  const ledger = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
  expect(ledger.map(i => [i.occurrence.ordinal, i.attempts.length, i.status])).toEqual([[0, 1, "succeeded"], [1, 1, "succeeded"]]);
});

it("reconciles an approval and runs its original execution while trigger scans keep failing", async () => {
  const f = await batch({ first: "single-tool" });
  try {
    await f.process();
    await f.state.approvals.resolve(owner, workspace, waiting(f).approvalId, accept, current);
    const enqueue = vi.spyOn(f.state.executionQueue, "enqueue");
    const scan = vi.spyOn(f.state.triggers, "tick").mockRejectedValue(new Error("Trigger store unavailable"));
    await f.state.investigationContext().processQueued();
    expect(scan).toHaveBeenCalled();
    expect(await f.state.executionRepository.listByWorkspace(workspace)).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await f.inspect()).toMatchObject({ id: f.record.id, status: "succeeded", workerAttempts: 2 });
    expect(f.adapter.dispatchCount).toBe(1);
  } finally { await f.state.stopWorker(); }
});

it("reconciles an early decision and lost queue publication exactly once", async () => {
  const entered = latch(), release = latch();
  const f = await batch({ first: "single-tool", barrier: async stage => {
    if (stage === "before-waiting-human") { entered.open(); await release.wait; }
  } });
  const work = f.process();
  try {
    await entered.wait;
    const [row] = (await f.state.approvals.list(owner, workspace, current)).data;
    await f.state.approvals.resolve(owner, workspace, row!.id, accept, current);
    await f.state.reconcileApprovals();
    expect((await f.inspect())?.status).toBe("running");
    expect(f.adapter.dispatchCount).toBe(0);
  } finally { release.open(); await work; }
  expect((await f.inspect())?.status).toBe("waiting-human");
  f.state.executionQueue.failNextEnqueue();
  await f.state.reconcileApprovals();
  expect((await f.inspect())?.status).toBe("queued");
  expect(f.state.executionQueue.pendingCount()).toBe(0);
  await f.state.reconcileApprovals();
  await f.state.reconcileApprovals();
  expect(f.state.executionQueue.pendingCount()).toBe(1);
  await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(1);
});

it("releases worker capacity for an unrelated eligible execution during human waiting", async () => {
  const f = await fixture({ approvals: true, principal: "user-alex", first: "single-tool" });
  await f.state.toolPolicies.save(owner, workspace, { ...demoToolPolicies.allowMetrics, subject: { kind: "user", userId: "user-alex" }, effect: "approval-required" }, current);
  await f.process();
  const prior = waiting(f);
  const other = await f.state.executionService.create(owner, workspace, { agentProfileId: f.record.agentProfileId });
  await f.process();
  expect((await f.state.executionRepository.findById(other.id))?.status).toBe("succeeded");
  expect(waiting(f)).toEqual(prior);
  expect((await f.inspect())?.workerAttempts).toBe(1);
  await approve(f); await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(2);
});

it.each(["after-proposal-checkpoint", "after-intent", "before-approval-interrupt", "before-waiting-human"] as const)(
  "recovers one logical suspension after worker loss at %s", async point => {
    const entered = latch(), release = latch();
    let stop = true;
    const f = await batch({ first: "single-tool", barrier: async stage => {
      if (stage === point && stop) { stop = false; entered.open(); await release.wait; }
    } });
    const work = f.process();
    try {
      await entered.wait;
      f.expire(); await f.replace();
      expect((await f.inspect())?.status).toBe("waiting-human");
    } finally { release.open(); await work; }
    await approve(f);
    await f.process();
    expect((await f.inspect())?.terminalOutcome).toMatchObject({ status: "succeeded" });
    expect(f.requests.map(r => r.modelCallId)).toEqual(["turn-1", "turn-2"]);
    expect(f.adapter.dispatchCount).toBe(1);
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "approval:pending")).toHaveLength(1);
  });

it.each(["after-admission", "after-tool-effect", "after-tool-outcome"] as const)(
  "recovers an approved operation after lease replacement at %s", async point => {
    let stop = true;
    const entered = latch(), release = latch();
    const f = await batch({ first: "single-tool", barrier: async stage => {
      if (stage === point && stop) { stop = false; entered.open(); await release.wait; }
    } });
    await f.process(); await approve(f);
    const work = f.process();
    try {
      await entered.wait;
      f.expire(); await f.replace();
    } finally { release.open(); await work; }
    const result = await f.inspect();
    expect(result?.workerAttempts).toBe(3);
    expect(result?.terminalOutcome).toMatchObject(point === "after-tool-effect" ? { status: "failed", code: "TOOL_OUTCOME_UNKNOWN" } : { status: "succeeded" });
    expect(f.adapter.dispatchCount).toBe(1);
    const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
    expect(events.filter(e => e.action === "approval:consumed")).toHaveLength(1);
  });

it("exhausts the fault allowance independently of a planned resume", async () => {
  const entered = latch(), release = latch();
  const f = await batch({ first: "single-tool", limits: { maxRetries: 0 }, barrier: async stage => {
    if (stage === "after-admission") { entered.open(); await release.wait; }
  } });
  await f.process(); await approve(f);
  const work = f.process();
  try { await entered.wait; f.expire(); await f.replace(); }
  finally { release.open(); await work; }
  expect(await f.inspect()).toMatchObject({ workerAttempts: 3, terminalOutcome: { code: "GRAPH_RECOVERY_LIMIT" } });
  expect(f.adapter.dispatchCount).toBe(0);
});

it.each(["audit", "claim", "claimed before issue", "lost acknowledgement"] as const)(
  "preserves actual consumption and issue evidence across %s failure", async point => {
    const f = await batch({ first: "single-tool" });
    await f.process(); await approve(f);
    const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
    const claim = InMemoryToolResults.prototype.claim;
    const hook = vi.spyOn(InMemoryToolResults.prototype, "claim").mockImplementation(function (this: InMemoryToolResults, ...params) {
      if (point === "claim") throw new Error("Injected before claim");
      const accepted = claim.apply(this, params);
      if (point === "claimed before issue") throw new Error("Injected after claim");
      return accepted;
    });
    vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementation(async (...args) => {
      if (args[0].action === "approval:consumed" && point === "audit") throw new Error("Audit unavailable");
      const result = await commit(...args);
      if (args[0].action === "approval:consumed" && point === "lost acknowledgement") throw new Error("Lost acknowledgement");
      return result;
    });
    try {
      await f.process();
      expect(f.adapter.dispatchCount).toBe(point === "lost acknowledgement" ? 1 : 0);
      expect(hook).toHaveBeenCalledTimes(point === "audit" ? 0 : 1);
      const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
      expect(events.filter(e => e.action === "approval:consumed")).toHaveLength(point === "audit" ? 0 : 1);
      expect((await f.inspect())?.status).toBe("failed");
      expect(await f.replace()).toBe("ignored");
    } finally { hook.mockRestore(); }
  });


for (const phase of ["pending", "approved"] as const)
it.each(["membership", "account", "agent", "shared skill", "private skill", "tool", "new deny", "retired rule", "changed obligation",
  "reviewer role", "reviewer removed", "share", "resource", "late expiry", "deadline"] as const)(
  phase + " approval withholds the actual governed read after losing %s", async fault => {
    let privateId = "";
    const f = await journey("lambda", fault === "private skill" ? { configure: async state => {
      const skill = await state.management.saveSkill(owner, workspace, privateDraft);
      privateId = skill.id;
      const profile = await state.management.detail(owner, workspace, "agent-lambda-investigator");
      await state.management.select(owner, workspace, profile.profile.id, { expectedVersionId: profile.profile.currentVersionId!, expectedRevision: 0,
        skill: { id: privateId, version: 1 } });
    } } : fault === "account" ? { principal: "user-alex" } : {});
    await f.process();
    const ref = waiting(f), suspended = (await f.inspect())!;
    if (phase === "approved") await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current);
    const change = async () => {
      switch (fault) {
        case "membership": return f.state.workspaces.removeMember(reviewer, workspace, "membership-workspace-platform-daniel");
        case "account": return f.state.users.update({ ...owner, principalId: "user-olivia" }, f.actor.principalId, { status: "suspended" });
        case "agent": case "tool": case "shared skill": case "private skill": {
          const type = fault === "agent" || fault === "tool" ? fault : "skill";
          const id = type === "agent" ? f.record.agentProfileId : type === "tool" ? f.policy.tool.id : privateId || f.record.compositionSnapshot.skills[0]!.id;
          return f.state.resourceGrants.add(owner, workspace, { resourceType: type, resourceId: id, subjectType: "user", subjectId: owner.principalId,
            actions: [type === "agent" ? "agent:execute" : type === "tool" ? "tool:execute" : "skill:read"], effect: "deny", expiresAt: null });
        }
        case "new deny": return f.state.toolPolicies.save(owner, workspace, { ...f.policy, effect: "deny" }, current);
        case "retired rule": {
          const [rule] = (await f.state.toolPolicies.list(owner, workspace, current)).data;
          return f.state.toolPolicies.retire(owner, workspace, rule!.id, rule!.revision, current);
        }
        case "changed obligation": return f.state.toolPolicies.save(owner, workspace, { ...f.policy, approval: { minimumRole: "viewer", lifetimeMs: 20 } }, current);
        case "reviewer role": case "reviewer removed": {
          const m = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, reviewer.principalId))!;
          return fault === "reviewer role" ? f.state.workspaces.changeMemberRole(owner, workspace, m.id, "editor") :
            f.state.workspaces.removeMember(owner, workspace, m.id);
        }
        case "share": case "resource": {
          const id = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
          const share = f.state.awsRepository.get(id)!.shares.find(s => s.workspaceId === workspace)!;
          if (fault === "share") return f.state.awsConnectors.share({ ...owner, principalId: "user-olivia" }, id,
            { status: "revoked", workspaceId: workspace, expectedRevision: share.revision });
          const scope = f.state.awsRepository.scope(id)!;
          f.replaceScope({ ...scope, inventory: [] }); return;
        }
        case "deadline": f.advance(f.record.effectiveLimits.maxDurationMs); return;
        case "late expiry": f.advance(800); return;
      }
    };
    await change();
    if (phase === "pending" && !["deadline", "late expiry", "new deny", "retired rule", "changed obligation"].includes(fault)) {
      expect(await f.state.approvals.pendingAuthority(suspended, ref)).toBe("authority-unavailable");
      expect(await f.state.reconcileApprovals()).toBe(800);
      expect(waiting(f)).toEqual(ref);
      expect(await f.inspect()).toMatchObject({ status: "waiting-human", revision: suspended.revision, budget: suspended.budget, startedAt: suspended.startedAt });
      await expect(f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current)).rejects.toThrow();
      f.advance(800);
    }
    await f.state.reconcileApprovals(); await f.process();
    expect(await f.inspect()).toMatchObject({ status: "failed" });
    expect(await f.issueCount()).toBe(0);
    expect(f.config).not.toHaveBeenCalled();
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "approval:consumed")).toHaveLength(0);
  });

it.each(["pending", "approved"] as const)("rejects an expired Independent connector session while %s", async phase => {
  const f = await batch({ first: "single-tool", independent: true, delegatePersonalSession: true, sessionRemainingMs: 10 });
  await f.process();
  const ref = waiting(f);
  if (phase === "approved") await f.state.approvals.resolve(owner, workspace, ref.approvalId, accept, current);
  f.advance(10);
  if (phase === "pending") {
    expect(await f.state.approvals.pendingAuthority((await f.inspect())!, ref)).toBe("authority-unavailable");
    await f.state.reconcileApprovals();
    expect(waiting(f)).toEqual(ref);
    f.advance(f.record.effectiveLimits.maxDurationMs - 10);
  }
  await f.state.reconcileApprovals(); await f.process();
  expect((await f.inspect())?.status).toBe("failed");
  expect(f.adapter.dispatchCount).toBe(0);
});

for (const phase of ["pending", "approved"] as const)
it.each(["document", "source", "archived citation"] as const)("withholds " + phase + " exact retrieval after losing %s", async fault => {
  const f = await journey("knowledge", { question: "Why was the journal selected?" });
  await f.process();
  const ref = waiting(f);
  const detail = phase === "approved" ? await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current) :
    await f.state.approvals.detail(reviewer, workspace, ref.approvalId, current);
  const p = detail.data.preview;
  if (p.operation !== "exact-citation@2") throw new Error("Expected exact citation");
  const { workspaceId, documentId } = p.citation, doc = await f.state.knowledge.getDocument(reviewer, workspaceId, documentId);
  if (fault === "archived citation") await f.state.knowledge.archiveDocument(reviewer, workspaceId, documentId, doc.currentDraftRevisionId!);
  else await f.state.resourceGrants.add(reviewer, workspaceId, { subjectType: "user", subjectId: owner.principalId, effect: "deny", expiresAt: null,
    resourceType: fault === "source" ? "knowledge-source" : "knowledge-document", resourceId: fault === "source" ? doc.refinerySource!.sourceId : documentId,
    actions: ["knowledge:read"] });
  if (phase === "pending") {
    expect(await f.state.approvals.pendingAuthority((await f.inspect())!, ref)).toBe("authority-unavailable");
    await f.state.reconcileApprovals(); expect(waiting(f)).toEqual(ref);
    f.advance(800);
  }
  await f.state.reconcileApprovals(); await f.process();
  expect((await f.inspect())?.status).toBe("failed");
  expect(await f.issueCount()).toBe(0);
  expect(f.exactRead).not.toHaveBeenCalled();
});

it.each(["lambda", "knowledge"] as const)("refreshes historical %s output after expiry and withholds it after policy invalidation", async kind => {
  const f = await journey(kind);
  await f.process();
  const ref = waiting(f);
  await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, accept, current);
  await f.state.reconcileApprovals(); await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  f.advance(801);
  const read = () => f.state.executionService.getResult(owner, workspace, f.record.id);
  expect(await read()).toMatchObject({ executionId: f.record.id });
  await f.state.toolPolicies.save(owner, workspace, { ...f.policy, effect: "deny" }, current);
  await expect(read()).rejects.toThrow();
  await f.state.toolPolicies.save(owner, workspace, { ...f.policy, effect: "approval-required" }, current);
  await expect(read()).rejects.toThrow();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(await f.issueCount()).toBe(1);
  expect(kind === "lambda" ? f.config : f.exactRead).toHaveBeenCalledTimes(1);
});

it("samples historical evidence time after acquiring the reviewer's refreshed IAM proof", async () => {
  const f = await batch({ first: "single-tool" });
  await f.process(); await approve(f);
  const evidence = f.state.approvals.evidence.bind(f.state.approvals);
  vi.spyOn(f.state.approvals, "evidence").mockImplementation(async (...args) => { f.advance(1); return evidence(...args); });
  await f.process();
  expect((await f.inspect())?.status).toBe("succeeded");
  expect(f.adapter.dispatchCount).toBe(1);
});

it.each(["new obligation", "deny", "cancel", "generation"] as const)("checks %s after adapter preparation and before actual issue", async fault => {
  const f = fault === "new obligation" ? await fixture({ approvals: true, first: "single-tool" }) : await batch({ first: "single-tool" });
  if (fault !== "new obligation") { await f.process(); await approve(f); }
  const prepare = f.adapter.prepare.bind(f.adapter);
  vi.spyOn(f.adapter, "prepare").mockImplementation(async request => {
    const issue = await prepare(request);
    if (fault === "cancel") await f.state.executionService.cancel(owner, workspace, f.record.id);
    else if (fault === "generation") await f.runtime.reset();
    else await f.state.toolPolicies.save(owner, workspace, { ...demoToolPolicies.allowMetrics,
      effect: fault === "deny" ? "deny" : "approval-required" }, current);
    return issue;
  });
  await f.process();
  expect(f.adapter.prepare).toHaveBeenCalledTimes(1);
  expect(f.adapter.dispatchCount).toBe(0);
  if (fault === "generation") expect(await f.runtime.state.executionRepository.findById(f.record.id)).toBeNull();
  else expect((await f.inspect())?.status).toBe(fault === "cancel" ? "cancelled" : "failed");
});

it("retains consumption but prevents actual issue if authority expires between commit and witness entry", async () => {
  const f = await journey("lambda");
  await f.state.toolPolicies.save(owner, workspace, { ...f.policy, approval: { minimumRole: "owner", lifetimeMs: 20 } }, current);
  await f.process();
  await f.state.approvals.resolve(reviewer, workspace, waiting(f).approvalId, accept, current);
  await f.state.reconcileApprovals();
  const consume = f.state.approvals.consume.bind(f.state.approvals);
  let failure: unknown;
  vi.spyOn(f.state.approvals, "consume").mockImplementation(async (...args) => {
    try { return await consume(...args); } catch (error) { failure = error; throw error; }
  });
  const append = f.state.executionRepository.approvalEvent.bind(f.state.executionRepository);
  vi.spyOn(f.state.executionRepository, "approvalEvent").mockImplementation((row, at) => {
    append(row, at);
    if (row.status === "consumed") f.advance(20);
  });
  await f.process();
  const audit = await f.state.identity.audit.listByOrganisation(owner.organisationId);
  expect(failure).toMatchObject({ kind: "consumption-committed", witness: "not-entered" });
  expect(audit.filter(e => e.action === "approval:consumed")).toHaveLength(1);
  expect(f.config).not.toHaveBeenCalled();
  expect(await f.issueCount()).toBe(0);
  expect((await f.inspect())?.status).toBe("failed");
});

it("expires waiting authority at the original execution deadline and cannot resurrect it by moving the clock back", async () => {
  const f = await batch({ first: "single-tool" });
  await f.process();
  const ref = waiting(f);
  const detail = (await f.state.approvals.detail(owner, workspace, ref.approvalId, current)).data;
  expect(Date.parse(detail.expiresAt)).toBe(Date.parse((await f.inspect())!.startedAt!) + f.record.effectiveLimits.maxDurationMs);
  f.advance(f.record.effectiveLimits.maxDurationMs);
  await f.state.reconcileApprovals(); f.advance(-100);
  await expect(f.state.approvals.resolve(owner, workspace, ref.approvalId, accept, current)).rejects.toThrow();
  await f.replace();
  expect(await f.inspect()).toMatchObject({ terminalOutcome: { code: "APPROVAL_EXPIRED" } });
  expect(f.adapter.dispatchCount).toBe(0);
});

it.each(["creation audit", "native interrupt persistence", "waiting transition"] as const)("fails closed on %s failure", async fault => {
  let armed = false, injected = false;
  const f = await batch({ first: "single-tool", barrier: async stage => {
    if (stage === "before-approval-interrupt") armed = true;
    if (fault === "native interrupt persistence" && armed && stage === "before-pending-writes") {
      injected = true;
      throw new Error("Native saver unavailable");
    }
  } });
  if (fault === "creation audit") {
    const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
    vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementation((...args) => {
      if (args[0].action === "approval:pending") throw new Error("Pending audit unavailable");
      return commit(...args);
    });
  } else if (fault === "waiting transition") {
    const transition = f.state.executionRepository.transition.bind(f.state.executionRepository);
    vi.spyOn(f.state.executionRepository, "transition").mockImplementation(command =>
      command.status === "waiting-human" ? Promise.resolve({ status: "invalid_transition" }) : transition(command));
  }
  await f.process();
  if (fault === "native interrupt persistence") expect(injected).toBe(true);
  expect((await f.inspect())?.status).toBe("failed");
  expect(f.state.executionRepository.waitingApprovals()).toHaveLength(0);
  expect((await f.state.executionRepository.toolInvocations.listInvocations(f.scope))[0]?.attempts).toHaveLength(0);
  expect(f.adapter.dispatchCount).toBe(0);
});

it.each(["lost response", "malformed response"] as const)("keeps consumed authority closed after an issued read with %s", async fault => {
  const f = await batch({ first: "single-tool" });
  await f.process(); await approve(f);
  const prepare = f.adapter.prepare.bind(f.adapter);
  vi.spyOn(f.adapter, "prepare").mockImplementation(async request => {
    const issue = await prepare(request);
    return async (...args) => {
      await issue(...args);
      if (fault === "lost response") throw new Error("Provider response lost");
      return { invalid: true };
    };
  });
  await f.process();
  expect((await f.inspect())?.status).toBe("failed");
  const [intent] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
  expect(intent?.attempts).toHaveLength(1);
  expect(intent?.attempts[0]?.evidence?.effect).toBe(fault === "lost response" ? "unknown" : "completed-failure");
  expect(await f.replace()).toBe("ignored");
  expect(f.adapter.dispatchCount).toBe(1);
});

it("keeps observed issue distinct from later cancellation and never repeats the read", async () => {
  const f = await batch({ first: "single-tool" });
  await f.process(); await approve(f);
  const entered = latch(), release = latch();
  const prepare = f.adapter.prepare.bind(f.adapter);
  vi.spyOn(f.adapter, "prepare").mockImplementation(async request => {
    const issue = await prepare(request);
    return async (...args) => {
      const result = await issue(...args); entered.open(); await release.wait; return result;
    };
  });
  const work = f.process();
  try {
    await entered.wait;
    await f.state.executionService.cancel(owner, workspace, f.record.id);
  } finally { release.open(); await work; }
  expect((await f.inspect())?.status).toBe("cancelled");
  expect(await f.replace()).toBe("ignored");
  expect(f.adapter.dispatchCount).toBe(1);
});

for (const kind of ["lambda", "knowledge"] as const) {
  it.each(["approved", "denied", "expired", "cancelled", "revoked"] as const)(kind + " native interrupt and %s outcome", async outcome => {
    const f = await journey(kind);
    await f.process();
    const waiting = await f.inspect();
    expect(waiting, JSON.stringify(waiting?.terminalOutcome)).toMatchObject({ id: f.record.id, status: "waiting-human", workerAttempts: 1 });
    const { ref } = f.state.executionRepository.waitingApprovals()[0]!;
    const intents = () => f.state.executionRepository.toolInvocations.listInvocations(f.scope);
    expect((await intents()).find(i => i.invocationId === ref.invocationId)).toMatchObject({ status: "pending", checkpointId: ref.checkpointId, attempts: [] });
    expect((await f.history()).at(-1)?.id).toBe(ref.checkpointId);
    expect(await f.state.executionRepository.isLeaseCurrent(f.runs[0]!.lease)).toBe(false);
    expect(await f.issueCount()).toBe(0);
    expect(f.config).not.toHaveBeenCalled();
    expect(f.exactRead).not.toHaveBeenCalled();
    const detail = (await f.state.approvals.detail(reviewer, workspace, ref.approvalId, current)).data;
    expect(detail.preview.operation).toBe(kind === "lambda" ? "lambda-config@2" : "exact-citation@2");
    const turnsBefore = f.requests.map(r => r.modelCallId);
    if (outcome === "expired") f.advance(800);
    else if (outcome === "cancelled") await f.state.executionService.cancel(owner, workspace, f.record.id);
    else await f.state.approvals.resolve(reviewer, workspace, ref.approvalId, { ...accept, decision: outcome === "denied" ? "denied" : "approved" }, current);
    if (outcome === "revoked") await f.state.resourceGrants.add(owner, workspace, { resourceType: "tool", resourceId: f.policy.tool.id, actions: ["tool:execute"],
      effect: "deny", subjectType: "user", subjectId: owner.principalId, expiresAt: null });
    await f.state.reconcileApprovals();
    await f.process();
    const terminal = await f.inspect();
    expect(terminal?.startedAt).toEqual(waiting?.startedAt);
    if (outcome === "approved") {
      expect(terminal?.terminalOutcome).toMatchObject({ status: "succeeded" });
      expect(terminal?.workerAttempts).toBe(2);
      expect(await f.issueCount()).toBe(1);
      if (kind === "lambda") expect(f.config).toHaveBeenCalledTimes(1);
      else expect(f.exactRead).toHaveBeenCalledTimes(1);
      expect((await intents()).find(i => i.invocationId === ref.invocationId)).toMatchObject({ attempts: [{ evidence: { effect: "completed" } }] });
      expect(await f.state.executionService.getResult(owner, workspace, f.record.id)).toMatchObject({ executionId: f.record.id });
      expect(new Set(f.requests.map(r => r.modelCallId)).size).toBe(f.requests.length);
    } else {
      const code = outcome === "denied" ? "APPROVAL_DENIED" : outcome === "expired" ? "APPROVAL_EXPIRED" : "AUTHORIZATION_REVOKED";
      expect(terminal?.terminalOutcome).toMatchObject(outcome === "cancelled" ? { status: "cancelled" } : { status: "failed", code });
      expect(await f.issueCount()).toBe(0);
      expect(f.config).not.toHaveBeenCalled();
      expect(f.exactRead).not.toHaveBeenCalled();
      expect(terminal?.budget).toEqual(waiting?.budget);
      expect(f.requests.map(r => r.modelCallId)).toEqual(turnsBefore);
    }
  });
}
