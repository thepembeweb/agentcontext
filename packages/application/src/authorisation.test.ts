import { describe, expect, it } from "vitest";
import { InMemoryPlatformStore, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { AuditEvent, Organisation, Workspace, WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord, AuthorisationRequest } from "@agentcontext/ports";
import { AuditService } from "./audit";
import { AuthorisationDeniedError, PolicyAuthorisationService } from "./authorisation";

const timestamp = "2026-01-01T00:00:00.000Z";
const organisation: Organisation = {
  id: "org", name: "Organisation", slug: "organisation", status: "active", createdAt: timestamp, updatedAt: timestamp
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
  id: "workspace", organisationId: "org", name: "Workspace", description: "", type: "agent", status: "active",
  createdBy: "workspace-owner", createdAt: timestamp, updatedAt: timestamp
};
const membership = (id: string, userId: string, role: WorkspaceMembership["role"]): WorkspaceMembership => ({
  id, workspaceId: workspace.id, userId, role, status: "active", createdBy: "workspace-owner",
  createdAt: timestamp, updatedAt: timestamp
});
const event = (id: string): AuditEvent => ({
  id, organisationId: organisation.id, workspaceId: workspace.id, actorId: "workspace-owner", action: "membership:add",
  resourceType: "membership", resourceId: id, outcome: "success", requestId: id, timestamp, metadata: {}
});
const request: AuthorisationRequest = {
  principalId: "org-owner", organisationId: "org", workspaceId: "workspace",
  action: "agent:read", resource: { id: "agent", workspaceId: "workspace", type: "agent" }, requestId: "request"
};

async function setup() {
  const store = new InMemoryPlatformStore();
  await store.seedOrganisation(organisation);
  await store.accounts.create(account("workspace-owner"));
  await store.accounts.create(account("org-owner", true));
  await store.createWorkspace(workspace, membership("owner-membership", "workspace-owner", "owner"), [event("workspace-create")], null);
  const clock = { now: () => new Date(timestamp) };
  const audit = new AuditService(store.audit, clock, new SequentialIdGenerator());
  const authorisation = new PolicyAuthorisationService({
    accounts: store.accounts, organisations: store.organisations, workspaces: store.workspaces,
    memberships: store.memberships, grants: store.grants, access: store.access, clock, audit
  });
  return { store, authorisation };
}

describe("policy authorisation service", () => {
  it("permits non-member organisation administration but denies resource access and audits the denial", async () => {
    const { store, authorisation } = await setup();
    expect(await authorisation.evaluate({
      principalId: "org-owner", organisationId: "org", workspaceId: "workspace",
      action: "membership:invite", requestId: "request"
    }))
      .toMatchObject({ allowed: true, reasonCode: "ORGANISATION_OWNER_ADMIN" });
    expect(await authorisation.evaluate(request)).toMatchObject({ allowed: false, reasonCode: "NOT_A_MEMBER" });
    await expect(authorisation.require(request)).rejects.toBeInstanceOf(AuthorisationDeniedError);
    expect(await store.audit.listByOrganisation("org")).toContainEqual(expect.objectContaining({
      actorId: "org-owner", workspaceId: "workspace", requestId: "request", action: "permission:deny",
      outcome: "denied", metadata: { permission: "agent:read", reasonCode: "NOT_A_MEMBER" }
    }));
  });

  it("applies explicit resource denies after audited self-membership", async () => {
    const { store, authorisation } = await setup();
    expect(await store.addMember(membership("self-membership", "org-owner", "owner"), null, [{
      ...event("self-add"), actorId: "org-owner", resourceId: "self-membership"
    }], null)).toBe("created");
    expect(await authorisation.evaluate(request)).toMatchObject({ allowed: true });
    expect(await store.addGrant({
      id: "deny", workspaceId: "workspace", resourceType: "agent", resourceId: "agent", subjectType: "user",
      subjectId: "org-owner", actions: ["agent:read"], effect: "deny", createdBy: "workspace-owner",
      createdAt: timestamp, expiresAt: null
    }, event("grant-add"), null)).toBe("created");
    expect(await authorisation.evaluate(request)).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    expect(await store.audit.listByOrganisation("org")).toContainEqual(expect.objectContaining({
      actorId: "org-owner", action: "membership:add", resourceId: "self-membership"
    }));
  });

  it("fails closed for missing identities, resources from other workspaces, and organisation mismatches", async () => {
    const { authorisation } = await setup();
    expect(await authorisation.evaluate({ ...request, principalId: "missing" })).toMatchObject({ allowed: false });
    expect(await authorisation.evaluate({ ...request, organisationId: "other" })).toMatchObject({ allowed: false });
    expect(await authorisation.evaluate({
      ...request, principalId: "workspace-owner", resource: { id: "agent", workspaceId: "other", type: "agent" }
    })).toMatchObject({ allowed: false, reasonCode: "RESOURCE_SCOPE_MISMATCH" });
  });

  it("separates membership prerequisites from resource grants without bypassing membership", async () => {
    const { store, authorisation } = await setup();
    await store.accounts.create(account("viewer"));
    await store.addMember(membership("viewer-membership", "viewer", "viewer"), null, [event("viewer-add")], null);
    const update = { ...request, principalId: "viewer", action: "agent:update" as const };
    const { resource: _resource, ...scope } = update;
    expect(await authorisation.evaluate(scope)).toMatchObject({ allowed: false });
    await expect(authorisation.requireResourceScope(scope)).resolves.toBeTypeOf("number");
    await store.addGrant({
      id: "allow", workspaceId: "workspace", resourceType: "agent", resourceId: "agent", subjectType: "user",
      subjectId: "viewer", actions: ["agent:update"], effect: "allow", createdBy: "workspace-owner",
      createdAt: timestamp, expiresAt: null
    }, event("grant-allow"), null);
    expect(await authorisation.evaluate(update)).toMatchObject({ allowed: true, reasonCode: "EXPLICIT_ALLOW" });
    await store.addGrant({
      id: "deny", workspaceId: "workspace", resourceType: "agent", resourceId: "agent", subjectType: "user",
      subjectId: "viewer", actions: ["agent:update"], effect: "deny", createdBy: "workspace-owner",
      createdAt: timestamp, expiresAt: null
    }, event("grant-deny"), null);
    expect(await authorisation.evaluate(update)).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    await expect(authorisation.requireResourceScope({ ...scope, principalId: "org-owner" })).rejects.toBeInstanceOf(AuthorisationDeniedError);
  });
});
