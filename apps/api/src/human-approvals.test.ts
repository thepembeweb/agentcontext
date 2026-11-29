import { afterEach, expect, it, vi } from "vitest";
import { demoToolPolicies, prepareApprovalFixture } from "@agentcontext/demo-runtime";
import { fixture, latch } from "./graph-test-fixture";
import { InMemoryApprovals, InMemoryToolPolicies } from "@agentcontext/adapters-mock";
import { ApprovalBindingDto, ToolPolicyInputDto } from "@agentcontext/contracts";
import { canTransitionApproval, type ModelJson } from "@agentcontext/domain";
import { SyntheticLambdaData, SyntheticMetricsAdapter } from "@agentcontext/adapters-mock/execution";
import { approvalFixture, accept, current, manager, requester, ws } from "./approval-test-fixture";

type Env = Awaited<ReturnType<typeof approvalFixture>>;
let env: Env | undefined;
async function open(options?: Parameters<typeof approvalFixture>[0]) { return env = await approvalFixture(options); }
afterEach(async () => { await env?.finish(); env = undefined; vi.restoreAllMocks(); });

it.each(["metrics","configuration","inventory"] as const)("binds and consumes the exact %s once without provider issue", async operation => {
  const metrics = vi.spyOn(SyntheticMetricsAdapter.prototype, "prepare"), configuration = vi.spyOn(SyntheticLambdaData.prototype, "configuration");
  const f = await open({ operation });
  const [a,b] = await Promise.all([f.request(), f.request()]);
  expect(a).toEqual(b);
  expect(ApprovalBindingDto.parse(a.binding)).toEqual(a.binding);
  expect(a.binding).toMatchObject({ executionId: f.record.id, invocationId: f.intent.invocationId, argumentHash: f.intent.argumentsHash,
    connectorId: f.intent.connectorId, resource: f.intent.resource, obligations: [{ id: f.rule.id, version: 1 }] });
  if (operation === "inventory") expect(a.binding.resource?.members?.length).toBeGreaterThan(0);
  expect((await f.service.list(requester, ws, current)).data).toHaveLength(1);
  const resolve = () => f.service.resolve(manager, ws, a.id, accept, current);
  const [first, replay] = await Promise.all([resolve(), resolve()]);
  expect(first.data).toEqual(replay.data);
  await expect(f.service.resolve(manager, ws, a.id, { ...accept, decision: "denied" }, current)).rejects.toThrow();
  const receipt = await f.admit();
  const reordered = Object.fromEntries(Object.entries(f.operation.args).reverse());
  const boundary = vi.fn(() => undefined);
  const use = () => f.service.consume(f.access, a.id, receipt, reordered, boundary);
  const claims = await Promise.all([use(), use()]);
  expect(claims.map(c => c.kind).sort()).toEqual(["historical","recorded"]);
  expect(claims.map(c => c.witness).sort()).toEqual(["completed", "not-repeated"]);
  expect(claims[0]!.consumption).toEqual(claims[1]!.consumption);
  expect((await use()).kind).toBe("historical");
  expect(boundary).toHaveBeenCalledTimes(1);
  expect((await f.service.detail(manager, ws, a.id, current)).data).toMatchObject({ status: "consumed", revision: 3 });
  const audit = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.resourceType === "approval");
  expect(audit.map(e => e.action).sort()).toEqual(["approval:approved","approval:consumed","approval:pending"]);
  expect(audit.find(e => e.action === "approval:consumed")?.metadata).toMatchObject({ requesterId: requester.principalId,
    invocationId: f.intent.invocationId, correlationId: f.record.id, attemptId: receipt.attemptId, approvalRevision: 3 });
  expect(JSON.stringify(audit)).not.toContain("functionName");
  expect(metrics).not.toHaveBeenCalled(); expect(configuration).not.toHaveBeenCalled();
});

