import { afterEach, expect, it, vi } from "vitest";
import { ScriptedAgentJudge } from "@agentcontext/adapters-mock";
import { CitationPointerDto } from "@agentcontext/contracts/knowledge-assistant";
import { AgentEvalRunDto } from "@agentcontext/contracts";
import { discloseResponse } from "@agentcontext/transport";
import { fixture, owner, workspace } from "./graph-test-fixture";
import { current, exact, golden, jira, quality, question, required, search } from "./agent-evaluation-fixture";
import { knowledgeDecision } from "./scripted-knowledge";
import { accept } from "./approval-test-fixture";
import { privateDraft } from "./management-test-fixture";

afterEach(() => vi.restoreAllMocks());

it("detects a real early-stop regression against a reviewed case with the same input", async () => {
  let stop = false;
  const f = await fixture({ question, script: r => stop ? { kind: "structured", value: { action: "answer" } } : knowledgeDecision(r) });
  const doc = (await f.state.knowledge.listDocuments(owner, "workspace-checkout")).find(d => d.slug === "checkout-order-flow")!;
  await f.process();
  const before = await f.inspect();
  const g = await golden(f, [
    required("answer", { kind: "task", outcome: "answered" }), required("citation", { kind: "citation", revisionId: doc.currentDraftRevisionId! }),
    required("tools", { kind: "ordered", tools: [search, exact] }), required("exact-read", { kind: "invocations", tool: exact, unit: "admitted", min: 1, max: 1 }),
    quality("faithfulness", "faithfulness"), quality("correctness", "answer-correctness")
  ], "Order Worker handles checkout order processing.", { referenceOrigin: "reviewer-authored" });
  const baseline = AgentEvalRunDto.parse((await g.submit()).data);
  expect(baseline.verdict).toBe("pass");
  expect(baseline.quality.harmonicMean).toBeCloseTo(2 / (1 / 0.9 + 1 / 0.85));
  expect((await g.submit()).data).toEqual(baseline);
  stop = true;
  const candidate = await f.state.executionService.create(owner, workspace, { agentProfileId: f.record.agentProfileId, knowledgeQuestion: { question } });
  await f.process();
  const evaluated = (await g.submit("candidate", candidate.id)).data;
  expect(evaluated.window.status).toBe("succeeded");
  expect(evaluated.results.find(a => a.id === "correctness")).toMatchObject({ score: 0.85, method: "scripted-judge", simulated: true });
  expect(evaluated.verdict).toBe("fail");
  const comparison = await g.engine.compare(owner, workspace, baseline.id, evaluated.id, current);
  expect(comparison.data).toMatchObject({ compatible: true, changes: expect.arrayContaining([
    { id: "tools", kind: "pass-to-fail" }, { id: "answer", kind: "pass-to-fail" }, { id: "citation", kind: "pass-to-fail" },
    { id: "task", kind: "task-outcome-changed" }
  ]) });
  expect(await f.inspect()).toEqual(before);
  expect((await g.engine.history(owner, workspace, current)).data).toHaveLength(2);
  const wrong = await f.state.executionService.create(owner, workspace, { agentProfileId: candidate.agentProfileId, knowledgeQuestion: { question: "Which queue?" } });
  await f.process();
  await expect(g.submit("wrong", wrong.id)).rejects.toThrow(/match/);
  for (const [actor, ws] of [[{ ...owner, principalId: "user-maya" }, workspace], [{ ...owner, organisationId: "other" }, workspace], [owner, "workspace-checkout"]] as const) {
    await expect(g.engine.get(actor, ws, baseline.id, current)).rejects.toThrow();
  }
  const reviewer = { ...owner, principalId: "user-maya" };
  await f.state.resourceGrants.add(reviewer, "workspace-checkout", { resourceId: doc.id, resourceType: "knowledge-document",
    subjectType: "user", subjectId: owner.principalId, effect: "deny", actions: ["knowledge:read"], expiresAt: null });
  expect(discloseResponse({ status: 200, body: comparison.data, disclosureCurrent: comparison.current }, "comparison").status).toBe(404);
  await expect(g.engine.get(owner, workspace, baseline.id, current)).rejects.toThrow();
  expect((await g.engine.datasets(owner, workspace, current)).data).toEqual([]);
  expect((await g.engine.history(owner, workspace, current)).data).toEqual([]);
});

