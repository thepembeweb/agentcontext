import { expect, it, vi } from "vitest";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { maxWorkspaceToolPolicies, type ToolPolicyInput } from "@agentcontext/domain";
import { fixture, owner, workspace } from "./graph-test-fixture";

const current = () => true;
const orgAdmin = { ...owner, principalId: "user-olivia" };
const metrics = demoToolPolicies.allowMetrics;

it("retires a redacted tuple after share withdrawal and preserves the decision that previously denied issue", async () => {
  const f = await fixture({ investigation: { question: "What is the current runtime configuration of checkout?" }, normalEntry: true });
  const service = f.state.toolPolicies, input = demoToolPolicies.denyCheckoutInventory;
  const { data: rule } = await service.save(owner, workspace, input, current);
  await f.process();
  const terminal = await f.inspect();
  expect(terminal?.terminalOutcome).toMatchObject({ code: "TOOL_POLICY_DENIED" });
  const audit = () => f.state.identity.audit.listByOrganisation(owner.organisationId);
  const decision = (await audit()).find(event => event.metadata.policyId === rule.id && event.metadata.policyReason === "TOOL_POLICY_DENIED");
  expect(decision).toBeDefined();
  const prepared = await service.list(owner, workspace, current);
  const connectorId = input.scope.connectorId;
  const share = f.state.awsRepository.get(connectorId)!.shares.find(s => s.workspaceId === workspace)!;
  const revoked = await f.state.awsConnectors.share(orgAdmin, connectorId, { workspaceId: workspace, status: "revoked", expectedRevision: share.revision });
  expect(prepared.current()).toBe(false);
  expect((await service.list(owner, workspace, current)).data).toEqual([]);
  const summary = await service.listLifecycle(owner, workspace, current);
  expect(summary.data).toEqual([{ id: rule.id, revision: 1, effect: "deny", status: "active", selectorsAvailable: false }]);
  await expect(service.save(owner, workspace, metrics, current, { id: rule.id, expectedRevision: 1 })).rejects.toThrow("unavailable");
  await expect(service.retire(owner, "workspace-cloud", rule.id, 1, current)).rejects.toThrow("unavailable");
  await expect(service.retire(owner, workspace, rule.id, 2, current)).rejects.toThrow("changed");
  const { data } = await service.retire(owner, workspace, rule.id, 1, current);
  expect(data).toEqual({ id: rule.id, revision: 2, status: "retired" });
  expect(summary.current()).toBe(false);
  const events = await audit();
  expect(events).toContainEqual(decision);
  const retirement = events.find(e => e.action === "tool-policy:retire")!;
  expect(retirement.metadata).toEqual({ policyEpoch: 2, policyRevision: 2, policyEffect: "deny" });
  expect(await f.inspect()).toEqual(terminal);
  await f.state.awsConnectors.share(orgAdmin, connectorId, { workspaceId: workspace, status: "active", resources: share.resources, expectedRevision: revoked.revision });
  expect((await service.listLifecycle(owner, workspace, current)).data).toEqual([]);
  await expect(service.save(owner, workspace, input, current, { id: rule.id, expectedRevision: 2 })).rejects.toThrow("unavailable");
  const next = await f.state.executionService.create(f.actor, workspace, { agentProfileId: f.record.agentProfileId, investigation: { question: "What is the current runtime configuration of checkout?" } });
  await f.process();
  expect((await f.state.executionRepository.findById(next.id))?.status).toBe("succeeded");
});