it.each(["changed", "added", "removed", "fence", "attempt", "invocation"] as const)("rejects a changed %s without consuming", async fault => {
  const f = await open(), a = await f.request();
  await f.service.resolve(manager, ws, a.id, accept, current);
  const receipt = await f.admit();
  const args: Record<string, ModelJson> = { ...f.operation.args };
  if (fault === "changed") args.minutes = 16;
  if (fault === "added") args.extra = true;
  if (fault === "removed") delete args.functionName;
  const actual = { ...receipt, ...(fault === "attempt" && { ordinal: 2 }), ...(fault === "invocation" && { invocationId: "0".repeat(64) }),
    ...(fault === "fence" && { fence: { ...receipt.fence, fencingToken: receipt.fence.fencingToken + 1 } }) };
  await expect(f.service.consume(f.access, a.id, actual, args)).rejects.toThrow();
  expect((await f.service.detail(manager, ws, a.id, current)).data.status).toBe("approved");
});

it.each(["pending","denied","expired","invalidated"] as const)("rejects consumption of a %s record", async state => {
  const f = await open({ policy: { approval: { minimumRole: "owner", lifetimeMs: 5 } } }), a = await f.request();
  if (state !== "pending") await f.service.resolve(manager, ws, a.id, { ...accept, decision: state === "denied" ? "denied" : "approved" }, current);
  if (state === "invalidated") await f.state.toolPolicies.retire(manager, ws, f.rule.id, 1, current);
  if (state === "expired") { f.advance(5); expect((await f.service.detail(manager, ws, a.id, current)).data.status).toBe("expired"); f.advance(-3); }
  if (state === "expired" || state === "invalidated") expect((await f.service.refresh(f.access, a.id)).status).toBe(state);
  if (state === "denied") await expect(f.request()).rejects.toThrow();
  await expect(f.service.consume(f.access, a.id, await f.admit(), f.operation.args)).rejects.toThrow();
  expect((await f.service.detail(requester, ws, a.id, current)).data.status).toBe(state);
});

it.each(["editor","viewer","nonmember","other organisation","cross workspace","self"] as const)("withholds resolution from %s", async fault => {
  const f = await open(), a = await f.request();
  const actor = { ...manager, ...(fault === "other organisation" && { organisationId: "elsewhere" }),
    principalId: fault === "cross workspace" || fault === "other organisation" ? manager.principalId :
      fault === "viewer" ? "user-jordan" : fault === "nonmember" ? "user-olivia" : requester.principalId };
  await expect(f.service.resolve(actor, fault === "cross workspace" ? "workspace-cloud" : ws, a.id, accept, current)).rejects.toThrow();
  expect((await f.service.detail(manager, ws, a.id, current)).data.revision).toBe(1);
});

it("defaults to an independent owner and rejects a request without any eligible reviewer", async () => {
  const f = await open({ principal: manager.principalId });
  await expect(f.request()).rejects.toThrow();
  expect((await f.service.list(manager, ws, current)).data).toEqual([]);
});

it.each(["viewer","editor"] as const)("admits an explicitly eligible %s reviewer", async minimumRole => {
  const f = await open({ principal: manager.principalId, policy: { approval: { minimumRole, lifetimeMs: 15 } } }), a = await f.request();
  const approver = { ...manager, principalId: minimumRole === "viewer" ? "user-jordan" : "user-alex" };
  expect((await f.service.resolve(approver, ws, a.id, accept, current)).data.status).toBe("approved");
});

it("withholds a request from a suspended reviewer and after a policy tightens the minimum role", async () => {
  const f = await open({ policy: { approval: { minimumRole: "viewer", lifetimeMs: 50 } } }), row = await f.request();
  const viewer = { ...manager, principalId: "user-jordan" };
  expect((await f.service.detail(viewer, ws, row.id, current)).data.status).toBe("pending");
  await f.state.users.update({ ...manager, principalId: "user-olivia" }, viewer.principalId, { status: "suspended" });
  await expect(f.service.resolve(viewer, ws, row.id, accept, current)).rejects.toThrow();
  await f.state.users.update({ ...manager, principalId: "user-olivia" }, viewer.principalId, { status: "active" });
  await f.state.toolPolicies.save(manager, ws, { ...f.policy, approval: { minimumRole: "owner", lifetimeMs: 50 } }, current,
    { id: f.rule.id, expectedRevision: f.rule.revision });
  await expect(f.service.detail(viewer, ws, row.id, current)).rejects.toThrow();
  expect((await f.service.detail(requester, ws, row.id, current)).data.status).toBe("invalidated");
});

