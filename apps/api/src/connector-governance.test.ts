import { traceLimits } from "@agentcontext/domain/execution";
import { trajectory } from "./trace-test-fixture";
import { describe, expect, it, vi } from "vitest";
import { awsLambdaId, defaultConnectorRestrictions } from "@agentcontext/domain";
import { fixture, latch, owner, workspace } from "./graph-test-fixture";

const delegate = { ...owner, principalId: "user-alex" };
const admin = { ...owner, principalId: "user-olivia" };
const start = Date.UTC(2026, 0, 1);
const profile = "agent-lambda-investigator";
const target = { providerResourceId: awsLambdaId("000000000000", "eu-west-1", "checkout"), region: "eu-west-1", capability: "cloudwatch:metrics" };
const setup = (grant: boolean, principal = delegate.principalId) => fixture({
  profile, first: "single-tool", independent: true, sessionRemainingMs: 3600000, principal,
  configure: async state => {
    const prior = (await state.compositionRepository.findProfileVersion(profile, profile + "-v2"))!;
    await state.compositionRepository.appendVersion({ ...prior, id: profile + "-metrics", version: 3, skills: [],
      tools: prior.tools.filter(t => t.tool.id === "lambda-metrics"),
      connectorBindings: prior.connectorBindings.map(b => ({ ...b, requiredCapabilities: [target.capability] })) }, prior.id);
    if (!grant) return;
    const [c] = await state.awsConnectors.discover(owner, workspace);
    await state.connectorGovernance.create(owner, workspace, c!.id, { expectedRevision: 0, principalId: delegate.principalId,
      authorisation: { kind: "delegation", purposes: ["interactive", "background"] }, target, expiresAt: start + 75 }, () => true);
  }
});

type Harness = Awaited<ReturnType<typeof setup>>;
const connectorId = (f: Harness) => f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
const delegation = (expectedRevision: number, expiresAt = start + 75) => ({
  expectedRevision, expiresAt, principalId: delegate.principalId, target,
  authorisation: { kind: "delegation" as const, purposes: ["interactive", "background"] as ("interactive" | "background")[] }
});
const consentFor = (delegationId: string, expectedRevision = 1) => ({
  expectedRevision, expiresAt: start + 50, principalId: delegate.principalId, target,
  authorisation: { kind: "background-consent" as const, agentProfileId: profile, agentProfileVersionId: profile + "-metrics", selectionRevision: 0, delegationId }
});
function holdNextCommit(f: Harness) {
  const entered = latch(), release = latch();
  const write = f.state.identity.commitConnectorGovernance.bind(f.state.identity);
  vi.spyOn(f.state.identity, "commitConnectorGovernance").mockImplementationOnce(async (...args) => {
    entered.open(); await release.wait; return write(...args);
  });
  return { entered: entered.wait, release: release.open };
}

