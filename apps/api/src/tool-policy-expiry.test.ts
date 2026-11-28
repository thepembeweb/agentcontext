import { expect, it, vi } from "vitest";
import { SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { KnowledgeAnswerDto } from "@agentcontext/contracts/knowledge-assistant";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import type { ToolPolicyEffect, ToolPolicyInput } from "@agentcontext/domain";
import { fixture, investigator, owner, workspace } from "./graph-test-fixture";

const current = () => true;
type Env = Awaited<ReturnType<typeof fixture>>;
const at = (f: Env, offset: number) => new Date(Date.parse(f.record.createdAt) + offset).toISOString();
const metrics = demoToolPolicies.allowMetrics;
const admin = { ...owner, principalId: "user-olivia" };
async function install(f: Env, effect: ToolPolicyEffect, expires: number | null, policy: ToolPolicyInput = metrics) {
  return f.state.toolPolicies.save(owner, workspace, { ...policy, effect, expiresAt: expires === null ? null : at(f, expires) }, current);
}

it.each(["deny", "approval-required"] as const)("preserves %s when an overlapping allow expires", async effect => {
  const f = await fixture({ first: "single-tool" });
  await install(f, "allow", 5);
  const { data: rule } = await install(f, effect, null);
  for (const delta of [4, 1]) {
    f.advance(delta);
    const execution = delta === 4 ? f.record : await f.state.executionService.create(owner, workspace, { agentProfileId: investigator });
    await f.process();
    const code = effect === "deny" ? "TOOL_POLICY_DENIED" : "TOOL_APPROVAL_REQUIRED";
    expect((await f.state.executionRepository.findById(execution.id))?.terminalOutcome).toMatchObject({ code });
    const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
    expect(events).toContainEqual(expect.objectContaining({ action: "tool:dispatch", metadata: expect.objectContaining({
      correlationId: execution.id, policyId: rule.id, policyEffect: effect, policyReason: code
    }) }));
    expect(f.adapter.dispatchCount).toBe(0);
  }
});

it("refreshes deny, approval and allow at successive exclusive boundaries and preserves expiry through rollback", async () => {
  const f = await fixture({ first: "single-tool" });
  const { data: allow } = await install(f, "allow", null);
  const { data: approval } = await install(f, "approval-required", 10);
  const { data: deny } = await install(f, "deny", 5);
  let elapsed = 0;
  for (const [offset, governing, issued] of [[4, deny, 0], [5, approval, 0], [9, approval, 0], [10, allow, 1], [3, allow, 2]] as const) {
    f.advance(offset - elapsed);
    const execution = elapsed === 0 ? f.record : await f.state.executionService.create(owner, workspace, { agentProfileId: investigator });
    elapsed = offset;
    await f.process();
    const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
    const action = governing.effect === "allow" ? "tool:issue" : "tool:dispatch";
    expect(events).toContainEqual(expect.objectContaining({ action, metadata: expect.objectContaining({
      correlationId: execution.id, policyEpoch: 3, policyEffect: governing.effect, policyId: governing.id
    }) }));
    expect(f.adapter.dispatchCount).toBe(issued);
  }
});

it.each(["deny", "approval-required"] as const)("expires the final %s at equality under the synchronous issue guard", async effect => {
  const f = await fixture({ first: "single-tool" });
  const prepare = f.adapter.prepare.bind(f.adapter);
  vi.spyOn(f.adapter, "prepare").mockImplementationOnce(async request => {
    await install(f, effect, 5);
    f.advance(5);
    return prepare(request);
  });
  await f.process();
  expect(f.adapter.dispatchCount).toBe(1);
  expect((await f.inspect())?.status).toBe("succeeded");
  const issue = (await f.state.identity.audit.listByOrganisation(owner.organisationId)).find(e => e.action === "tool:issue");
  expect(issue?.metadata).toMatchObject({ policyReason: "NO_MATCH", policyEffect: "allow", policyEpoch: 1 });
  expect(issue?.metadata).not.toHaveProperty("policyId");
});

it.each(["IAM", "share"] as const)("policy expiry cannot restore withdrawn %s at issue", async fault => {
  const f = await fixture({ first: "single-tool", barrier: async stage => {
    if (stage !== "after-admission") return;
    if (fault === "IAM") await f.state.resourceGrants.add(owner, workspace, {
      subjectType: "user", subjectId: owner.principalId, resourceType: "tool", resourceId: metrics.tool.id,
      actions: ["tool:execute"], effect: "deny", expiresAt: null
    });
    else {
      const connectorId = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
      const share = f.state.awsRepository.get(connectorId)!.shares.find(s => s.workspaceId === workspace)!;
      await f.state.awsConnectors.share(admin, connectorId, { workspaceId: workspace, expectedRevision: share.revision, status: "revoked" });
    }
    f.advance(5);
  } });
  await install(f, "deny", 5);
  await f.process();
  expect(f.adapter.dispatchCount).toBe(0);
  expect((await f.inspect())?.terminalOutcome).toMatchObject({ code: "TOOL_ACCESS_DENIED" });
  const [row] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
  expect(row?.attempts[0]?.evidence).toEqual({ effect: "not-executed", code: "rejected" });
});

it.each(["deny", "approval-required"] as const)("restores the same historical result at %s expiry without repeating the provider", async effect => {
  const data = new SyntheticLambdaData();
  const f = await fixture({ investigation: { question: "What is the current runtime configuration of checkout?" }, normalEntry: true, lambdaData: data });
  const provider = vi.spyOn(data, "configuration");
  await f.process();
  const read = () => f.state.executionService.getResult(owner, workspace, f.record.id);
  const checkpoints = () => f.state.executionService.listCheckpoints(owner, workspace, f.record.id);
  const result = await read(), history = await checkpoints(), terminal = await f.inspect();
  const ledger = f.state.executionRepository.toolInvocations;
  const invocations = await ledger.listInvocations(f.scope), usage = await ledger.invocationBudget(f.scope);
  expect(provider).toHaveBeenCalledTimes(1);
  await install(f, effect, 5, demoToolPolicies.reviewConfiguration);
  f.advance(4);
  await expect(read()).rejects.toThrow();
  await expect(checkpoints()).rejects.toThrow();
  f.advance(1);
  expect(await read()).toEqual(result);
  expect(await checkpoints()).toEqual(history);
  f.advance(-3);
  expect(await read()).toEqual(result);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(await ledger.listInvocations(f.scope)).toEqual(invocations);
  expect(await ledger.invocationBudget(f.scope)).toEqual(usage);
  expect(await f.inspect()).toEqual(terminal);
});

it("retains whole-answer withholding after expiry when knowledge provenance is inaccessible", async () => {
  const f = await fixture({ question: "Why was the journal selected?", normalEntry: true });
  const search = vi.spyOn(f.state.retrieval, "search");
  await f.process();
  const read = () => f.state.executionService.getResult(owner, workspace, f.record.id);
  const answer = KnowledgeAnswerDto.parse(await read()), terminal = await f.inspect();
  const issued = search.mock.calls.length;
  expect(issued).toBeGreaterThan(0);
  const citation = answer.evidence.find(e => e.id === answer.claims[0]?.evidence)!.citation;
  expect(citation.provenance.some(p => p.type === "interview")).toBe(true);
  const reviewer = { ...owner, principalId: "user-maya" };
  const doc = await f.state.knowledge.getDocument(reviewer, citation.workspaceId, citation.documentId);
  await install(f, "approval-required", 5, demoToolPolicies.allowSearch);
  await expect(read()).rejects.toThrow();
  await f.state.resourceGrants.add(reviewer, citation.workspaceId, { resourceType: "knowledge-source", resourceId: doc.refinerySource!.sourceId,
    actions: ["knowledge:read"], effect: "deny", expiresAt: null, subjectType: "user", subjectId: owner.principalId });
  f.advance(5);
  await expect(read()).rejects.toThrow();
  await expect(f.state.executionService.listCheckpoints(owner, workspace, f.record.id)).rejects.toThrow();
  expect(search).toHaveBeenCalledTimes(issued);
  expect(await f.inspect()).toEqual(terminal);
});
