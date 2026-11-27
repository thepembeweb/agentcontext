import { describe, expect, it, vi } from "vitest";
import { InMemoryPlatformStore, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { AuditEvent, Organisation, Workspace, WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord, AuthorisationRequest } from "@agentcontext/ports";
import { AuditService } from "./audit";
import { AuthorisationDeniedError, AuthorisationStateChangedError, PolicyAuthorisationService } from "./authorisation";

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
  id: "workspace", organisationId: "org", name: "Workspace", description: "", type: "agent", connectorAccessMode: "managed", publicationPolicy: "require-independent-reviewer", status: "active",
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
    memberships: store.memberships, grants: store.grants, sources: store.sources, access: store.access, clock, audit
  });
  return { store, authorisation, clock };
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

  it("applies collection denies to document checks and audits only direct denials", async () => {
    const { store, authorisation } = await setup();
    const knowledgeWorkspace = { ...workspace, id: "knowledge", name: "Knowledge", type: "knowledge" as const };
    const knowledgeEvent = (id: string) => ({ ...event(id), workspaceId: "knowledge" });
    expect(await store.createWorkspace(
      knowledgeWorkspace, { ...membership("knowledge-owner", "workspace-owner", "owner"), workspaceId: "knowledge" },
      [knowledgeEvent("knowledge-create")], null
    )).toBe("created");
    expect(await store.seedCollection({
      id: "collection", organisationId: "org", workspaceId: "knowledge", name: "Collection", description: "",
      tags: [], status: "active", reviewIntervalDays: null, createdBy: "workspace-owner", createdAt: timestamp, updatedAt: timestamp
    })).toBe(true);
    expect(await store.addGrant({
      id: "collection-deny", workspaceId: "knowledge", resourceType: "knowledge-collection", resourceId: "collection",
      subjectType: "user", subjectId: "workspace-owner", actions: ["knowledge:read"], effect: "deny",
      createdBy: "workspace-owner", createdAt: timestamp, expiresAt: null
    }, knowledgeEvent("knowledge-grant"), null)).toBe("created");
    const documentRequest: AuthorisationRequest = {
      principalId: "workspace-owner", organisationId: "org", workspaceId: "knowledge", action: "knowledge:read",
      resource: { id: "document", workspaceId: "knowledge", type: "knowledge-document" },
      parentResource: { id: "collection", workspaceId: "knowledge", type: "knowledge-collection" }, requestId: "document-read"
    };
    const before = (await store.audit.listByOrganisation("org")).length;
    expect(await authorisation.evaluate(documentRequest)).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    expect(await store.audit.listByOrganisation("org")).toHaveLength(before);
    await expect(authorisation.require(documentRequest)).rejects.toBeInstanceOf(AuthorisationDeniedError);
    expect(await store.audit.listByOrganisation("org")).toContainEqual(expect.objectContaining({
      workspaceId: "knowledge", resourceId: "document", action: "permission:deny",
      metadata: { permission: "knowledge:read", reasonCode: "EXPLICIT_DENY" }
    }));
  });

  it("evaluates a resource batch from one policy snapshot and re-evaluates after grants change", async () => {
    const { store, authorisation } = await setup();
    const grants = vi.spyOn(store.grants, "listByWorkspace");
    const scope = {
      principalId: "workspace-owner", organisationId: "org", workspaceId: "workspace",
      action: "agent:read" as const, requestId: "list"
    };
    const resources = ["first", "second"].map((id) => ({
      resource: { id, workspaceId: "workspace", type: "agent" as const }
    }));
    const first = await authorisation.evaluateResources(scope, resources);
    expect(first.decisions.map((decision) => decision.allowed)).toEqual([true, true]);
    expect(grants).toHaveBeenCalledTimes(1);
    await store.addGrant({
      id: "batch-deny", workspaceId: "workspace", resourceType: "agent", resourceId: "first",
      subjectType: "user", subjectId: "workspace-owner", actions: ["agent:read"], effect: "deny",
      createdBy: "workspace-owner", createdAt: timestamp, expiresAt: null
    }, event("batch-grant"), null);
    const second = await authorisation.evaluateResources(scope, resources);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(second.decisions.map((decision) => decision.allowed)).toEqual([false, true]);
  });

  it("rejects a batch if access changes while the snapshot is loaded", async () => {
    const { store, authorisation } = await setup();
    const original = store.grants.listByWorkspace.bind(store.grants);
    vi.spyOn(store.grants, "listByWorkspace").mockImplementation(async (workspaceId) => {
      await store.addGrant({
        id: "racing-deny", workspaceId, resourceType: "agent", resourceId: "agent",
        subjectType: "user", subjectId: "workspace-owner", actions: ["agent:read"], effect: "deny",
        createdBy: "workspace-owner", createdAt: timestamp, expiresAt: null
      }, event("racing-grant"), null);
      return original(workspaceId);
    });
    await expect(authorisation.evaluateResources({
      principalId: "workspace-owner", organisationId: "org", workspaceId: "workspace",
      action: "agent:read", requestId: "list"
    }, [{ resource: { id: "agent", workspaceId: "workspace", type: "agent" } }]))
      .rejects.toBeInstanceOf(AuthorisationStateChangedError);
  });

  it("uses a fresh clock when re-evaluating an expiring grant", async () => {
    const { store, authorisation, clock } = await setup();
    await store.accounts.create(account("viewer"));
    await store.addMember(membership("viewer-membership", "viewer", "viewer"), null, [event("viewer-add")], null);
    await store.addGrant({
      id: "expiring-allow", workspaceId: "workspace", resourceType: "agent", resourceId: "agent",
      subjectType: "user", subjectId: "viewer", actions: ["agent:update"], effect: "allow",
      createdBy: "workspace-owner", createdAt: timestamp, expiresAt: "2026-01-02T00:00:00.000Z"
    }, event("expiring-grant"), null);
    const request = {
      principalId: "viewer", organisationId: "org", workspaceId: "workspace", action: "agent:update" as const, requestId: "batch"
    };
    const resources = [{ resource: { id: "agent", workspaceId: "workspace", type: "agent" as const } }];
    const before = await authorisation.evaluateResources(request, resources);
    vi.spyOn(clock, "now").mockReturnValue(new Date("2026-01-02T00:00:00.000Z"));
    const after = await authorisation.evaluateResources(request, resources);
    expect(after.revision).toBe(before.revision);
    expect(before.decisions[0]?.allowed).toBe(true);
    expect(after.decisions[0]?.allowed).toBe(false);
  });
});
