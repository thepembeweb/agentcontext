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
      expect((await f.inspect())?.status).toBe("failed");
      expect(await f.state.awsConnectors.discover(delegate, workspace)).toEqual([]);
    });
  it("binds background consent to a named principal, exact tool target and agent, with a live final guard", async () => {
    const f = await setup(true), id = f.record.compositionSnapshot.connectorBindings[0]!.connectorId;
    const g = f.state.connectorGovernance;
    const check = () => g.background(delegate, workspace, id, profile, target, () => true);
    expect((await check())()).toBe(false);
    const command = { expectedRevision: 1, principalId: delegate.principalId, target, expiresAt: start + 50,
      authorisation: { kind: "background-consent" as const, agentProfileId: profile } };
    await expect(g.create(delegate, workspace, id, command, () => true)).rejects.toThrow();
    await expect(g.create(owner, workspace, id, command, () => false)).rejects.toThrow();
    const { data } = await g.create(owner, workspace, id, command, () => true);
    const held = await check();
    expect(held()).toBe(true);
    expect((await g.background(delegate, workspace, id, "another-profile", target, () => true))()).toBe(false);
    expect((await g.background(delegate, workspace, id, profile, target, () => false))()).toBe(false);
    await expect(g.revoke(owner, workspace, id, data.grants[1]!.id, 1, () => true)).rejects.toThrow();
    await g.revoke(owner, workspace, id, data.grants[1]!.id, 2, () => true);
    expect(held()).toBe(false);
    expect((await check())()).toBe(false);
    await g.create(owner, workspace, id, { ...command, expectedRevision: 3 }, () => true);
    const next = await check();
    f.advance(50); expect(next()).toBe(false);
    f.advance(-50); expect((await check())()).toBe(false);
  });
});
