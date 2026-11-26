import { describe, expect, it } from "vitest";
import { InMemoryPlatformStore, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { AuditEvent, Organisation, Workspace, WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import { AuditService } from "./audit";
import { AuthorisationDeniedError, PolicyAuthorisationService } from "./authorisation";
import { PlatformConflictError, WorkspaceService } from "./workspaces";

const timestamp = "2026-01-01T00:00:00.000Z";
const organisation: Organisation = {
  id: "org", name: "Organisation", slug: "organisation", status: "active", connectorPolicy: { allowIndependentConnectors: true }, publicationPolicy: { requireIndependentReview: false }, createdAt: timestamp, updatedAt: timestamp
};
const account = (id: string, owner = false): AccountRecord => ({
  user: {
    id, organisationId: "org", organisationRole: owner ? "organisation-owner" : "organisation-member",
    email: `${id}@example.test`, displayName: id, status: "active", mustChangePassword: false,
    createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
  },
  credential: { userId: id, passwordHash: "synthetic-hash", passwordChangedAt: timestamp, credentialVersion: 1 }
});
const workspace: Workspace = {
  id: "seed-workspace", organisationId: "org", name: "Seed", description: "", type: "agent", connectorAccessMode: "managed", publicationPolicy: "require-independent-reviewer", status: "active",
  createdBy: "workspace-owner", createdAt: timestamp, updatedAt: timestamp
};
const membership: WorkspaceMembership = {
  id: "seed-membership", workspaceId: workspace.id, userId: "workspace-owner", role: "owner", status: "active",
  createdBy: "workspace-owner", createdAt: timestamp, updatedAt: timestamp
};
const event: AuditEvent = {
  id: "seed-event", organisationId: "org", workspaceId: workspace.id, actorId: "workspace-owner",
  action: "workspace:create", resourceType: "workspace", resourceId: workspace.id, outcome: "success",
  requestId: "seed-request", timestamp, metadata: {}
};
const actor = { principalId: "org-owner", organisationId: "org", requestId: "request" };

async function setup(hasherOverride?: PasswordHasher) {
  const store = new InMemoryPlatformStore();
  await store.seedOrganisation(organisation);
  for (const id of ["workspace-owner", "org-owner", "existing"]) await store.accounts.create(account(id, id === "org-owner"));
  await store.createWorkspace(workspace, membership, [event], null);
  const clock = { now: () => new Date(timestamp) };
  const ids = new SequentialIdGenerator();
  const audit = new AuditService(store.audit, clock, ids);
  const authorisation = new PolicyAuthorisationService({
    accounts: store.accounts, organisations: store.organisations, workspaces: store.workspaces,
    memberships: store.memberships, grants: store.grants, sources: store.sources, access: store.access, clock, audit
  });
  const hasher: PasswordHasher = hasherOverride ?? {
    hash: async (value) => `synthetic-hash:${value}`,
    verify: async (value, hash) => hash === `synthetic-hash:${value}`
  };
  const tokens: SessionTokenProvider = {
    issue: async () => ({ token: "synthetic-temporary-password", tokenHash: "synthetic-token-hash" }),
    hash: async () => "synthetic-token-hash",
    verify: async () => true
  };
  return {
    store,
    service: new WorkspaceService({
      accounts: store.accounts, workspaces: store.workspaces, memberships: store.memberships, organisations: store.organisations, access: store.access, transactions: store,
      authorisation, hasher, tokens, clock, ids, audit
    })
  };
}

describe("workspace service", () => {
  it("creates an owned workspace and filters workspace discovery through policy", async () => {
    const { store, service } = await setup();
    const created = await service.create(actor, { name: " Platform ", description: "Agents", type: "agent" });
    expect(created.name).toBe("Platform");
    expect(created.connectorAccessMode).toBe("managed");
    expect(await store.memberships.findByWorkspaceAndUser(created.id, actor.principalId)).toMatchObject({ role: "owner", status: "active" });
    expect(await service.list(actor)).toHaveLength(2);
    expect(await service.list(actor)).toContainEqual(expect.objectContaining({
      id: workspace.id, access: expect.objectContaining({ membershipRole: null, canAdminister: true, canAccessResources: false })
    }));
    expect(await service.list({ ...actor, principalId: "workspace-owner" })).toContainEqual(expect.objectContaining({
      id: workspace.id, access: expect.objectContaining({ membershipRole: "owner", canAccessResources: true })
    }));
    expect(await service.list({ ...actor, principalId: "existing" })).toEqual([]);
    expect((await store.audit.listByOrganisation("org")).filter((entry) => entry.workspaceId === created.id).map((entry) => entry.action))
      .toEqual(["workspace:create", "membership:add"]);
  });

  it("supports explicit independent mode and audits authorised changes", async () => {
    const { store, service } = await setup();
    const created = await service.create(actor, { name: "Independent", description: "", type: "knowledge", connectorAccessMode: "independent" });
    expect(created.connectorAccessMode).toBe("independent");
    const changed = await service.update(actor, created.id, { name: created.name, description: "", connectorAccessMode: "managed" });
    expect(changed.connectorAccessMode).toBe("managed");
    expect(await store.audit.listByOrganisation("org")).toContainEqual(expect.objectContaining({
      action: "workspace:update", resourceId: created.id,
      metadata: { previousConnectorAccessMode: "independent", connectorAccessMode: "managed" }
    }));
    await expect(service.update({ ...actor, principalId: "existing" }, created.id, {
      name: created.name, description: "", connectorAccessMode: "independent"
    })).rejects.toBeInstanceOf(AuthorisationDeniedError);
  });

  it("audits organisation-owner self-membership and keeps existing credentials unchanged", async () => {
    const { store, service } = await setup();
    const original = await store.accounts.findById("org-owner");
    const result = await service.addMember(actor, workspace.id, " ORG-OWNER@EXAMPLE.TEST ", "viewer");
    expect(result).not.toHaveProperty("temporaryPassword");
    expect(await store.accounts.findById("org-owner")).toEqual(original);
    expect(await store.audit.listByOrganisation("org")).toContainEqual(expect.objectContaining({
      actorId: "org-owner", action: "membership:add", resourceId: result.membership.id
    }));
  });

  it("returns a temporary password only on provisioning and never includes it in audit or member reads", async () => {
    const { store, service } = await setup();
    const result = await service.addMember(actor, workspace.id, "new@example.test", "viewer");
    expect(result.temporaryPassword).toBe("synthetic-temporary-password");
    expect(result.user).toMatchObject({ status: "invited", mustChangePassword: true });
    const members = await service.listMembers(actor, workspace.id);
    expect(JSON.stringify(members)).not.toContain("synthetic-temporary-password");
    const events = await store.audit.listByOrganisation("org");
    expect(JSON.stringify(events)).not.toContain("synthetic-temporary-password");
    expect(events.map((item) => item.action)).toContain("user:provision");
    await expect(service.addMember(actor, workspace.id, "new@example.test", "viewer")).rejects.toBeInstanceOf(PlatformConflictError);
  });

  it("rejects member management by a viewer and protects the final usable owner", async () => {
    const { service } = await setup();
    await service.addMember(actor, workspace.id, "existing@example.test", "viewer");
    await expect(service.addMember({ ...actor, principalId: "existing" }, workspace.id, "other@example.test", "owner"))
      .rejects.toBeInstanceOf(AuthorisationDeniedError);
    await expect(service.removeMember(actor, workspace.id, membership.id)).rejects.toBeInstanceOf(PlatformConflictError);
    await expect(service.changeMemberRole(actor, workspace.id, membership.id, "viewer")).rejects.toBeInstanceOf(PlatformConflictError);
  });

  it("reinstates a removed membership without changing existing credentials", async () => {
    const { store, service } = await setup();
    const first = await service.addMember(actor, workspace.id, "existing@example.test", "viewer");
    const before = await store.accounts.findById("existing");
    await service.removeMember(actor, workspace.id, first.membership.id);
    const restored = await service.addMember(actor, workspace.id, "existing@example.test", "editor");
    expect(restored.membership).toMatchObject({ id: first.membership.id, role: "editor", status: "active" });
    expect(restored).not.toHaveProperty("temporaryPassword");
    expect(await store.accounts.findById("existing")).toEqual(before);
  });

  it("does not commit provisioning after the caller loses membership authority during hashing", async () => {
    let startHash = () => {};
    let resumeHash = () => {};
    const started = new Promise<void>((resolve) => { startHash = resolve; });
    const resume = new Promise<void>((resolve) => { resumeHash = resolve; });
    const hasher: PasswordHasher = {
      hash: async () => { startHash(); await resume; return "synthetic-hash"; },
      verify: async () => true
    };
    const { store, service } = await setup(hasher);
    await service.addMember(actor, workspace.id, "existing@example.test", "owner");
    const pending = service.addMember({ ...actor, principalId: "workspace-owner" }, workspace.id, "new@example.test", "viewer");
    await started;
    await service.changeMemberRole(actor, workspace.id, membership.id, "viewer");
    resumeHash();
    await expect(pending).rejects.toThrow("Access changed; retry the request");
    expect(await store.accounts.findByEmail("new@example.test")).toBeNull();
    expect((await store.audit.listByOrganisation("org")).some((entry) => entry.action === "user:provision")).toBe(false);
  });
});