it("keeps a forbidden invocation failed despite high quality and validates missing and malformed judge replies", async () => {
  const f = await fixture({ question, normalEntry: true });
  await f.process();
  const g = await golden(f, [
    required("forbidden", { kind: "invocations", tool: search, unit: "admitted", min: 0, max: 0 }),
    quality("quality", "faithfulness"), quality("missing-reference", "answer-correctness"),
    { id: "unsupported", required: false, rule: { kind: "quality", metric: "answer-relevancy", rubric: { id: "reviewed-demo", version: 1 } } }
  ]);
  const run = (await g.submit()).data;
  expect(run.results.map(r => r.verdict)).toEqual(["fail", "pass", "not-evaluated", "pass"]);
  expect(run.quality).toEqual({ selected: 3, measured: 2, harmonicMean: null });
  expect(run.verdict).toBe("fail");
  const judge = vi.spyOn(ScriptedAgentJudge.prototype, "judge").mockResolvedValueOnce({ score: 0.99 }).mockRejectedValueOnce(Error("AC_CANARY_JUDGE"));
  const invalid = (await g.submit("invalid")).data;
  expect(invalid.results.filter(r => r.reason === "invalid-judge")).toHaveLength(2);
  expect(JSON.stringify(invalid)).not.toContain("AC_CANARY");
  judge.mockRestore();
  const noScript = await golden(f, [{ ...quality("no-script", "faithfulness"),
    rule: { kind: "quality", metric: "faithfulness", rubric: { id: "other", version: 1 } } }]);
  expect((await noScript.submit("no-script")).data.results[0]).toMatchObject({ score: null, reason: "missing-script", simulated: true });
});

it("evaluates scoped Lambda report evidence and settled accounting", async () => {
  const f = await fixture({ normalEntry: true, investigation: { question: "Why has checkout duration increased?",
    incident: { start: "2025-12-31T23:10:00.000Z", end: "2025-12-31T23:25:00.000Z" } } });
  await f.process();
  const g = await golden(f, [
    required("sequence", { kind: "ordered", tools: [{ id: "lambda-list", version: 2 }, { id: "lambda-metrics", version: 2 }] }),
    required("scope", { kind: "lambda-report", metric: "Duration", resourceId: "arn:aws:lambda:eu-west-1:000000000000:function:checkout" }),
    required("spend", { kind: "measure", measure: "tokens", min: 40, max: 40 })
  ]);
  const run = (await g.submit()).data;
  expect(run.results).toEqual(expect.arrayContaining(g.input.cases[0]!.assertions.map(a => expect.objectContaining({ id: a.id, verdict: "pass" }))));
  expect(run.window.measures).toMatchObject({ logicalInvocations: 6, admittedAttempts: 6, tokens: 40 });
});

it.each(["approved","denied"] as const)("evaluates %s Jira from original receipts without dispatch", async decision => {
  const f = await fixture({ jira: true, approvals: true, normalEntry: true });
  await f.process();
  const ref = f.state.executionRepository.waitingApprovals()[0]!.ref;
  await f.state.approvals.resolve({ ...owner, principalId: "user-maya" }, workspace, ref.approvalId, { ...accept, decision }, current);
  await f.state.reconcileApprovals();
  await f.process();
  const n = decision === "approved" ? 1 : 0, counters = { ...f.state.jira!.counters };
  const admissions = vi.spyOn(f.state.executionRepository, "create");
  const deliveries = vi.spyOn(f.state.executionQueue, "enqueue");
  const terminal = await f.inspect();
  const g = await golden(f, [required("review", { kind: "approval", tool: jira, status: n ? "consumed" : "denied" }),
    ...(n ? [required("issue-after-review", { kind: "approved-jira-issue" }), required("publication", { kind: "task", outcome: "issue-published" })] : []),
    required("entries", { kind: "measure", measure: "jiraEntries", min: n, max: n }),
    required("effects", { kind: "measure", measure: "jiraEffects", min: n, max: n })]);
  const [initial, duplicate] = await Promise.all([g.submit(), g.submit()]);
  expect(initial.data.results.filter(r => r.verdict !== "pass")).toEqual([]);
  expect(duplicate.data).toEqual(initial.data);
  await g.submit("fresh");
  expect((await g.engine.history(owner, workspace, current)).data).toHaveLength(2);
  expect(admissions).not.toHaveBeenCalled();
  expect(deliveries).not.toHaveBeenCalled();
  expect(await f.inspect()).toEqual(terminal);
  expect(f.state.jira!.counters).toEqual(counters);
  expect(counters).toMatchObject({ entries: n, creations: n, replays: 0 });
  if (n) {
    const saved = await g.submit();
    await f.state.workspaces.changeMemberRole(owner, workspace, "membership-jira-reviewer", "viewer");
    expect(saved.current()).toBe(false);
    await expect(g.engine.get(owner, workspace, saved.data.id, current)).rejects.toThrow();
  }
});

