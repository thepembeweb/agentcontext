import { describe, expect, it } from "vitest";
import { InMemoryPlatformStore, SequentialIdGenerator } from "@agentcontext/adapters-mock";
import type { AuditEvent, Organisation, Workspace, WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord } from "@agentcontext/ports";
import { AgentService, DuplicateAgentError, WorkspaceNotFoundError } from "./index";
import { AuditService } from "./audit";
import { AuthorisationDeniedError, PolicyAuthorisationService } from "./authorisation";

const timestamp = "2026-01-01T00:00:00.000Z";
const org: Organisation = { id: "org", name: "Org", slug: "org", status: "active", connectorPolicy: { allowIndependentConnectors: true }, publicationPolicy: { requireIndependentReview: false }, createdAt: timestamp, updatedAt: timestamp };
const account = (id: string): AccountRecord => ({
  user: {
    id, organisationId: "org", organisationRole: "organisation-member", email: `${id}@example.test`,
    displayName: id, status: "active", mustChangePassword: false, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
  },
  credential: { userId: id, passwordHash: "synthetic-hash", passwordChangedAt: timestamp, credentialVersion: 1 }
});
const workspace = (id: string): Workspace => ({
  id, organisationId: "org", name: id, description: "", type: "agent", connectorAccessMode: "managed", publicationPolicy: "require-independent-reviewer", status: "active",
  createdBy: "owner", createdAt: timestamp, updatedAt: timestamp
});
const member = (workspaceId: string, userId: string, role: WorkspaceMembership["role"]): WorkspaceMembership => ({
  id: `${workspaceId}-${userId}`, workspaceId, userId, role, status: "active", createdBy: "owner",
  createdAt: timestamp, updatedAt: timestamp
});
const event = (id: string, workspaceId: string): AuditEvent => ({
  id, organisationId: "org", workspaceId, actorId: "owner", action: "demo:seed", resourceType: "workspace",
  resourceId: id, outcome: "success", requestId: "seed", timestamp, metadata: {}
});
const actor = (principalId: string) => ({ principalId, organisationId: "org", requestId: "request" });

async function setup() {
  const store = new InMemoryPlatformStore();
  await store.seedOrganisation(org);
  for (const id of ["owner", "editor", "viewer"]) await store.accounts.create(account(id));
  for (const id of ["platform", "restricted"]) {
    await store.createWorkspace(workspace(id), member(id, "owner", "owner"), [event(`seed-${id}`, id)], null);
  }
  await store.addMember(member("platform", "editor", "editor"), null, [event("seed-editor", "platform")], null);
  await store.addMember(member("platform", "viewer", "viewer"), null, [event("seed-viewer", "platform")], null);
  await store.seedAgent({ id: "agent-one", workspaceId: "platform", name: "First Agent", archetype: "investigator", status: "active" });
  await store.seedAgent({ id: "agent-two", workspaceId: "platform", name: "Second Agent", archetype: "knowledge", status: "active" });
  const clock = { now: () => new Date(timestamp) };
  const ids = new SequentialIdGenerator();
  const audit = new AuditService(store.audit, clock, ids);
  const authorisation = new PolicyAuthorisationService({
    accounts: store.accounts, organisations: store.organisations, workspaces: store.workspaces,
    memberships: store.memberships, grants: store.grants, sources: store.sources, access: store.access, clock, audit
  });
  return { store, service: new AgentService(store.agents, store.workspaces, authorisation, ids, store, audit) };
}

describe("AgentService", () => {
  it("lists seeded agents and creates an audited agent for an editor", async () => {
    const { store, service } = await setup();
    expect(await service.list("platform", actor("owner"))).toHaveLength(2);
    const created = await service.create({ workspaceId: "platform", name: "New Investigator", archetype: "investigator", actor: actor("editor") });
    expect((await service.list("platform", actor("editor"))).some((agent) => agent.id === created.id)).toBe(true);
    expect(await store.audit.listByOrganisation("org")).toContainEqual(expect.objectContaining({
      actorId: "editor", action: "agent:create", resourceId: created.id
    }));
  });

  it("atomically rejects concurrent duplicate names", async () => {
    const { service } = await setup();
    const command = { workspaceId: "platform", name: "New Agent", archetype: "investigator" as const, actor: actor("owner") };
    const results = await Promise.allSettled([service.create(command), service.create({ ...command, name: "new agent" })]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof DuplicateAgentError)).toHaveLength(1);
  });

  it("denies missing workspaces, non-members and viewer mutations", async () => {
    const { service } = await setup();
    await expect(service.list("restricted", actor("viewer"))).rejects.toBeInstanceOf(AuthorisationDeniedError);
    await expect(service.list("missing", actor("owner"))).rejects.toBeInstanceOf(WorkspaceNotFoundError);
    await expect(service.create({ workspaceId: "platform", name: "Denied", archetype: "workflow", actor: actor("viewer") }))
      .rejects.toBeInstanceOf(AuthorisationDeniedError);
  });

  it("filters denied agents and rejects direct access to them", async () => {
    const { store, service } = await setup();
    await store.addGrant({
      id: "deny", workspaceId: "platform", resourceType: "agent", resourceId: "agent-one",
      subjectType: "user", subjectId: "viewer", actions: ["agent:read"], effect: "deny",
      createdBy: "owner", createdAt: timestamp, expiresAt: null
    }, event("seed-deny", "platform"), null);
    const before = (await store.audit.listByOrganisation("org")).filter((entry) => entry.action === "permission:deny").length;
    expect((await service.list("platform", actor("viewer"))).map((agent) => agent.id)).toEqual(["agent-two"]);
    expect((await store.audit.listByOrganisation("org")).filter((entry) => entry.action === "permission:deny")).toHaveLength(before);
    await expect(service.get("platform", "agent-one", actor("viewer"))).rejects.toBeInstanceOf(AuthorisationDeniedError);
    expect((await store.audit.listByOrganisation("org")).filter((entry) => entry.action === "permission:deny")).toHaveLength(before + 1);
    expect((await service.get("platform", "agent-two", actor("viewer"))).id).toBe("agent-two");
  });
});