describe("authoritative governance lifecycle", () => {
  it("stamps each grant creation, revocation and credential retirement with its successful audit instant", async () => {
    const f = await setup(false, owner.principalId), g = f.state.connectorGovernance, id = connectorId(f);
    async function delayed<T>(action: () => Promise<T>, auditAction: string, at: number) {
      const barrier = holdNextCommit(f);
      const save = action();
      await barrier.entered;
      f.advance(5);
      barrier.release();
      const result = await save;
      const events = await f.state.identity.audit.listByOrganisation(owner.organisationId);
      expect(events.filter(e => e.action === auditAction)).toEqual([expect.objectContaining({ timestamp: new Date(start + at).toISOString() })]);
      return result;
    }
    const grant = (await delayed(() => g.create(owner, workspace, id, delegation(0), () => true),
      "connector:delegation:create", 5)).data.grants[0]!;
    expect(grant).toMatchObject({ createdAt: start + 5, expiresAt: start + 75, revokedAt: null, effectiveStatus: "active" });
    const consent = (await delayed(() => g.create(owner, workspace, id, consentFor(grant.id), () => true),
      "connector:consent:create", 10)).data.grants[1]!;
    expect(consent).toMatchObject({ createdAt: start + 10, expiresAt: start + 50, revokedAt: null, effectiveStatus: "active" });
    for (const [row, revision, action, at] of [[consent, 2, "connector:consent:revoke", 15], [grant, 3, "connector:delegation:revoke", 20]] as const) {
      const result = await delayed(() => g.revoke(owner, workspace, id, row.id, revision, () => true), action, at);
      expect(result.data.grants.find(r => r.id === row.id)).toEqual({ ...row, revision: 2, revokedAt: start + at,
        effectiveStatus: "revoked", effectivePurposes: [] });
    }
    const retired = await delayed(() => g.revoke(owner, workspace, id, null, 4, () => true), "connector:credential:revoke", 25);
    expect(retired.data).toMatchObject({ active: false, credentialStatus: "retired", revision: 5, grants: [], targets: [] });
  });
  it.each([75, 3600000])("rejects a delayed activation at the exact requested or credential expiry %i", async limit => {
    const f = await setup(false, owner.principalId), g = f.state.connectorGovernance, id = connectorId(f);
    await expect(g.create(owner, workspace, id, delegation(0, start + 3600001), () => true)).rejects.toThrow();
    const barrier = holdNextCommit(f);
    const denied = expect(g.create(owner, workspace, id, delegation(0, start + limit), () => true)).rejects.toThrow();
    await barrier.entered;
    f.advance(limit); barrier.release(); await denied;
    f.advance(-limit);
    const state = await g.inspect(owner, workspace, id, () => true);
    expect(state.data).toMatchObject({ revision: 0, grants: [], credentialStatus: limit === 75 ? "active" : "expired" });
    await expect(g.create(owner, workspace, id, delegation(0, start + limit), () => true)).rejects.toThrow();
  });
  it("keeps the winning revision and timestamp and rejects the late writer", async () => {
    const f = await setup(false, owner.principalId), id = connectorId(f), g = f.state.connectorGovernance;
    const barrier = holdNextCommit(f);
    const denied = expect(g.create(owner, workspace, id, delegation(0), () => true)).rejects.toThrow();
    await barrier.entered;
    f.advance(12);
    const winner = await g.create(owner, workspace, id, delegation(0, start + 65), () => true);
    f.advance(20); barrier.release(); await denied;
    expect((await g.inspect(owner, workspace, id, () => true)).data.grants).toEqual(winner.data.grants);
    expect(winner.data).toMatchObject({ revision: 1, grants: [{ createdAt: start + 12, expiresAt: start + 65 }] });
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "connector:delegation:create"))
      .toEqual([expect.objectContaining({ timestamp: new Date(start + 12).toISOString() })]);
  });
  it("preserves the previous access state when the audit cannot be inserted", async () => {
    const f = await setup(false, owner.principalId), id = connectorId(f);
    const duplicate = (await f.state.identity.audit.listByOrganisation(owner.organisationId))[0]!;
    const write = f.state.identity.commitConnectorGovernance.bind(f.state.identity);
    vi.spyOn(f.state.identity, "commitConnectorGovernance").mockImplementationOnce((event, clock, apply) => write({ ...event, id: duplicate.id }, clock, apply));
    await expect(f.state.connectorGovernance.create(owner, workspace, id, delegation(0), () => true)).rejects.toThrow(/audit/i);
    expect((await f.state.connectorGovernance.inspect(owner, workspace, id, () => true)).data).toMatchObject({ revision: 0, grants: [] });
    expect(await f.state.awsConnectors.discover(delegate, workspace)).toEqual([]);
  });
  it("rejects a revocation delayed to equality and preserves authoritative creation history", async () => {
    const f = await setup(true), id = connectorId(f), g = f.state.connectorGovernance;
    const grant = (await g.inspect(owner, workspace, id, () => true)).data.grants[0]!;
    const barrier = holdNextCommit(f);
    const denied = expect(g.revoke(owner, workspace, id, grant.id, 1, () => true)).rejects.toThrow();
    await barrier.entered;
    f.advance(75); barrier.release(); await denied;
    expect((await g.inspect(owner, workspace, id, () => true)).data).toMatchObject({ revision: 1,
      grants: [{ id: grant.id, createdAt: grant.createdAt, expiresAt: grant.expiresAt, revokedAt: null, effectiveStatus: "expired" }] });
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).some(e => e.action === "connector:delegation:revoke")).toBe(false);
  });
  it("rejects prepared consent after its immutable profile is superseded", async () => {
    const f = await setup(true), id = connectorId(f), g = f.state.connectorGovernance;
    const grant = (await g.inspect(owner, workspace, id, () => true)).data.grants[0]!;
    const barrier = holdNextCommit(f);
    const denied = expect(g.create(owner, workspace, id, consentFor(grant.id), () => true)).rejects.toThrow();
    await barrier.entered;
    const repo = f.state.compositionRepository, version = (await repo.findProfileVersion(profile, profile + "-metrics"))!;
    try { expect(await repo.appendVersion({ ...version, version: 4, id: profile + "-replacement" }, version.id)).toBe("updated"); }
    finally { barrier.release(); }
    await denied;
    expect((await g.inspect(owner, workspace, id, () => true)).data).toMatchObject({ revision: 1, grants: [grant] });
  });
});