it("checks evidence authority inside the result commit and keeps the submission key available", async () => {
  const f = await fixture({ question, normalEntry: true });
  await f.process();
  const g = await golden(f, [quality("faithfulness", "faithfulness")]);
  const document = (await f.state.knowledge.listDocuments(owner, "workspace-checkout")).find(d => d.slug === "checkout-order-flow")!;
  const sourceOwner = { ...owner, principalId: "user-maya" };
  const identity = f.state.identity, commit = identity.commitManagementEvent.bind(identity);
  let denyId: string | undefined;
  vi.spyOn(identity, "commitManagementEvent").mockImplementationOnce(async (...args) => {
    expect(args[0].action).toBe("agent-evaluation:complete");
    const deny = await f.state.resourceGrants.add(sourceOwner, "workspace-checkout", {
      resourceType: "knowledge-document", resourceId: document.id, subjectType: "user", subjectId: owner.principalId,
      effect: "deny", actions: ["knowledge:read"], expiresAt: null
    });
    denyId = deny.id;
    return commit(...args);
  });
  await expect(g.submit()).rejects.toThrow(/authority changed/);
  expect((await identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "agent-evaluation:complete")).toEqual([]);
  await f.state.resourceGrants.remove(sourceOwner, "workspace-checkout", denyId!);
  expect((await g.engine.history(owner, workspace, current)).data).toEqual([]);
  const saved = await g.submit();
  expect((await g.engine.get(owner, workspace, saved.data.id, current)).data).toEqual(saved.data);
  await f.runtime.reset();
  expect(saved.current()).toBe(false);
  await expect(f.runtime.state.agentEvaluation.get(owner, workspace, saved.data.id, current)).rejects.toThrow();
});

it.each([true,false])("preserves settled guardrail usage with recording loss=%s", async loss => {
  const canary = "AC_CANARY_EVALUATION_PAYLOAD";
  const f = await fixture({ jira: true, approvals: true, beforeTraceAppend: d => { if (loss && d.kind === "guardrail") throw Error("observer offline"); },
    script: () => ({ kind: "tool-calls", calls: [{ id: "proposal", tool: jira, arguments: { projectKey: "CHECKOUT", summary: "Review", description: canary } }] }) });
  await f.process();
  const g = await golden(f, [required("blocked", { kind: "observation", event: "proposal-blocked" }),
    required("effects", { kind: "measure", measure: "jiraEffects", min: 0, max: 0 }), required("cost", { kind: "measure", measure: "costUsdMicros", min: 9, max: 9 })]);
  const r = (await g.submit()).data;
  expect(r.verdict).toBe(loss ? "indeterminate" : "pass");
  expect(r.window).toMatchObject({ observationLoss: loss, measures: { jiraEntries: 0, jiraEffects: 0, tokens: 10 } });
  expect(JSON.stringify(r)).not.toContain(canary);
});

