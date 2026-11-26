import { describe, expect, it } from "vitest";
import type { DurableIdentityRepository, DurableIdentityState, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { BrowserDemoPasswordHasher, BrowserDemoTokenProvider, createDemoRuntime, demoOrganisation, demoPassword, demoScenarios, demoUsers } from "./index";

const clock = { now: () => new Date("2026-01-02T00:00:00.000Z") };
const hasher: PasswordHasher = {
  hash: async (value) => `synthetic-hash:${value}`,
  verify: async (value, hash) => hash === `synthetic-hash:${value}`
};
let sequence = 0;
const tokens: SessionTokenProvider = {
  issue: async () => {
    sequence += 1;
    const token = `synthetic-token-${sequence}`;
    return { token, tokenHash: `synthetic-hash:${token}` };
  },
  hash: async (token) => `synthetic-hash:${token}`,
  verify: async (token, hash) => hash === `synthetic-hash:${token}`
};

describe("shared demo runtime", () => {
  it("validates and seeds scoped memberships and an explicit resource denial", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const session = await runtime.state.authentication.login("taylor@example.test", demoPassword, "client", "request");
    expect(session.user.id).toBe("user-taylor");
    expect(await runtime.state.authorisation.evaluate({
      principalId: session.user.id, organisationId: session.user.organisationId, workspaceId: "workspace-platform",
      action: "agent:read", resource: { id: "agent-lambda-investigator", workspaceId: "workspace-platform", type: "agent" },
      requestId: "request"
    })).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    expect(await runtime.state.workspaces.list({
      principalId: session.user.id, organisationId: session.user.organisationId, requestId: "request"
    })).toHaveLength(1);
  });

  it("resets mutable state and revokes sessions by replacing the in-memory state", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const login = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
    await runtime.state.workspaces.create({
      principalId: login.user.id, organisationId: login.user.organisationId, requestId: "request"
    }, { name: "Temporary workspace", description: "", type: "agent" });
    expect(await runtime.state.identity.workspaces.listByOrganisation(login.user.organisationId)).toHaveLength(6);
    await runtime.reset();
    expect(await runtime.state.identity.workspaces.listByOrganisation(login.user.organisationId)).toHaveLength(5);
    await expect(runtime.state.authentication.authenticate(login.token)).rejects.toThrow("Invalid credentials or session");
  });

  it("loads each documented scenario and restores its fixture state", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    expect(new Set(demoScenarios.map((scenario) => scenario.id)).size).toBe(7);
    for (const scenario of demoScenarios) {
      await runtime.load(scenario.id);
      expect(runtime.scenario).toBe(scenario.id);
      const owner = await runtime.state.authentication.login("olivia@example.test", demoPassword, "client", "request");
      const workspaces = await runtime.state.identity.workspaces.listByOrganisation(owner.user.organisationId);
      expect(workspaces).toHaveLength(scenario.id === "new-organisation" ? 0 : 5);
      if (scenario.id !== "new-organisation") {
        await expect(runtime.state.authentication.login("suspended@example.test", demoPassword, "suspended", "request"))
          .rejects.toThrow("Invalid credentials or session");
        const temporary = await runtime.state.authentication.login("temporary@example.test", demoPassword, "temporary", "request");
        expect(temporary.user.mustChangePassword).toBe(true);
        const actor = { principalId: "user-taylor", organisationId: owner.user.organisationId, requestId: "request" };
        expect(await runtime.state.authorisation.evaluate({ ...actor, workspaceId: "workspace-platform", action: "agent:read",
          resource: { id: "agent-lambda-investigator", workspaceId: "workspace-platform", type: "agent" } }))
          .toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
        expect(await runtime.state.authorisation.evaluate({ ...actor, workspaceId: "workspace-restricted", action: "agent:read",
          resource: { id: "agent-restricted-auditor", workspaceId: "workspace-restricted", type: "agent" } }))
          .toMatchObject({ allowed: false, reasonCode: "NOT_A_MEMBER" });
      }
      await runtime.reset();
      expect(runtime.scenario).toBe(scenario.id);
      await expect(runtime.state.authentication.authenticate(owner.token)).rejects.toThrow("Invalid credentials or session");
    }
  });

  it("preserves owner credentials, ownership changes and audit events through demo reset", async () => {
    const user = demoUsers[0];
    if (!user) throw new Error("Missing demo owner fixture");
    const runtime = await createDemoRuntime({
      clock, hasher, tokens, bootstrapOwner: {
        user, credential: {
          userId: user.id, passwordHash: await hasher.hash(demoPassword),
          passwordChangedAt: user.createdAt, credentialVersion: 1
        }
      }
    });
    const login = await runtime.state.authentication.login(user.email, demoPassword, "client", "request");
    await runtime.state.authentication.changePassword(login.token, login.csrfToken, demoPassword, "synthetic-new-password", "request");
    const actor = { principalId: user.id, organisationId: user.organisationId, requestId: "request" };
    await runtime.state.users.update(actor, user.id, { displayName: "Changed" });
    await expect(runtime.state.users.update(actor, user.id, { status: "disabled" })).rejects.toThrow("final active");
    await runtime.state.users.update(actor, "user-alex", { organisationRole: "organisation-owner" });
    const alex = { ...actor, principalId: "user-alex" };
    await runtime.state.users.update(alex, user.id, { organisationRole: "organisation-member" });
    await runtime.reset();
    await expect(runtime.state.authentication.login(user.email, demoPassword, "client", "request")).rejects.toThrow("Invalid credentials or session");
    const restored = await runtime.state.authentication.login(user.email, "synthetic-new-password", "client", "request");
    expect(restored.user).toMatchObject({ displayName: "Changed", organisationRole: "organisation-member" });
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-owner");
    expect((await runtime.state.identity.audit.listByOrganisation(user.organisationId)).filter((event) => event.id.startsWith("owner-audit-")))
      .toHaveLength(3);
    await runtime.load("new-organisation");
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-owner");
  });

  it("rejects competing final-owner removals and leaves state unchanged on persistence failure", async () => {
    const user = demoUsers[0];
    if (!user) throw new Error("Missing demo owner fixture");
    let snapshot: DurableIdentityState = {
      organisation: demoOrganisation, accounts: [{
        user, credential: { userId: user.id, passwordHash: await hasher.hash(demoPassword), passwordChangedAt: user.createdAt, credentialVersion: 1 }
      }], ownershipAudit: []
    };
    let fail = false;
    const identities: DurableIdentityRepository = {
      load: async () => structuredClone(snapshot),
      save: async (next) => {
        if (fail) throw new Error("Injected persistence failure");
        snapshot = structuredClone(next);
      }
    };
    let now = "2026-01-02T00:00:00.000Z";
    const runtime = await createDemoRuntime({ clock: { now: () => new Date(now) }, hasher, tokens, identities });
    const olivia = { principalId: user.id, organisationId: user.organisationId, requestId: "request" };
    const ephemeral = {
      user: { ...user, id: "user-ephemeral-owner", email: "ephemeral-owner@example.test" },
      credential: { userId: "user-ephemeral-owner", passwordHash: await hasher.hash(demoPassword), passwordChangedAt: user.createdAt, credentialVersion: 1 }
    };
    await runtime.state.identity.accounts.create(ephemeral);
    await expect(runtime.state.users.update(olivia, user.id, { status: "suspended" })).rejects.toThrow("durable organisation owner");
    const session = await runtime.state.authentication.login(user.email, demoPassword, "client", "request");
    fail = true;
    now = "2026-01-02T00:01:00.000Z";
    await expect(runtime.state.authentication.login(user.email, demoPassword, "client", "request", session.token))
      .rejects.toThrow("Injected persistence failure");
    expect((await runtime.state.identity.accounts.findById(user.id))?.user.lastLoginAt).toBe("2026-01-02T00:00:00.000Z");
    expect(snapshot.accounts[0]?.user.lastLoginAt).toBe("2026-01-02T00:00:00.000Z");
    await expect(runtime.state.authentication.changePassword(session.token, session.csrfToken, demoPassword, "new-synthetic-password", "request"))
      .rejects.toThrow("Injected persistence failure");
    await expect(runtime.state.authentication.authenticate(session.token)).resolves.toMatchObject({ id: user.id });
    expect(snapshot.accounts[0]?.credential.credentialVersion).toBe(1);
    await expect(runtime.state.users.update(olivia, "user-alex", { organisationRole: "organisation-owner" }))
      .rejects.toThrow("Injected persistence failure");
    expect((await runtime.state.identity.accounts.findById("user-alex"))?.user.organisationRole).toBe("organisation-member");
    expect(snapshot.accounts).toHaveLength(1);
    fail = false;
    await runtime.state.users.update(olivia, "user-alex", { organisationRole: "organisation-owner" });
    const alex = { ...olivia, principalId: "user-alex" };
    const outcomes = await Promise.allSettled([
      runtime.state.users.update(olivia, user.id, { organisationRole: "organisation-member" }),
      runtime.state.users.update(alex, "user-alex", { organisationRole: "organisation-member" })
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(snapshot.accounts.filter(({ user: account }) => account.organisationRole === "organisation-owner" &&
      account.status === "active" && !account.mustChangePassword)).toHaveLength(1);
  });

  it("does not reuse a persisted provisioned user ID after reset", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    const first = await runtime.state.workspaces.addMember(actor, "workspace-platform", "first@example.test", "viewer");
    await runtime.state.users.update(actor, first.user.id, { organisationRole: "organisation-owner" });
    await runtime.reset();
    const second = await runtime.state.workspaces.addMember(actor, "workspace-platform", "second@example.test", "viewer");
    expect(second.user.id).not.toBe(first.user.id);
    expect((await runtime.state.identity.accounts.findById(first.user.id))?.user.email).toBe("first@example.test");
  });

  it("restores fixture workspaces with a usable owner when a persistent fixture owner is suspended", async () => {
    const runtime = await createDemoRuntime({ clock, hasher, tokens });
    const actor = { principalId: "user-olivia", organisationId: demoOrganisation.id, requestId: "request" };
    await runtime.state.users.update(actor, "user-daniel", { organisationRole: "organisation-owner" });
    for (const workspace of ["workspace-platform", "workspace-cloud", "workspace-restricted"]) {
      await runtime.state.workspaces.addMember(actor, workspace, "olivia@example.test", "owner");
    }
    await runtime.state.users.update(actor, "user-daniel", { status: "suspended" });
    await runtime.reset();
    for (const workspace of ["workspace-platform", "workspace-cloud", "workspace-restricted"]) {
      expect((await runtime.state.identity.workspaces.findById(workspace))?.createdBy).toBe("user-olivia");
      expect(await runtime.state.identity.memberships.findByWorkspaceAndUser(workspace, "user-olivia"))
        .toMatchObject({ role: "owner", status: "active" });
    }
    expect((await runtime.state.identity.accounts.findById("user-daniel"))?.user.status).toBe("suspended");
  });
});

describe("browser demo cryptography", () => {
  it("hashes synthetic passwords with distinct salts and verifies opaque token hashes", async () => {
    const passwordHasher = new BrowserDemoPasswordHasher();
    const first = await passwordHasher.hash(demoPassword);
    const second = await passwordHasher.hash(demoPassword);
    expect(first).not.toBe(second);
    expect(first).not.toContain(demoPassword);
    expect(await passwordHasher.verify(demoPassword, first)).toBe(true);
    expect(await passwordHasher.verify("not-the-password", first)).toBe(false);
    expect(await passwordHasher.verify(demoPassword, "invalid")).toBe(false);
    const provider = new BrowserDemoTokenProvider();
    const token = await provider.issue();
    expect(token.tokenHash).not.toBe(token.token);
    expect(await provider.verify(token.token, token.tokenHash)).toBe(true);
    expect(await provider.verify("forged", token.tokenHash)).toBe(false);
  });
});