it.each(["allow", "deny"] as const)("requires a trusted approval decision despite a %s policy", async effect => {
  const f = await open({ policy: { effect } }); await expect(f.request()).rejects.toThrow();
});
it.each(["pending","approved"] as const)("expires %s at equality without rollback", async status => {
  const f = await open({ policy: { approval: { minimumRole: "owner", lifetimeMs: 5 } } }), a = await f.request();
  if (status === "approved") await f.service.resolve(manager, ws, a.id, accept, current);
  f.advance(4); expect((await f.service.detail(manager, ws, a.id, current)).data.status).toBe(status);
  f.advance(1); expect((await f.service.detail(manager, ws, a.id, current)).data.status).toBe("expired");
  f.advance(-1); await expect(f.service.resolve(manager, ws, a.id, { ...accept, decision: "denied" }, current)).rejects.toThrow();
});

it.each(["deny","retire","role","lifetime","unrelated","new obligation","policy expiry"] as const)("rejects obsolete entitlements after %s", async fault => {
  const expiry = new Date(Date.UTC(2026,0,1) + 3).toISOString();
  const f = await open({ policy: fault === "policy expiry" ? { expiresAt: expiry } : {} }), a = await f.request();
  await f.service.resolve(manager, ws, a.id, accept, current);
  if (fault === "retire") await f.state.toolPolicies.retire(manager, ws, f.rule.id, 1, current);
  else if (fault === "policy expiry") f.advance(3);
  else if (fault === "role" || fault === "lifetime") await f.state.toolPolicies.save(manager, ws,
    { ...f.policy, approval: { minimumRole: fault === "role" ? "editor" : "owner", lifetimeMs: 20 } }, current, { id: f.rule.id, expectedRevision: 1 });
  else await f.state.toolPolicies.save(manager, ws, { ...f.policy, effect: fault === "deny" ? "deny" : "approval-required",
    ...(fault === "unrelated" && { subject: { kind: "user", userId: manager.principalId } }) }, current);
  await expect(f.service.consume(f.access, a.id, await f.admit(), f.operation.args)).rejects.toThrow();
});

it("intersects minimum reviewer roles and lifetimes across all matching obligations", async () => {
  const f = await open({ policy: { approval: { minimumRole: "viewer", lifetimeMs: 4 } } });
  await f.state.toolPolicies.save(manager, ws, { ...f.policy, approval: { minimumRole: "owner", lifetimeMs: 10 } }, current);
  const a = await f.request();
  expect(a.binding.obligations).toHaveLength(2); expect(a.minimumRole).toBe("owner");
  expect(Date.parse(a.expiresAt) - Date.parse(a.createdAt)).toBe(4);
  await expect(f.service.resolve({ ...manager, principalId:"user-jordan" }, ws, a.id, accept, current)).rejects.toThrow();
});

it.each(["expiry","logout","policy","requester","audit","generation","cancellation"] as const)("fences resolution at commit during %s", async fault => {
  const f = await open({ policy: { approval: { minimumRole: "owner", lifetimeMs: 5 } } }), a = await f.request();
  let active = true;
  const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
  vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce(async (...params) => {
    if (fault === "audit") throw new Error("audit unavailable");
    if (fault === "expiry") f.advance(5);
    if (fault === "logout") active = false;
    if (fault === "policy") await f.state.toolPolicies.retire(manager, ws, f.rule.id, 1, current);
    if (fault === "requester") await f.state.resourceGrants.add(manager, ws, { resourceType: "tool", resourceId: f.intent.tool.id, subjectType: "user",
      subjectId: requester.principalId, actions: ["tool:execute"], effect: "deny", expiresAt: null });
    if (fault === "generation") await f.runtime.reset();
    if (fault === "cancellation") await f.state.executionService.cancel(f.actor, ws, f.record.id);
    return commit(...params);
  });
  await expect(f.service.resolve(manager, ws, a.id, accept, () => active)).rejects.toThrow();
  expect((await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.action === "approval:approved")).toHaveLength(0);
});