it.each(["Independent expiry", "removed member", "inaccessible agent", "unavailable registration"] as const)(
  "separates record administration from configuration eligibility after %s", async fault => {
    const f = await fixture(fault === "Independent expiry" ? { independent: true, sessionRemainingMs: 10 } : {});
    const service = f.state.toolPolicies;
    const exact = { kind: "exact", id: "lambda-metrics", version: 1 } as const;
    const input: ToolPolicyInput = { ...metrics, status: "disabled", tool: exact };
    if (fault === "Independent expiry") input.scope = { kind: "connector", connectorId: f.record.compositionSnapshot.connectorBindings[0]!.connectorId };
    if (fault === "removed member") input.subject = { kind: "user", userId: "user-alex" };
    const { data: rule } = await service.save(owner, workspace, input, current);
    if (fault === "Independent expiry") f.advance(10);
    if (fault === "removed member") await f.state.workspaces.removeMember(owner, workspace, "membership-workspace-platform-alex");
    if (fault === "unavailable registration") f.state.compositionRepository.setToolStatus(exact, "disabled");
    if (fault === "inaccessible agent") await f.state.resourceGrants.add(owner, workspace, { resourceType: "agent", resourceId: f.record.agentProfileId,
      actions: ["agent:read"], effect: "deny", expiresAt: null, subjectType: "user", subjectId: owner.principalId });
    const summary = { id: rule.id, status: "disabled", effect: "allow", revision: 1, selectorsAvailable: false };
    expect((await service.listLifecycle(owner, workspace, current)).data).toEqual([summary]);
    await expect(service.save(owner, workspace, { ...input, status: "active" }, current, { id: rule.id, expectedRevision: 1 })).rejects.toThrow("unavailable");
    if (fault === "unavailable registration") {
      f.state.compositionRepository.setToolStatus({ id: "lambda-metrics", version: 1 }, "active");
      expect((await service.listLifecycle(owner, workspace, current)).data).toEqual([{ ...summary, selectorsAvailable: true }]);
    }
    await service.retire(owner, workspace, rule.id, 1, current);
    expect((await service.listLifecycle(owner, workspace, current)).data).toEqual([]);
  });

it("recovers a slot even when all 64 selectors have become unavailable", async () => {
  const f = await fixture(), service = f.state.toolPolicies;
  const input = { ...metrics, tool: { kind: "exact", id: "lambda-metrics", version: 1 } } as const;
  for (let i = 0; i < maxWorkspaceToolPolicies; i++) await service.save(owner, workspace, input, current);
  await expect(service.save(owner, workspace, input, current)).rejects.toThrow("capacity");
  f.state.compositionRepository.setToolStatus(input.tool, "disabled");
  const before = (await service.listLifecycle(owner, workspace, current)).data;
  expect(before).toHaveLength(maxWorkspaceToolPolicies);
  expect(before.every(s => !s.selectorsAvailable)).toBe(true);
  const first = before[0]!;
  await service.retire(owner, workspace, first.id, first.revision, current);
  const next = await service.save(owner, workspace, demoToolPolicies.reviewConfiguration, current);
  expect(next.data.id).not.toBe(first.id);
  expect((await service.listLifecycle(owner, workspace, current)).data).toHaveLength(maxWorkspaceToolPolicies);
});

it.each(["session", "generation", "IAM", "epoch", "audit"] as const)("keeps retirement atomic under a %s race", async fault => {
  const f = await fixture(), service = f.state.toolPolicies;
  const { data: rule } = await service.save(owner, workspace, metrics, current);
  const alternate = { ...owner, principalId: "user-alex" };
  if (fault === "IAM") await f.state.workspaces.changeMemberRole(owner, workspace, "membership-workspace-platform-alex", "owner");
  const before = await service.listLifecycle(owner, workspace, current);
  const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
  let session = true;
  vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce(async (...args) => {
    if (fault === "session") session = false;
    if (fault === "generation") await f.runtime.reset();
    if (fault === "IAM") await f.state.workspaces.changeMemberRole(alternate, workspace, "membership-workspace-platform-daniel", "editor");
    if (fault === "epoch") await service.save(owner, workspace, metrics, current);
    if (fault === "audit") throw new Error("Injected audit persistence failure");
    return commit(...args);
  });
  await expect(service.retire(owner, workspace, rule.id, 1, () => session)).rejects.toThrow();
  expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).some(e => e.action === "tool-policy:retire")).toBe(false);
  if (fault !== "generation") expect((await service.list(fault === "IAM" ? alternate : owner, workspace, current)).data).toContainEqual(rule);
  if (fault === "audit" || fault === "session") expect(before.current()).toBe(true);
});