describe("personal connector governance through native execution", () => {
  it("requires creator or exact delegation for admission, discovery and provider issue", async () => {
    await expect(setup(false)).rejects.toThrow();
    const creator = await setup(false, owner.principalId);
    await creator.process();
    expect(creator.adapter.dispatchCount).toBe(1);
    expect(await creator.state.awsConnectors.discover(delegate, workspace)).toEqual([]);
    const f = await setup(true);
    const visible = await f.state.awsConnectors.discover(delegate, workspace);
    expect(visible[0]?.resources).toEqual([{ providerResourceId: target.providerResourceId, region: target.region, capabilities: [target.capability] }]);
    await expect(f.state.connectorGovernance.inspect(delegate, workspace, visible[0]!.id, () => true)).rejects.toThrow();
    await f.process();
    expect(f.adapter.dispatchCount).toBe(1);
  });
  it("keeps personal use creator-only for a second workspace owner and organisation administrator", async () => {
    const f = await setup(false, owner.principalId), id = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
    const member = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, delegate.principalId))!;
    await f.state.workspaces.changeMemberRole(owner, workspace, member.id, "owner");
    for (const actor of [delegate, admin]) {
      expect(await f.state.awsConnectors.discover(actor, workspace).catch(() => [])).toEqual([]);
      const ctx = await f.state.connectorGovernance.prepare(actor, workspace, id);
      expect(ctx?.validity({ ...target, purpose: "interactive" }) ?? null).toBeNull();
      await expect(f.state.connectorGovernance.create(actor, workspace, id, { expectedRevision: 0,
        principalId: "user-jordan", authorisation: { kind: "delegation", purposes: ["interactive"] },
        target, expiresAt: start + 25 }, () => true)).rejects.toThrow();
    }
    expect(f.adapter.dispatchCount).toBe(0);
  });

  it.each(["session", "policy", "generation"] as const)("fences delegated authority at commit after %s loss", async fault => {
    const f = await setup(false, owner.principalId), id = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
    const entered = latch(), release = latch();
    const commit = f.state.identity.commitConnectorGovernance.bind(f.state.identity);
    vi.spyOn(f.state.identity, "commitConnectorGovernance").mockImplementationOnce(async (...args) => {
      entered.open(); await release.wait; return commit(...args);
    });
    let session = true;
    const save = f.state.connectorGovernance.create(owner, workspace, id, { expectedRevision: 0,
      principalId: delegate.principalId, authorisation: { kind: "delegation", purposes: ["interactive"] },
      target, expiresAt: start + 50 }, () => session);
    const denied = expect(save).rejects.toThrow();
    await entered.wait;
    try {
      if (fault === "session") session = false;
      if (fault === "policy") await f.state.governance.updateConnectorPolicy(admin, { allowIndependentConnectors: true,
        expectedAllowIndependentConnectors: true, expectedRevision: 0, restrictions: { ...defaultConnectorRestrictions, allowedProviders: [] } });
      if (fault === "generation") await f.runtime.load("new-organisation");
    } finally { release.open(); }
    await denied;
    expect((await f.state.identity.audit.listByOrganisation(owner.organisationId)).filter(e => e.action === "connector:delegation:create")).toHaveLength(0);
  });

  it("withholds historical observations after the original delegation is replaced", async () => {
    const f = await setup(true), g = f.state.connectorGovernance, id = connectorId(f);
    await f.process();
    const [row] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
    const history = f.state.traces.page(f.record, 0)!.authorities.filter(a => a.invocationId === row!.invocationId);
    const proof = () => f.state.toolGateway.traceAuthority(f.record, row!, history);
    const original = await proof();
    expect(history.length).toBeGreaterThan(0);
    expect(original(start)).toBe(true);
    for (let i = 0; i < traceLimits.events; i++) f.state.traces.record(f.record, "diagnostic",
      { kind: "delivery", deliveryId: "duplicate", workerId: "w", attempt: i + 1 });
    const { data } = await g.inspect(owner, workspace, id, () => true);
    const retired = await g.revoke(owner, workspace, id, data.grants[0]!.id, data.revision, () => true);
    expect(trajectory(f.state, f.record).map(event => event.detail)).toContainEqual(expect.objectContaining({
      kind: "connector-mutation", grantId: data.grants[0]!.id, revision: retired.data.revision }));
    await g.create(owner, workspace, id, delegation(retired.data.revision), () => true);
    expect(original(start)).toBe(false);
    expect((await proof())(start)).toBe(false);
    expect((await f.state.toolGateway.traceAuthority(f.record, row!, []))(start)).toBe(true);
  });

  it.each(["expiry", "credential replacement"])("rejects original historical resource proof at final disclosure after %s", async fault => {
    const f = fault === "expiry" ? await setup(true) : await setup(false, owner.principalId);
    await f.process();
    const [row] = await f.state.executionRepository.toolInvocations.listInvocations(f.scope);
    const historical = f.state.traces.page(f.record, 0)!.authorities, id = connectorId(f);
    const prepared = await f.tools.traceAuthority(f.record, row!, historical);
    expect(prepared(start)).toBe(true);
    if (fault === "expiry") f.advance(75);
    else {
      const revision = () => f.state.awsRepository.get(id)!.accessRevision;
      await f.state.awsConnectors.operate(owner, workspace, id, { operation: "configure", expectedRevision: revision(),
        settings: { name: "Replacement session", enabledRegions: ["eu-west-1"] } });
      await f.state.awsConnectors.operate(owner, workspace, id, { operation: "verify", expectedRevision: revision() });
      expect((await f.tools.traceAuthority(f.record, row!, []))(start)).toBe(true);
      expect((await f.tools.traceAuthority(f.record, row!, historical))(start)).toBe(false);
    }
    expect(prepared(start + 75)).toBe(false);
    expect(f.adapter.dispatchCount).toBe(1);
  });

  it.each(["revoke", "expiry", "provider", "policy", "replacement", "owner removed", "owner disabled", "credential revoked"] as const)(
    "fences the prepared adapter when %s wins", async fault => {
      const f = await setup(true), id = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
      const g = f.state.connectorGovernance;
      const entered = latch(), release = latch(), prepare = f.adapter.prepare.bind(f.adapter);
      vi.spyOn(f.adapter, "prepare").mockImplementationOnce(async request => {
        const issue = await prepare(request);
        entered.open(); await release.wait; return issue;
      });
      const worker = f.process();
      await entered.wait;
      try {
        if (fault === "revoke" || fault === "credential revoked") {
          const { data } = await g.inspect(owner, workspace, id, () => true);
          await g.revoke(owner, workspace, id, fault === "revoke" ? data.grants[0]!.id : null, data.revision, () => true);
        } else if (fault === "expiry") {
          f.advance(75);
          expect(await f.state.awsConnectors.discover(delegate, workspace)).toEqual([]);
          f.advance(-75);
        } else if (fault === "provider" || fault === "replacement") {
          if (fault === "provider") f.state.awsProvider.script(id, [{ stage: "region", region: "eu-west-1", kind: "remove-capability", name: "checkout", capability: "cloudwatch:metrics" }]);
          const rev = f.state.awsRepository.get(id)!.accessRevision;
          if (fault === "replacement") await f.state.awsConnectors.operate(owner, workspace, id, { operation: "configure", expectedRevision: rev, settings: { name: "Replacement session", enabledRegions: ["eu-west-1"] } });
          await f.state.awsConnectors.operate(owner, workspace, id, { operation: "verify", expectedRevision: f.state.awsRepository.get(id)!.accessRevision });
        } else if (fault === "policy") {
          await f.state.governance.updateConnectorPolicy(admin, { allowIndependentConnectors: true, expectedAllowIndependentConnectors: true, expectedRevision: 0,
            restrictions: { ...defaultConnectorRestrictions, allowedProviders: ["github"] } });
        } else if (fault === "owner disabled") {
          for (const w of await f.state.identity.workspaces.listByOrganisation(owner.organisationId)) {
            if (w.createdBy === owner.principalId) await f.state.workspaces.addMember(admin, w.id, "olivia@example.test", "owner");
          }
          await f.state.users.update(admin, owner.principalId, { status: "disabled" });
        } else {
          const editor = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, delegate.principalId))!;
          await f.state.workspaces.changeMemberRole(owner, workspace, editor.id, "owner");
          const member = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, owner.principalId))!;
          await f.state.workspaces.removeMember(delegate, workspace, member.id);
        }
      } finally { release.open(); await worker; }
      expect(f.adapter.dispatchCount).toBe(0);
      const observed = trajectory(f.state, f.record).map(e => e.detail);
      expect(observed).toContainEqual(expect.objectContaining({ kind: "connector", connectorId: id, decision: "allowed", delegationIds: [expect.any(String)] }));
      if (fault === "revoke") expect(observed).toContainEqual(expect.objectContaining({ kind: "connector-mutation", action: "connector:delegation:revoke" }));
      expect(observed.filter(d => d.kind === "gateway" && d.stage === "adapter-entered")).toEqual([]);
      expect((await f.inspect())?.status).toBe("failed");
      expect(await f.state.awsConnectors.discover(delegate, workspace)).toEqual([]);
    });
  it.each(["disable", "new version", "private selection", "owner departure", "recipient departure", "replacement", "credential retired", "background policy", "delegation revoked", "consent expiry", "delegation expiry"] as const)(
    "revalidates pinned background authority at issue after %s", async fault => {
      const f = await setup(true), g = f.state.connectorGovernance, id = connectorId(f);
      const initial = (await g.inspect(owner, workspace, id, () => true)).data;
      const grant = initial.grants[0]!;
      const consent = await g.create(owner, workspace, id, { ...consentFor(grant.id), expiresAt: fault === "delegation expiry" ? grant.expiresAt : start + 50 }, () => true);
      const pin = { agentProfileId: profile, agentProfileVersionId: profile + "-metrics", selectionRevision: 0, credentialVersion: initial.credentialVersion, consentId: consent.data.grants[1]!.id };
      const held = await g.background(delegate, workspace, id, pin, target, () => true);
      expect(held()).toBe(true);
      const repo = f.state.compositionRepository;
      if (fault === "private selection") await f.state.management.select(delegate, workspace, profile, {
        expectedVersionId: pin.agentProfileVersionId, expectedRevision: pin.selectionRevision, skill: null
      });
      if (fault === "disable") await f.state.management.lifecycle(owner, workspace, profile, {
        status: "disabled", expectedRevision: repo.profileRevision(profile), expectedVersionId: pin.agentProfileVersionId
      });
      if (fault === "new version") {
        const prior = (await repo.findProfileVersion(profile, pin.agentProfileVersionId))!;
        const expanded = (await repo.findProfileVersion(profile, profile + "-v2"))!;
        expect(await repo.appendVersion({ ...expanded, version: prior.version + 1, id: profile + "-expanded" }, prior.id)).toBe("updated");
        for (const expandedTarget of [{ ...target, capability: "lambda:configuration" }, { ...target, providerResourceId: "other" }, target]) {
          expect((await g.background(delegate, workspace, id, { ...pin, agentProfileVersionId: profile + "-expanded" }, expandedTarget, () => true))()).toBe(false);
        }
      }
      if (fault === "replacement") await f.state.awsConnectors.operate(owner, workspace, id, { operation: "configure",
        expectedRevision: f.state.awsRepository.get(id)!.accessRevision, settings: { name: "Replacement", enabledRegions: ["eu-west-1"] } });
      if (fault === "owner departure") {
        const member = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, delegate.principalId))!;
        await f.state.workspaces.changeMemberRole(owner, workspace, member.id, "owner");
        const creator = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, owner.principalId))!;
        await f.state.workspaces.removeMember(delegate, workspace, creator.id);
      }
      if (fault === "background policy") await f.state.governance.updateConnectorPolicy(admin, { allowIndependentConnectors: true,
        expectedAllowIndependentConnectors: true, expectedRevision: 0, restrictions: { ...defaultConnectorRestrictions, allowBackground: false } });
      if (fault === "recipient departure") {
        const recipient = (await f.state.identity.memberships.findByWorkspaceAndUser(workspace, delegate.principalId))!;
        await f.state.workspaces.removeMember(owner, workspace, recipient.id);
      }
      if (fault === "credential retired") await g.revoke(owner, workspace, id, null, consent.data.revision, () => true);
      if (fault === "delegation revoked") await g.revoke(owner, workspace, id, grant.id, 2, () => true);
      if (fault === "consent expiry") f.advance(50);
      if (fault === "delegation expiry") f.advance(75);
      expect(held()).toBe(false);
      expect(consent.current()).toBe(false);
      expect((await g.background(delegate, workspace, id, pin, target, () => true))()).toBe(false);
      if (fault !== "owner departure") {
        const fresh = (await g.inspect(owner, workspace, id, () => true)).data;
        const status = fresh.grants.find(row => row.id === pin.consentId)?.effectiveStatus;
        if (fault === "recipient departure") expect(fresh.grants).toHaveLength(0);
        if (fault === "credential retired") expect(fresh).toMatchObject({ credentialStatus: "retired", grants: [] });
        if (fault === "disable" || fault === "new version" || fault === "private selection") expect(status).toBe("profile-unavailable");
        if (fault === "background policy") expect(status).toBe("policy-blocked");
        if (fault === "delegation revoked") expect(status).toBe("coverage-unavailable");
        if (fault.endsWith("expiry")) expect(status).toBe("expired");
        if (fault === "replacement") {
          await f.state.awsConnectors.operate(owner, workspace, id, { operation: "verify", expectedRevision: f.state.awsRepository.get(id)!.accessRevision });
          expect((await g.inspect(owner, workspace, id, () => true)).data.grants[0]?.effectiveStatus).toBe("obsolete-version");
        }
      }
      expect(f.adapter.dispatchCount).toBe(0);
    });
  it("binds background consent to a named principal, exact tool target and agent, with a live final guard", async () => {
    const f = await setup(true), id = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
    const g = f.state.connectorGovernance;
    const initial = (await g.inspect(owner, workspace, id, () => true)).data;
    const pin = { agentProfileId: profile, agentProfileVersionId: profile + "-metrics", selectionRevision: 0, credentialVersion: initial.credentialVersion, consentId: "absent" };
    const check = () => g.background(delegate, workspace, id, pin, target, () => true);
    expect((await check())()).toBe(false);
    const command = { expectedRevision: 1, principalId: delegate.principalId, target, expiresAt: start + 50,
      authorisation: { ...consentFor(initial.grants[0]!.id).authorisation } };
    await expect(g.create(delegate, workspace, id, command, () => true)).rejects.toThrow();
    await expect(g.create(owner, workspace, id, command, () => false)).rejects.toThrow();
    const { data } = await g.create(owner, workspace, id, command, () => true);
    pin.consentId = data.grants[1]!.id;
    const held = await check();
    expect(held()).toBe(true);
    for (const mismatch of [{ agentProfileId: "another-profile" }, { agentProfileVersionId: profile + "-v2" }, { credentialVersion: 7 }]) {
      expect((await g.background(delegate, workspace, id, { ...pin, ...mismatch }, target, () => true))()).toBe(false);
    }
    expect((await g.background(owner, workspace, id, pin, target, () => true))()).toBe(false);
    expect((await g.background(delegate, workspace, id, pin, target, () => false))()).toBe(false);
    await expect(g.revoke(owner, workspace, id, data.grants[1]!.id, 1, () => true)).rejects.toThrow();
    await g.revoke(owner, workspace, id, data.grants[1]!.id, 2, () => true);
    expect(held()).toBe(false);
    expect((await check())()).toBe(false);
    const replacement = await g.create(owner, workspace, id, { ...command, expectedRevision: 3 }, () => true);
    expect((await check())()).toBe(false);
    pin.consentId = replacement.data.grants[2]!.id;
    const next = await check();
    expect(next()).toBe(true);
    f.advance(50); expect(next()).toBe(false);
    f.advance(-50); expect((await check())()).toBe(false);
  });
});