it("keeps a committed use when its synchronous witness is interrupted before acknowledgement", async () => {
  const f = await open(), row = await f.request();
  await f.service.resolve(manager, ws, row.id, accept, current);
  const receipt = await f.admit(), witness = vi.fn(() => { throw new Error("lost acknowledgement"); });
  await expect(f.service.consume(f.access, row.id, receipt, f.operation.args, witness)).rejects.toMatchObject({ kind: "consumption-committed", witness: "entered", approvalId: row.id, cause: new Error("lost acknowledgement") });
  expect((await f.service.consume(f.access, row.id, receipt, f.operation.args, witness)).kind).toBe("historical");
  expect(witness).toHaveBeenCalledTimes(1);
  expect((await f.state.identity.audit.listByOrganisation(manager.organisationId)).filter(e => e.action === "approval:consumed")).toHaveLength(1);
});

it("preserves one winner in approval versus denial and rejects stale revisions", async () => {
  const f = await open(), a = await f.request();
  await expect(f.service.resolve(manager, ws, a.id, { ...accept, expectedRevision: 2 }, current)).rejects.toThrow();
  const results = await Promise.allSettled([f.service.resolve(manager, ws, a.id, accept, current),
    f.service.resolve(manager, ws, a.id, { ...accept, decision: "denied" }, current)]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect((await f.service.detail(manager, ws, a.id, current)).data.revision).toBe(2);
});

it.each(["expiry","cancel","generation","IAM","share","tool","approver role","approver removal","audit"] as const)(
  "rejects consumption racing with %s and never signals a new use", async fault => {
    const f = await open({ secondOwner: true, policy: { approval: { minimumRole: "owner", lifetimeMs: 10 } } });
    const a = await f.request();
    await f.service.resolve(manager, ws, a.id, accept, current);
    const receipt = await f.admit(), sentinel = vi.fn(() => undefined);
    const commit = f.state.identity.commitManagementEvent.bind(f.state.identity);
    vi.spyOn(f.state.identity, "commitManagementEvent").mockImplementationOnce(async (...params) => {
      if (fault === "audit") throw new Error("synthetic audit failure");
      if (fault === "expiry") f.advance(10);
      if (fault === "cancel") await f.state.executionService.cancel(requester, ws, f.record.id);
      if (fault === "generation") await f.runtime.reset();
      if (fault === "IAM") await f.state.resourceGrants.add(manager, ws, { resourceType: "tool", resourceId: f.intent.tool.id,
        subjectType: "user", subjectId: requester.principalId, actions: ["tool:execute"], effect: "deny", expiresAt: null });
      if (fault === "share") {
        const id = f.intent.connectorId!, share = f.state.awsRepository.get(id)!.shares.find(s => s.workspaceId === ws)!;
        await f.state.awsConnectors.share({ ...manager, principalId: "user-olivia" }, id, { status: "revoked", workspaceId: ws, expectedRevision: share.revision });
      }
      if (fault === "tool") f.state.compositionRepository.setToolStatus(f.intent.tool, "disabled");
      const second = { ...manager, principalId: "user-maya" };
      if (fault === "approver role") await f.state.workspaces.changeMemberRole(second, ws, "membership-workspace-platform-daniel","editor");
      if (fault === "approver removal") await f.state.workspaces.removeMember(second, ws, "membership-workspace-platform-daniel");
      return commit(...params);
    });
    await expect(f.service.consume(f.access, a.id, receipt, f.operation.args, sentinel)).rejects.toThrow();
    expect(sentinel).not.toHaveBeenCalled();
    expect((await f.state.identity.audit.listByOrganisation(manager.organisationId)).some(e => e.action === "approval:consumed")).toBe(false);
  });

it.each(["tool version","connector","resource","region","inventory","principal","execution","generation","profile","graph"] as const)(
  "rejects a mismatched trusted operation snapshot for %s", async fault => {
    const f = await open({ operation: "inventory" }), row = await f.request();
    await f.service.resolve(manager, ws, row.id, accept, current);
    const receipt = await f.admit(), original = f.state.executionRepository.approvalSubject.bind(f.state.executionRepository);
    vi.spyOn(f.state.executionRepository, "approvalSubject").mockImplementation((scope,id) => {
      const op = original(scope,id);
      if (!op) return null;
      const e = op.execution, i = op.invocation;
      const resource = i.resource!;
      return { ...op, execution: { ...e, ...(fault === "principal" && { principalId: manager.principalId }),
        ...(fault === "execution" && { id: "different" }), ...(fault === "generation" && { simulationGeneration: 7 }),
        ...(fault === "profile" && { agentProfileId: "different" }),
        ...(fault === "graph" && { compositionSnapshot: { ...e.compositionSnapshot, graph: { ...e.compositionSnapshot.graph, version: 77 } } }) },
        invocation: { ...i, ...(fault === "tool version" && { tool: { ...i.tool, version: 88 } }),
          ...(fault === "connector" && { connectorId: "another-connector" }), ...(fault === "resource" && { resource: { ...resource, id: "other" } }),
          ...(fault === "region" && { resource: { ...resource, region: "us-east-1" } }),
          ...(fault === "inventory" && { resource: { ...resource, members: [] } }) } };
    });
    await expect(f.service.consume(f.access,row.id,receipt,f.operation.args)).rejects.toThrow();
  });

it("accepts a replacement lease for the original pending intent and refuses the old worker", async () => {
  const f = await open(), a = await f.request();
  await f.service.resolve(manager, ws, a.id, accept, current);
  f.advance(101);
  const newRun = await f.replace();
  const { access, intent } = await prepareApprovalFixture(newRun, f.state.toolGateway, f.operation.tool, f.operation.args);
  expect(intent.invocationId).toBe(f.intent.invocationId);
  const admitted = await newRun.toolLedger.admitAttempt(intent.invocationId, intent.revision);
  if (admitted.status !== "admitted") throw new Error("Expected replacement receipt");
  expect(admitted.receipt.fence.fencingToken).toBeGreaterThan(f.run.lease.fencingToken);
  await expect(f.service.consume(f.access, a.id, admitted.receipt, f.operation.args)).rejects.toThrow();
  expect((await f.service.consume(access, a.id, admitted.receipt, f.operation.args)).kind).toBe("recorded");
});

it.each(["IAM grant", "Independent session"] as const)("rejects consumption at the exclusive expiry of a current %s", async fault => {
  const entered = latch(), release = latch();
  const f = await fixture({ first: "single-tool", ...(fault === "IAM grant" ? { restricted: true, grantDuration: 10 } :
    { independent: true, delegatePersonalSession: true, sessionRemainingMs: 10, principal: requester.principalId }),
    barrier: async point => { if (point === "after-intent") { entered.open(); await release.wait; } } });
  await f.state.toolPolicies.save(manager, ws, { ...demoToolPolicies.allowMetrics, effect: "approval-required" }, current);
  const work = f.process();
  try {
    await Promise.race([entered.wait, work.then(() => { throw new Error("No current tool intent"); })]);
    const run = f.runs[0]!, access = await run.graphAccess(), [intent] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
    const args = { functionName: "checkout", minutes: 15 };
    const a = await f.state.approvals.request(access, intent!.invocationId, args);
    await f.state.approvals.resolve(manager, ws, a.id, accept, current);
    const attempt = await run.toolLedger.admitAttempt(intent!.invocationId, intent!.revision);
    if (attempt.status !== "admitted") throw new Error("Expected current receipt");
    f.advance(10);
    await expect(f.state.approvals.consume(access, a.id, attempt.receipt, args)).rejects.toThrow();
    expect(f.adapter.dispatchCount).toBe(0);
  } finally { release.open(); await work; }
});

it("rejects untrusted access, an unknown intent, changed request arguments and malformed policy state", async () => {
  const f = await open();
  await expect(f.service.request({ ...f.access }, f.intent.invocationId, f.operation.args)).rejects.toThrow();
  await expect(f.service.request(f.access, "0".repeat(64), f.operation.args)).rejects.toThrow();
  await expect(f.service.request(f.access, f.intent.invocationId, { functionName: "checkout", minutes: 2 })).rejects.toThrow();
  const read = vi.spyOn(InMemoryToolPolicies.prototype, "policies").mockImplementation(() => { throw new Error("Unavailable"); });
  await expect(f.request()).rejects.toThrow(); read.mockRestore();
  expect((await f.service.list(requester, ws, current)).data).toEqual([]);
});

it("binds the Lambda agent's internal published search v2 without storing its protected query", async () => {
  const f = await open({ operation: "configuration" }), tool = { id: "search-published", version: 2 };
  await f.state.workspaces.addMember({ ...manager, principalId: "user-maya" }, "workspace-checkout", "alex@example.test", "viewer");
  await f.state.toolPolicies.save(manager, ws, { ...demoToolPolicies.reviewConfiguration, tool: { kind: "exact", ...tool } }, current);
  const args = { query: "private checkout runbook question" };
  const { access, intent } = await prepareApprovalFixture(f.run, f.state.toolGateway, tool, args, 1);
  const a = await f.service.request(access, intent.invocationId, args);
  expect(a.binding).toMatchObject({ tool, connectorId: null, resource: null, knowledgeScopes: f.record.compositionSnapshot.knowledgeScopes });
  expect(JSON.stringify(a)).not.toContain(args.query);
  const detail = (await f.service.detail(manager, ws, a.id, current)).data;
  expect(detail.preview).toEqual({ operation: "search-published@2", queryDisclosure: "withheld" });
  expect(detail.target).toMatchObject({ workspaces: ["workspace-checkout"] });
  expect(JSON.stringify(detail)).not.toContain(args.query);
  await f.service.resolve(manager, ws, a.id, accept, current);
  const admitted = await f.run.toolLedger.admitAttempt(intent.invocationId, intent.revision);
  if (admitted.status !== "admitted") throw new Error("Expected current receipt");
  expect((await f.service.consume(access, a.id, admitted.receipt, args)).kind).toBe("recorded");
});

it("respects the original execution deadline even with a longer approval lifetime", async () => {
  const f = await open(), a = await f.request(), deadline = f.access.timeAllowance().deadlineMs;
  expect(Date.parse(a.expiresAt)).toBeLessThanOrEqual(deadline);
  await f.service.resolve(manager, ws, a.id, accept, current);
  const receipt = await f.admit();
  f.advance(deadline - Date.parse(a.createdAt));
  await expect(f.service.consume(f.access, a.id, receipt, f.operation.args)).rejects.toThrow();
});

it.each(["creation", "denial"] as const)("preserves state when %s audit persistence fails", async stage => {
  const f = await open(), existing = stage === "denial" ? await f.request() : undefined;
  vi.spyOn(f.state.identity, "commitManagementEvent").mockRejectedValueOnce(new Error("Injected audit failure"));
  if (existing) await expect(f.service.resolve(manager, ws, existing.id, { ...accept, decision: "denied" }, current)).rejects.toThrow();
  else await expect(f.request()).rejects.toThrow();
  const rows = (await f.service.list(requester, ws, current)).data;
  expect(rows).toHaveLength(existing ? 1 : 0);
  if (existing) expect(rows[0]).toMatchObject({ id: existing.id, revision: 1, status: "pending" });
  const audit = await f.state.identity.audit.listByOrganisation(manager.organisationId);
  expect(audit.filter(e => e.resourceType === "approval")).toHaveLength(existing ? 1 : 0);
});

it("rejects revision exhaustion without entering the commit boundary", async () => {
  const f = await open(), row = await f.request(), audit = (await f.state.identity.audit.listByOrganisation(manager.organisationId)).find(e => e.resourceId === row.id)!;
  const repo = new InMemoryApprovals(async (event, apply) => apply(event.timestamp)), guard = vi.fn(current);
  expect(await repo.commit({ ...row, revision: Number.MAX_SAFE_INTEGER + 1 }, Number.MAX_SAFE_INTEGER, audit, guard)).toBe(false);
  expect(guard).not.toHaveBeenCalled();
  expect(repo.list(row.binding.organisationId, ws, row.binding.generation)).toEqual([]);
});

it("rejects unexpected approval policy configuration and terminal rewrites", () => {
  for (const state of ["consumed","denied","expired","invalidated"] as const) expect(canTransitionApproval(state,"pending")).toBe(false);
  for (const effect of ["allow","deny"]) expect(ToolPolicyInputDto.safeParse({ ...demoToolPolicies.allowMetrics, effect, approval: { minimumRole:"editor", lifetimeMs:30 } }).success).toBe(false);
});
