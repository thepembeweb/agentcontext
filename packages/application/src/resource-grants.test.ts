import { describe, expect, it } from "vitest";
import { InMemoryAgentRepository, InMemoryPlatformStore, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { AuditEvent, Organisation, Workspace, WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord } from "@agentcontext/ports";
import { AuditService } from "./audit";
import { AuthorisationDeniedError, PolicyAuthorisationService } from "./authorisation";
import { ResourceGrantService } from "./resource-grants";
import { PlatformConflictError, PlatformNotFoundError } from "./workspaces";

const timestamp = "2026-01-01T00:00:00.000Z";
const org: Organisation = { id: "org", name: "Org", slug: "org", status: "active", connectorPolicy: { allowIndependentConnectors: true }, publicationPolicy: { requireIndependentReview: false }, createdAt: timestamp, updatedAt: timestamp };
const account = (id: string, owner = false): AccountRecord => ({
  user: {
    id, organisationId: "org", organisationRole: owner ? "organisation-owner" : "organisation-member", email: `${id}@example.test`,
    displayName: id, status: "active", mustChangePassword: false, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
  },
  credential: { userId: id, passwordHash: "synthetic-hash", passwordChangedAt: timestamp, credentialVersion: 1 }
});
const workspace: Workspace = {
  id: "workspace-platform", organisationId: "org", name: "Workspace", description: "", type: "agent", connectorAccessMode: "managed", publicationPolicy: "require-independent-reviewer", status: "active",
  createdBy: "owner", createdAt: timestamp, updatedAt: timestamp
};
const member = (userId: string, role: WorkspaceMembership["role"]): WorkspaceMembership => ({
  id: `${userId}-member`, workspaceId: workspace.id, userId, role, status: "active",
  createdBy: "owner", createdAt: timestamp, updatedAt: timestamp
});
const event = (id: string): AuditEvent => ({
  id, organisationId: "org", workspaceId: workspace.id, actorId: "owner", action: "membership:add",
  resourceType: "membership", resourceId: id, outcome: "success", requestId: id, timestamp, metadata: {}
});
const actor = { principalId: "owner", organisationId: "org", requestId: "request" };

async function setup() {
  const store = new InMemoryPlatformStore();
  await store.seedOrganisation(org);
  for (const id of ["owner", "viewer", "org-owner"]) await store.accounts.create(account(id, id === "org-owner"));
  await store.createWorkspace(workspace, member("owner", "owner"), [event("create")], null);
  await store.addMember(member("viewer", "viewer"), null, [event("join")], null);
  const clock = { now: () => new Date(timestamp) };
  const ids = new SequentialIdGenerator();
  const audit = new AuditService(store.audit, clock, ids);
  const authorisation = new PolicyAuthorisationService({
    accounts: store.accounts, organisations: store.organisations, workspaces: store.workspaces,
    memberships: store.memberships, grants: store.grants, sources: store.sources, access: store.access, clock, audit
  });
  return {
    store,
    service: new ResourceGrantService({
      agents: new InMemoryAgentRepository(), knowledge: store.knowledge, sources: store.sources, workspaces: store.workspaces, grants: store.grants,
      transactions: store, authorisation, clock, ids, audit
    })
  };
}

describe("resource grant service", () => {
  const input = {
    resourceType: "agent" as const, resourceId: "agent-lambda-investigator", subjectType: "user" as const,
    subjectId: "viewer", actions: ["agent:read" as const], effect: "deny" as const, expiresAt: null
  };

  it("creates and removes audited grants that affect effective access", async () => {
    const { store, service } = await setup();
    const grant = await service.add(actor, workspace.id, input);
    expect(await service.evaluate(actor, workspace.id, "viewer", "agent", input.resourceId, "agent:read"))
      .toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    await expect(service.add(actor, workspace.id, input)).rejects.toBeInstanceOf(PlatformConflictError);
    await service.remove(actor, workspace.id, grant.id);
    expect(await service.evaluate(actor, workspace.id, "viewer", "agent", input.resourceId, "agent:read"))
      .toMatchObject({ allowed: true, reasonCode: "ROLE_ALLOW" });
    expect((await store.audit.listByOrganisation("org")).map((event) => event.action))
      .toEqual(["membership:add", "membership:add", "resource-grant:add", "resource-grant:remove"]);
  });

  it("denies grant management to viewers and non-member organisation owners", async () => {
    const { service } = await setup();
    for (const principalId of ["viewer", "org-owner"]) {
      await expect(service.add({ ...actor, principalId }, workspace.id, input)).rejects.toBeInstanceOf(AuthorisationDeniedError);
    }
  });

  it("does not grant access to missing or cross-workspace resources and subjects", async () => {
    const { service } = await setup();
    await expect(service.add(actor, workspace.id, { ...input, resourceId: "agent-restricted-auditor" }))
      .rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(service.add(actor, workspace.id, { ...input, subjectId: "org-owner" }))
      .rejects.toBeInstanceOf(PlatformNotFoundError);
    await expect(service.remove(actor, workspace.id, "missing")).rejects.toBeInstanceOf(PlatformNotFoundError);
  });
});
