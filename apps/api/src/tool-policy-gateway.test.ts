import { describe, expect, it, vi } from "vitest";
import { InMemoryToolPolicies } from "@agentcontext/adapters-mock";
import { InMemoryToolResults, SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import type { ToolPolicyInput } from "@agentcontext/domain";
import { demoToolPolicies } from "@agentcontext/demo-runtime";
import { fixture, investigator, latch, owner, workspace } from "./graph-test-fixture";
import { KnowledgeAnswerDto } from "@agentcontext/contracts/knowledge-assistant";
import { alex, privateDraft, proposal } from "./management-test-fixture";
import { knowledgeDecision } from "./scripted-knowledge";

const current = () => true;
const metrics: ToolPolicyInput = { name: "Review metrics", subject: { kind: "members" },
  tool: { kind: "exact", id: "lambda-metrics", version: 1 }, agentProfileId: investigator,
  scope: { kind: "any" }, effect: "allow", status: "active", expiresAt: null };
const question = "Which service handles checkout order processing?";
const investigation = { question: "What is the current runtime configuration of checkout?" };
type Env = Awaited<ReturnType<typeof fixture>>;
const save = (f: Env, input: Partial<ToolPolicyInput>) => f.state.toolPolicies.save(owner, workspace, { ...metrics, ...input }, current);
const ledger = (f: Env) => f.state.executionRepository.toolInvocations.listInvocations(f.scope);
const outcome = async (f: Env) => (await f.inspect())?.terminalOutcome;

describe("governing policy audit at the actual gateway boundaries", () => {
  it("attributes each boundary to its own governing revision across asynchronous preparation and review", async () => {
    const f = await fixture({ first: "single-tool" });
    const input = { ...metrics, name: "private configuration label" };
    const { data: rule } = await save(f, input);
    let revision = rule.revision;
    const record = f.state.audit.record.bind(f.state.audit);
    vi.spyOn(f.state.audit, "record").mockImplementation(async event => {
      await record(event);
      if (["ALLOWED", "VALIDATED", "AUTHORISED"].includes(event.metadata?.reasonCode ?? "")) {
        const { data } = await f.state.toolPolicies.save(owner, workspace, input, current, { id: rule.id, expectedRevision: revision });
        revision = data.revision;
      }
    });
    await f.process();
    expect(await outcome(f)).toMatchObject({ status: "succeeded" });
    expect(f.adapter.dispatchCount).toBe(1);
    const [row] = await ledger(f);
    const audit = (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action.startsWith("tool:"));
    const boundaries = [
      ["ALLOWED", "preparation", 1], ["ISSUED", "issue", 2], ["VALIDATED", "publication", 2],
      ["PUBLISHED", "publication", 3], ["AUTHORISED", "consumption", 3], ["CONSUMED", "consumption", 4]
    ] as const;
    for (const [reasonCode, policyStage, version] of boundaries) {
      const matches = audit.filter(event => event.metadata.reasonCode === reasonCode);
      expect(matches).toHaveLength(1);
      expect(matches[0]).toMatchObject({ organisationId: owner.organisationId, workspaceId: workspace, actorId: f.actor.principalId,
        requestId: f.record.correlationId, resourceId: metrics.tool.id, timestamp: f.record.createdAt, outcome: "success" });
      expect(matches[0]!.metadata).toEqual({ correlationId: f.record.id, invocationId: row!.invocationId,
        attemptId: row!.attempts[0]!.attemptId, toolVersion: 1, reasonCode, policyStage,
        policyId: rule.id, policyRevision: version, policyEpoch: version, policyEffect: "allow",
        policyReason: "POLICY_ALLOWED", policyEvaluatedAt: Date.parse(f.record.createdAt) });
    }
  });

  it.each([false, true])("records a no-match allow without a fabricated policy, other policy present=%s", async other => {
    const f = await fixture({ first: "single-tool" });
    if (other) await save(f, { subject: { kind: "user", userId: "user-alex" }, effect: "deny" });
    await f.process();
    expect(f.adapter.dispatchCount).toBe(1);
    const audit = (await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action.startsWith("tool:"));
    expect(audit.map(e => e.metadata.reasonCode)).toEqual(expect.arrayContaining(["ALLOWED", "ISSUED", "PUBLISHED", "CONSUMED"]));
    for (const { metadata } of audit) {
      expect(metadata).toMatchObject({ policyEffect: "allow", policyReason: "NO_MATCH", policyEpoch: Number(other) });
      expect(metadata).not.toHaveProperty("policyId");
      expect(metadata).not.toHaveProperty("policyRevision");
    }
  });

  it.each(["deny", "approval-required"] as const)("records the governing %s across multiple matching policies", async effect => {
    const f = await fixture({ first: "single-tool" });
    const { data } = await save(f, { effect });
    if (effect === "deny") await save(f, { effect: "approval-required" });
    await save(f, { subject: { kind: "user", userId: owner.principalId } });
    await f.process();
    expect(f.adapter.dispatchCount).toBe(0);
    const audit = await f.state.identity.audit.listByOrganisation(owner.organisationId);
    expect(audit).toContainEqual(expect.objectContaining({ action: "tool:dispatch", outcome: "denied",
      metadata: expect.objectContaining({ policyId: data.id, policyRevision: 1, policyEpoch: effect === "deny" ? 3 : 2,
        policyStage: "preparation", policyEffect: effect, policyReason: effect === "deny" ? "TOOL_POLICY_DENIED" : "TOOL_APPROVAL_REQUIRED" }) }));
    expect(audit.filter(e => e.action === "tool:issue")).toEqual([]);
  });
});

describe("current policy at the protected gateway", () => {
  it.each([["allow", 1, undefined], ["deny", 0, "TOOL_POLICY_DENIED"], ["approval-required", 0, "TOOL_APPROVAL_REQUIRED"]] as const)(
    "%s preserves exact issue count and admitted accounting", async (effect, count, code) => {
      const f = await fixture({ first: "single-tool" });
      const { data } = await save(f, { effect });
      await f.process();
      expect(f.adapter.dispatchCount).toBe(count);
      expect(await outcome(f)).toMatchObject(code ? { status: "failed", code } : { status: "succeeded" });
      const entries = await ledger(f);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.attempts[0]?.evidence?.effect).toBe(count ? "completed" : "not-executed");
      if (code) {
        const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
        expect(events).toContainEqual(expect.objectContaining({ action: "tool:dispatch", outcome: "denied",
          metadata: expect.objectContaining({ policyId: data.id, policyRevision: 1, policyEpoch: 1, reasonCode: code,
            invocationId: entries[0]!.invocationId, attemptId: entries[0]!.attempts[0]!.attemptId }) }));
      }
    });

  it.each(["after-admission", "prepare", "after-dispatch-audit", "after-issue"] as const)("enforces a restriction added %s", async point => {
    const restrict = () => save(f, { effect: "deny", subject: { kind: "role", role: "owner" } });
    const f: Env = await fixture({ first: "single-tool", barrier: async stage => { if (point === stage) await restrict(); } });
    const prepare = f.adapter.prepare.bind(f.adapter);
    vi.spyOn(f.adapter, "prepare").mockImplementationOnce(async request => {
      if (point === "prepare") await restrict();
      const issue = await prepare(request);
      return async (ms, signal) => {
        const result = await issue(ms, signal);
        if (point === "after-issue") await restrict();
        return result;
      };
    });
    const record = f.state.audit.record.bind(f.state.audit);
    vi.spyOn(f.state.audit, "record").mockImplementation(async event => {
      await record(event);
      if (event.action === "tool:dispatch" && event.outcome === "success" && point === "after-dispatch-audit") await restrict();
    });
    await f.process();
    expect(f.adapter.dispatchCount).toBe(point === "after-issue" ? 1 : 0);
    expect(await outcome(f)).toMatchObject({ code: "TOOL_POLICY_DENIED" });
    expect((await ledger(f))[0]?.attempts[0]?.evidence).toMatchObject({
      effect: point === "after-issue" ? "completed-failure" : "not-executed", code: "rejected"
    });
    const audit = await f.state.identity.audit.listByOrganisation(owner.organisationId);
    const issued = audit.filter(event => event.action === "tool:issue");
    expect(issued).toHaveLength(point === "after-issue" ? 1 : 0);
    if (point === "after-issue") expect(issued[0]?.metadata).toMatchObject({ policyEpoch: 0, policyReason: "NO_MATCH" });
    expect(audit).toContainEqual(expect.objectContaining({ metadata: expect.objectContaining({
      policyReason: "TOOL_POLICY_DENIED", policyEpoch: 1, policyStage: point === "after-issue" ? "publication" : point === "after-admission" ? "preparation" : "issue"
    }) }));
    expect(audit.some(event => event.metadata.reasonCode === "PUBLISHED")).toBe(false);
    expect(f.requests).toHaveLength(1);
  });

  it.each(["actor", "connector", "region", "resource", "receipt", "write", "unregistered"] as const)(
    "an explicit allow cannot authorise tampered %s", async fault => {
      const f = await fixture({ first: "single-tool" });
      await save(f, {});
      const dispatch = f.tools.dispatch.bind(f.tools);
      vi.spyOn(f.tools, "dispatch").mockImplementationOnce((ctx, request) => {
        if (fault === "write") {
          const catalog = f.state.compositionRepository, read = catalog.readTool.bind(catalog);
          vi.spyOn(catalog, "readTool").mockImplementation(ref => {
            const def = read(ref);
            return def ? { ...def, sideEffect: "non-idempotent", capabilities: ["external-write"] } : null;
          });
        }
        return dispatch(ctx, { ...request,
          ...(fault === "region" && { resource: { ...request.resource!, region: "us-west-2" } }),
          ...(fault === "resource" && { resource: { ...request.resource!, id: "other" } }),
          ...(fault === "actor" && { arguments: { ...request.arguments, principalId: "another" } }),
          ...(fault === "connector" && { arguments: { ...request.arguments, connectorId: "another" } }),
          ...(fault === "receipt" && { receipt: { ...request.receipt, ordinal: 42 } }),
          ...(fault === "unregistered" && { tool: { id: "unknown", version: 1 } }) });
      });
      await f.process();
      expect(f.adapter.dispatchCount).toBe(0);
      expect((await ledger(f))[0]?.attempts[0]?.evidence).toEqual({ effect: "not-executed", code: "rejected" });
    });

  it.each(["membership", "agent", "skill", "Independent"] as const)("preserves current %s prerequisites under allow", async fault => {
    const f = await fixture({ first: "single-tool", principal: "user-alex", independent: fault === "Independent" });
    await save(f, {});
    if (fault === "membership") await f.state.workspaces.removeMember(owner, workspace, "membership-workspace-platform-alex");
    else if (fault === "Independent") await f.state.governance.updateConnectorPolicy({ ...owner, principalId: "user-olivia" },
      { allowIndependentConnectors: false, expectedAllowIndependentConnectors: true });
    else await f.state.resourceGrants.add(owner, workspace, { subjectType: "user", subjectId: f.actor.principalId,
      resourceType: fault, resourceId: fault === "skill" ? f.record.compositionSnapshot.skills[0]!.id : investigator,
      effect: "deny", actions: [fault === "skill" ? "skill:read" : "agent:execute"], expiresAt: null });
    await f.process();
    expect(f.adapter.dispatchCount).toBe(0);
    expect(await outcome(f)).toMatchObject({ status: "failed" });
  });

  it("uses the principal's current workspace role", async () => {
    const f = await fixture({ first: "single-tool", principal: "user-alex" });
    await save(f, { subject: { kind: "role", role: "owner" }, effect: "deny" });
    await f.state.workspaces.changeMemberRole(owner, workspace, "membership-workspace-platform-alex", "owner");
    await f.process();
    expect(f.adapter.dispatchCount).toBe(0);
    expect(await outcome(f)).toMatchObject({ code: "TOOL_POLICY_DENIED" });
  });

  it("refreshes an exclusive allow expiry before issue and retains the underlying eligible outcome", async () => {
    const f = await fixture({ first: "single-tool" });
    await save(f, { expiresAt: new Date(Date.parse(f.record.createdAt) + 5).toISOString() });
    const prepare = f.adapter.prepare.bind(f.adapter);
    vi.spyOn(f.adapter, "prepare").mockImplementationOnce(request => { f.advance(5); return prepare(request); });
    await f.process();
    expect(f.adapter.dispatchCount).toBe(1);
    expect(await outcome(f)).toMatchObject({ status: "succeeded" });
  });

  it("rejects corrupt repository data before preparing an adapter", async () => {
    const f = await fixture({ first: "single-tool" });
    const { data } = await save(f, {});
    const rows = vi.spyOn(InMemoryToolPolicies.prototype, "policies").mockReturnValue([{ ...data, expiresAt: "invalid" }]);
    try {
      await f.process();
      expect(f.adapter.dispatchCount).toBe(0);
      expect(await outcome(f)).toMatchObject({ code: "TOOL_POLICY_UNAVAILABLE" });
    } finally { rows.mockRestore(); }
  });

  it.each(["tool", "connector"] as const)("cannot override an existing %s permission denial", async type => {
    const f = await fixture({ first: "single-tool" });
    await save(f, {});
    await f.state.resourceGrants.add(owner, workspace, { subjectType: "user", subjectId: f.actor.principalId,
      actions: [type === "tool" ? "tool:execute" : "connector:read"], effect: "deny", expiresAt: null,
      resourceType: type, resourceId: type === "tool" ? metrics.tool.id : f.record.compositionSnapshot.connectorBindings[0]!.connectorId });
    await f.process();
    expect(f.adapter.dispatchCount).toBe(0);
    expect(await outcome(f)).toMatchObject({ status: "failed" });
    expect(await ledger(f)).toHaveLength(0);
  });

  it.each([0, 1])("blocks an inventory when its exact resolved member %i is denied", async index => {
    const f = await fixture({ investigation, normalEntry: true });
    const [connector] = await f.state.awsConnectors.discover(owner, workspace);
    const rows = connector!.resources.slice().sort((a,b) => a.providerResourceId.localeCompare(b.providerResourceId));
    const row = rows[index]!;
    await save(f, { effect: "deny", tool: { kind: "exact", id: "lambda-list", version: 2 }, scope: { kind: "resource",
      connectorId: connector!.id, resourceId: row.providerResourceId, region: row.region, capability: "lambda:inventory" } });
    await f.process();
    expect(await outcome(f)).toMatchObject({ code: "TOOL_POLICY_DENIED" });
    expect((await ledger(f))[0]).toMatchObject({ resource: { members: expect.arrayContaining([{ id: row.providerResourceId, region: row.region }]) },
      attempts: [expect.objectContaining({ evidence: { effect: "not-executed", code: "rejected" } })] });
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "tool:issue")).toHaveLength(0);
  });

  it("requires approval before reading Lambda configuration", async () => {
    const provider = new SyntheticLambdaData(), issued = vi.spyOn(provider, "configuration");
    const f = await fixture({ investigation, normalEntry: true, lambdaData: provider });
    await save(f, demoToolPolicies.reviewConfiguration);
    await f.process();
    expect(issued).not.toHaveBeenCalled();
    expect(await outcome(f)).toMatchObject({ code: "TOOL_APPROVAL_REQUIRED" });
  });

  it.each([["lambda-logs", 1], ["search-published", 2]] as const)("blocks user-specific %s in the Lambda Insights graph", async (id, version) => {
    const provider = new SyntheticLambdaData(), logs = vi.spyOn(provider, "logs");
    const f = await fixture({ investigation: { question: id === "lambda-logs" ? "Review the telemetry for checkout." : "Why has checkout duration increased?" }, normalEntry: true, lambdaData: provider });
    await save(f, id === "lambda-logs" ? demoToolPolicies.denyLogs : { tool: { kind: "exact", id, version }, effect: "deny", subject: { kind: "user", userId: f.actor.principalId } });
    const search = vi.spyOn(f.state.retrieval, "search");
    await f.process();
    expect(await outcome(f)).toMatchObject({ code: "TOOL_POLICY_DENIED" });
    if (id === "lambda-logs") expect(logs).not.toHaveBeenCalled();
    else expect(search).not.toHaveBeenCalled();
  });

  it.each([["search-published", 3, "deny"], ["exact-citation", 2, "approval-required"]] as const)(
    "governs internal %s before issue", async (id, version, effect) => {
      const f = await fixture({ question, script: knowledgeDecision });
      await save(f, demoToolPolicies.allowSearch);
      await save(f, id === "exact-citation" ? demoToolPolicies.reviewCitation : demoToolPolicies.denySearch);
      const search = vi.spyOn(f.state.retrieval, "search");
      await f.process();
      expect(search.mock.calls.length > 0).toBe(id === "exact-citation");
      expect(await outcome(f)).toMatchObject({ code: effect === "deny" ? "TOOL_POLICY_DENIED" : "TOOL_APPROVAL_REQUIRED" });
      const rows = await ledger(f);
      expect(rows.at(-1)).toMatchObject({ tool: { id, version }, attempts: [expect.objectContaining({ evidence: { effect: "not-executed", code: "rejected" } })] });
      expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).some(e => e.action === "tool:issue" && e.resourceId === id)).toBe(false);
    });

  it("an explicit search allow cannot disclose a document whose read permission was revoked", async () => {
    const f = await fixture({ question, normalEntry: true });
    await save(f, demoToolPolicies.allowSearch);
    await f.process();
    const result = () => f.state.executionService.getResult(f.actor, workspace, f.record.id);
    const answer = KnowledgeAnswerDto.parse(await result());
    const citation = answer.evidence.find(e => e.citation.workspaceId === "workspace-engineering")!.citation;
    await f.state.resourceGrants.add({ ...owner, principalId: "user-maya" }, citation.workspaceId, {
      resourceId: citation.documentId, resourceType: "knowledge-document", subjectType: "user", subjectId: owner.principalId,
      effect: "deny", actions: ["knowledge:read"], expiresAt: null
    });
    await expect(result()).rejects.toThrow();
    expect(await outcome(f)).toMatchObject({ status: "succeeded" });
  });

  it("tool policy cannot grant another principal's private skill selection", async () => {
    const f = await fixture({ investigation });
    const m = f.state.management;
    const profile = await m.publish(owner, workspace, await proposal(f, "investigator"));
    const skill = await m.saveSkill(owner, workspace, privateDraft);
    await save(f, { ...demoToolPolicies.allowMetrics, agentProfileId: profile.id });
    await expect(m.select(alex, workspace, profile.id, { expectedVersionId: profile.currentVersionId!, expectedRevision: 0,
      skill: { id: skill.id, version: 1 } })).rejects.toThrow();
    expect((await m.detail(alex, workspace, profile.id)).privateSelection).toBeNull();
  });

  it.each(["hash", "version", "resource", "connector"] as const)("verifies the stored %s against the successful ledger entry on retrieval", async fault => {
    const f = await fixture({ first: "single-tool" });
    const get = InMemoryToolResults.prototype.get;
    const spy = vi.spyOn(InMemoryToolResults.prototype, "get").mockImplementation(function (this: InMemoryToolResults, ...args) {
      const result = get.call(this, ...args);
      if (!result) return null;
      return { ...result, ...(fault === "hash" && { argumentHash: "0".repeat(64) }),
        ...(fault === "version" && { tool: { ...result.tool, version: 99 } }),
        ...(fault === "resource" && { resource: { ...result.resource!, region: "us-east-1" } }),
        ...(fault === "connector" && { connectorId: "another" }) };
    });
    try {
      await f.process();
      expect(f.adapter.dispatchCount).toBe(1);
      expect(await outcome(f)).toMatchObject({ status: "failed" });
      expect((await ledger(f))[0]).toMatchObject({ status: "succeeded" });
    } finally { spy.mockRestore(); }
  });

  it("replacement rechecks a completed receipt without reissuing the provider call", async () => {
    const entered = latch(), resume = latch();
    let first = true;
    const f = await fixture({ first: "single-tool", barrier: async stage => {
      if (stage === "after-tool-outcome" && first) { first = false; entered.open(); await resume.wait; }
    } });
    const work = f.process();
    try {
      await entered.wait;
      await save(f, { effect: "approval-required" });
      f.expire(); await f.replace();
      expect(await outcome(f)).toMatchObject({ code: "TOOL_APPROVAL_REQUIRED" });
      expect((await ledger(f))[0]?.attempts).toHaveLength(1);
      expect(f.adapter.dispatchCount).toBe(1);
    } finally { resume.open(); await work; }
  });

  it.each(["knowledge", "lambda"] as const)("withholds and restores all historical %s disclosures", async kind => {
    const f = await fixture(kind === "knowledge" ? { question, script: knowledgeDecision } : { investigation, normalEntry: true });
    await f.process();
    const terminal = await f.inspect(), attempts = await ledger(f), svc = f.state.executionService;
    expect(terminal?.status).toBe("succeeded");
    const result = () => svc.getResult(f.actor, workspace, f.record.id);
    const content = await result();
    const page = await svc.observation(f.actor, workspace, f.record.id, undefined, current);
    const input: ToolPolicyInput = { ...metrics, agentProfileId: f.record.agentProfileId, effect: "approval-required",
      tool: { kind: "family", id: kind === "knowledge" ? "search-published" : "lambda-list" } };
    const { data } = await save(f, input);
    expect(() => page()).toThrow();
    for (const read of [result, () => svc.question(f.actor, workspace, f.record.id, current),
      () => svc.listCheckpoints(f.actor, workspace, f.record.id)]) await expect(read()).rejects.toThrow();
    expect(await f.inspect()).toEqual(terminal);
    expect(await ledger(f)).toEqual(attempts);
    await f.state.toolPolicies.save(owner, workspace, { ...input, status: "disabled" }, current, { id: data.id, expectedRevision: data.revision });
    expect(await result()).toEqual(content);
    expect(await svc.listCheckpoints(f.actor, workspace, f.record.id)).not.toHaveLength(0);
    expect(await ledger(f)).toEqual(attempts);
  });
});
