import { expect, it, vi } from "vitest";
import { InMemoryToolPolicies } from "@agentcontext/adapters-mock";
import { ToolPolicyInputDto } from "@agentcontext/contracts";
import type { ToolPolicyInput } from "@agentcontext/domain";
import { fixture, owner, workspace } from "./graph-test-fixture";

const current = () => true;
const input: ToolPolicyInput = { name: "Restrict metrics", tool: { kind: "family", id: "lambda-metrics" },
  scope: { kind: "any" }, agentProfileId: null, subject: { kind: "members" }, expiresAt: null, status: "active", effect: "deny" };
type Env = Awaited<ReturnType<typeof fixture>>;
const events = async (f: Env) => (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.resourceType === "tool-policy");

it("commits one racing edit, audits status changes, and scopes reads and revisions to the owning workspace", async () => {
  const f = await fixture(), service = f.state.toolPolicies;
  const { data } = await service.save(owner, workspace, input, current);
  const edit = { id: data.id, expectedRevision: 1 };
  const results = await Promise.allSettled([1, 2].map(() => service.save(owner, workspace, { ...input, status: "disabled" }, current, edit)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await service.save(owner, workspace, input, current, { ...edit, expectedRevision: 2 });
  await service.save(owner, workspace, { ...input, name: "Updated" }, current, { ...edit, expectedRevision: 3 });
  expect((await events(f)).map(e => [e.action, e.metadata.policyRevision, e.metadata.policyEpoch])).toEqual([
    ["tool-policy:create",1,1], ["tool-policy:disable",2,2], ["tool-policy:enable",3,3], ["tool-policy:update",4,4]
  ]);
  expect((await service.list(owner, "workspace-cloud", current)).data).toEqual([]);
  await expect(service.save(owner, "workspace-cloud", input, current, edit)).rejects.toThrow("unavailable");
  await expect(service.list({ ...owner, organisationId: "other" }, workspace, current)).rejects.toThrow();
});

it("hides newly inaccessible selectors and rejects blind replacement of their configuration", async () => {
  const f = await fixture();
  const { data } = await f.state.toolPolicies.save(owner, workspace, input, current);
  const prepared = await f.state.toolPolicies.list(owner, workspace, current);
  await f.state.resourceGrants.add(owner, workspace, { resourceType: "tool", resourceId: "lambda-metrics", subjectType: "user",
    subjectId: owner.principalId, effect: "deny", actions: ["tool:read"], expiresAt: null });
  expect(prepared.current()).toBe(false);
  expect((await f.state.toolPolicies.list(owner, workspace, current)).data).toEqual([]);
  await expect(f.state.toolPolicies.save(owner, workspace, input, current, { id: data.id, expectedRevision: 1 })).rejects.toThrow("unavailable");
  expect(await events(f)).toHaveLength(1);
});

it.each(["session", "resource grant", "clock expiry", "reset", "audit failure"] as const)(
  "leaves no policy or success audit when %s changes at the commit barrier", async fault => {
    const f = await fixture();
    let session = true;
    const identity = f.state.identity;
    const commit = identity.commitManagementEvent.bind(identity);
    if (fault === "clock expiry") {
      // Bound an otherwise permitted selector proof to exercise the IAM grant deadline at commit.
      const allow = f.state.authorisation.evaluateWithValidity.bind(f.state.authorisation);
      vi.spyOn(f.state.authorisation, "evaluateWithValidity").mockImplementation(async req => {
        const result = await allow(req);
        return req.action === "tool:read" ? { ...result, validUntil: Date.parse(f.record.createdAt) + 10 } : result;
      });
    }
    vi.spyOn(identity, "commitManagementEvent").mockImplementationOnce(async (...args) => {
      if (fault === "session") session = false;
      if (fault === "clock expiry") f.advance(10);
      if (fault === "reset") await f.runtime.reset();
      if (fault === "resource grant") await f.state.resourceGrants.add(owner, workspace, {
        resourceType: "tool", resourceId: input.tool.id, subjectType: "user", subjectId: owner.principalId,
        actions: ["tool:read"], expiresAt: null, effect: "deny"
      });
      if (fault === "audit failure") throw new Error("Injected audit persistence failure");
      return commit(...args);
    });
    await expect(f.state.toolPolicies.save(owner, workspace, input, () => session)).rejects.toThrow();
    expect(await events(f)).toHaveLength(0);
    expect((await f.runtime.state.toolPolicies.list(owner, workspace, current)).data).toEqual([]);
  });

it("rejects a connector selector when its temporary session expires before the atomic commit", async () => {
  const f = await fixture({ independent: true, sessionRemainingMs: 10 });
  const connectorId = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
  const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
  vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce((...args) => { f.advance(10); return commit(...args); });
  await expect(f.state.toolPolicies.save(owner, workspace, { ...input, scope: { kind: "connector", connectorId } }, current)).rejects.toThrow();
  expect(await events(f)).toHaveLength(0);
  expect((await f.state.toolPolicies.list(owner, workspace, current)).data).toEqual([]);
});

it("fails explicitly on workspace epoch or row revision exhaustion without auditing a change", async () => {
  const f = await fixture();
  const { data } = await f.state.toolPolicies.save(owner, workspace, input, current);
  const epoch = vi.spyOn(InMemoryToolPolicies.prototype, "epoch").mockReturnValue(Number.MAX_SAFE_INTEGER);
  try { await expect(f.state.toolPolicies.save(owner, workspace, input, current)).rejects.toThrow("exhausted"); }
  finally { epoch.mockRestore(); }
  const rows = vi.spyOn(InMemoryToolPolicies.prototype, "policies").mockReturnValue([{ ...data, revision: Number.MAX_SAFE_INTEGER }]);
  try {
    await expect(f.state.toolPolicies.save(owner, workspace, input, current, { id: data.id, expectedRevision: Number.MAX_SAFE_INTEGER })).rejects.toThrow("exhausted");
  } finally { rows.mockRestore(); }
  expect(await events(f)).toHaveLength(1);
  expect((await f.state.toolPolicies.list(owner, workspace, current)).data).toEqual([data]);
});

it("rejects unavailable targets, internal AWS selectors and resource-region-capability mismatches with one generic response", async () => {
  const f = await fixture({ question: "Which service owns checkout?" });
  const [connector] = await f.state.awsConnectors.discover(owner, workspace);
  const row = connector!.resources[0]!;
  const changes: Partial<ToolPolicyInput>[] = [
    { subject: { kind: "user", userId: "user-olivia" } }, { agentProfileId: "elsewhere" }, { tool: { kind: "family", id: "jira-write" } },
    { tool: { kind: "exact", id: "lambda-metrics", version: 99 } },
    { tool: { kind: "exact", id: "search-published", version: 3 }, scope: { kind: "connector", connectorId: connector!.id } },
    { scope: { kind: "resource", connectorId: connector!.id, resourceId: row.providerResourceId, region: "us-west-2", capability: "cloudwatch:metrics" } },
    { scope: { kind: "resource", connectorId: connector!.id, resourceId: row.providerResourceId, region: row.region, capability: "lambda:inventory" } }
  ];
  for (const change of changes) {
    await expect(f.state.toolPolicies.save(owner, workspace, { ...input, ...change }, current)).rejects.toThrow("Policy or selector unavailable");
  }
  for (const extra of [{ expiresAt: "tomorrow" }, { script: "allow" }, { subject: { kind: "members", userId: owner.principalId } }]) {
    expect(ToolPolicyInputDto.safeParse({ ...input, ...extra }).success).toBe(false);
  }
  expect(await events(f)).toEqual([]);
});