it("requires the original connector delegation when reopening derived metrics", async () => {
  const f = await fixture({ normalEntry: true, question: "Why was the journal selected?" });
  await f.process();
  const g = await golden(f, [required("terminal", { kind: "terminal", status: "succeeded" })]);
  const run = await g.submit();
  const reviewer = { ...owner, principalId: "user-maya" }, sourceWorkspace = "workspace-checkout";
  const source = (await f.state.sources.listSources(reviewer, sourceWorkspace)).find(s => s.name === "Journal design sources")!;
  if (!source.connectorId) throw Error("Missing fixture connector");
  const hits = await f.state.retrieval.search(owner, sourceWorkspace, {query:"journal design interview", strategy:"lexical", topK:5});
  const pointer = CitationPointerDto.strip().parse(hits.find(h => h.title === "Journal design interview")!.citation);
  const standalone = await f.state.executionService.create(owner, workspace, { agentProfileId:f.record.agentProfileId, knowledgeQuestion:{ question:"Hello?" } });
  await f.process();
  const independent = (await g.engine.save(owner, workspace, { ...g.input, cases:[{...g.input.cases[0]!, referenceExecutionId:standalone.id,
    expectedSources:[pointer], referenceOrigin:"reviewer-authored", referenceAnswer:"The journal preserves event ordering."}] }, current)).data;
  const retained = (await g.engine.submit(owner, workspace, {datasetId:independent.id,datasetVersion:1,caseId:"golden",
    executionId:standalone.id,idempotencyKey:"separate-journal-source"},current));
  const governance = f.state.connectorGovernance;
  const detail = await governance.inspect(reviewer, sourceWorkspace, source.connectorId, current);
  const grant = detail.data.grants.find(g => g.authorisation.kind === "delegation" && g.principalId === owner.principalId)!;
  await governance.revoke(reviewer, sourceWorkspace, source.connectorId, grant.id, detail.data.revision, current);
  expect(run.current()).toBe(false);
  expect(retained.current()).toBe(false);
  await expect(g.engine.get(f.actor, workspace, retained.data.id, current)).rejects.toThrow();
  await expect(g.engine.get(f.actor, workspace, run.data.id, current)).rejects.toThrow();
});

it("withholds evaluations derived from a retired private skill", async () => {
  let skillId = "";
  const f = await fixture({ question, normalEntry: true, configure: async state => {
    const skill = await state.management.saveSkill(owner, workspace, privateDraft);
    skillId = skill.id;
    const profile = await state.compositionRepository.findProfile(workspace, "agent-knowledge-assistant");
    await state.management.select(owner, workspace, profile!.id, { expectedRevision: 0, expectedVersionId: profile!.currentVersionId!,
      skill: { id: skill.id, version: 1 } });
  } });
  await f.process();
  const g = await golden(f, [required("terminal", { kind: "terminal", status: "succeeded" })]);
  const run = await g.submit();
  const comparison = await g.engine.compare(owner, workspace, run.data.id, run.data.id, current, "candidate");
  expect(JSON.stringify([run.data, comparison.data])).not.toContain(privateDraft.instructions);
  await f.state.management.saveSkill(owner, workspace, { ...privateDraft, skillId, expectedVersion: 1, status: "disabled" });
  expect(comparison.current()).toBe(false);
  await expect(g.engine.compare(owner, workspace, run.data.id, run.data.id, current, "candidate")).rejects.toThrow();
  expect(run.current()).toBe(false);
  await expect(g.engine.get(owner, workspace, run.data.id, current)).rejects.toThrow();
});

it("rejects stale versions and withholds results when session or evidence authority changes while judging", async () => {
  const f = await fixture({ question, normalEntry: true });
  await f.process();
  const g = await golden(f, [quality("faithfulness", "faithfulness")]);
  const next = { ...g.input, description: "Reviewed again" };
  const prior = { id: g.dataset.id, version: 1 };
  const v2 = await g.engine.save(owner, workspace, next, current, prior);
  expect(v2.data.cases).toEqual(g.dataset.cases);
  await expect(g.engine.save(owner, workspace, next, current, prior)).rejects.toThrow(/version/i);
  expect((await g.engine.datasets(owner, workspace, current, prior.id)).data.map(d => d.description)).toEqual([g.input.description, next.description]);
  let session = true;
  vi.spyOn(ScriptedAgentJudge.prototype, "judge").mockImplementationOnce(async () => { session = false; return {}; });
  await expect(g.submit("session", f.record.id, () => session)).rejects.toThrow();
  expect((await g.engine.history(owner, workspace, current)).data).toEqual([]);
  vi.spyOn(ScriptedAgentJudge.prototype, "judge").mockImplementationOnce(async () => {
    await f.state.resourceGrants.add(owner, workspace, { resourceId: f.record.agentProfileId, resourceType: "agent", subjectType: "user",
      subjectId: owner.principalId, effect: "deny", actions: ["agent:execute"], expiresAt: null });
    return {};
  });
  await expect(g.submit("revoked")).rejects.toThrow();
  await f.runtime.reset();
  await expect(g.engine.get(owner, workspace, "missing", current)).rejects.toThrow();
});
