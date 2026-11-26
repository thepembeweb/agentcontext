import { describe, expect, it } from "vitest";
import type { AuditEvent, Organisation, ResourceGrant, Workspace, WorkspaceMembership } from "@agentcontext/domain";
import type { AccountRecord } from "@agentcontext/ports";
import { InMemoryPlatformStore } from "./platform-store";

const timestamp = "2026-01-01T00:00:00.000Z";
const organisation: Organisation = {
  id: "org", name: "Organisation", slug: "organisation", status: "active", createdAt: timestamp, updatedAt: timestamp
};
const account = (id: string, invited = false): AccountRecord => ({
  user: {
    id, organisationId: "org", organisationRole: "organisation-member", email: `${id}@example.test`,
    displayName: id, status: invited ? "invited" : "active", mustChangePassword: invited,
    createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
  },
  credential: { userId: id, passwordHash: "synthetic-hash", passwordChangedAt: timestamp, credentialVersion: 1 }
});
const workspace = (id: string, name = id): Workspace => ({
  id, organisationId: "org", name, description: "", type: "agent", status: "active",
  createdBy: "owner", createdAt: timestamp, updatedAt: timestamp
});
const membership = (id: string, workspaceId: string, userId: string, role: WorkspaceMembership["role"]): WorkspaceMembership => ({
  id, workspaceId, userId, role, status: "active", createdBy: "owner", createdAt: timestamp, updatedAt: timestamp
});
const audit = (id: string, workspaceId: string): AuditEvent => ({
  id, organisationId: "org", workspaceId, actorId: "owner", action: "membership:add", resourceType: "membership",
  resourceId: id, outcome: "success", requestId: `request-${id}`, timestamp, metadata: {}
});

async function fixture() {
  const store = new InMemoryPlatformStore();
  await store.seedOrganisation(organisation);
  await store.accounts.create(account("owner"));
  await store.createWorkspace(workspace("workspace"), membership("owner-membership", "workspace", "owner", "owner"), [audit("create", "workspace")], null);
  return store;
}

describe("in-memory platform transactions", () => {
  it("atomically prevents concurrent demotion of all organisation owners", async () => {
    const store = new InMemoryPlatformStore();
    await store.seedOrganisation(organisation);
    const first = account("first");
    const second = account("second");
    first.user.organisationRole = "organisation-owner";
    second.user.organisationRole = "organisation-owner";
    await store.accounts.create(first);
    await store.accounts.create(second);
    const revision = await store.access.current();
    const orgAudit = (id: string) => ({ ...audit(id, "unused"), workspaceId: null });
    const [one, two] = await Promise.all([
      store.updateUser(first.user, { ...first.user, organisationRole: "organisation-member" }, null, true,
        new Date(timestamp), orgAudit("one"), revision),
      store.updateUser(second.user, { ...second.user, organisationRole: "organisation-member" }, null, true,
        new Date(timestamp), orgAudit("two"), revision)
    ]);
    expect([one, two].sort()).toEqual(["stale_authorisation", "updated"]);
    const remaining = one === "updated" ? second.user : first.user;
    expect(await store.updateUser(remaining, { ...remaining, organisationRole: "organisation-member" }, null, true,
      new Date(timestamp), orgAudit("retry"), await store.access.current())).toBe("last_owner");
    expect(await store.audit.listByOrganisation("org")).toHaveLength(1);
  });

  it("enforces case-insensitive workspace uniqueness atomically with initial membership and audit", async () => {
    const store = await fixture();
    const results = await Promise.all([
      store.createWorkspace(workspace("one", "Shared"), membership("one-owner", "one", "owner", "owner"), [audit("one-event", "one")], null),
      store.createWorkspace(workspace("two", "shared"), membership("two-owner", "two", "owner", "owner"), [audit("two-event", "two")], null)
    ]);
    expect([...results].sort()).toEqual(["conflict", "created"]);
    expect(await store.workspaces.listByOrganisation("org")).toHaveLength(2);
    expect(await store.audit.listByOrganisation("org")).toHaveLength(2);
    const losingId = results[0] === "conflict" ? "one" : "two";
    expect(await store.memberships.listByWorkspace(losingId)).toHaveLength(0);
  });

  it("provisions an account, membership and audit together and rolls back on conflict", async () => {
    const store = await fixture();
    const invited = account("invitee", true);
    const member = membership("invitee-membership", "workspace", "invitee", "viewer");
    const results = await Promise.all([
      store.addMember(member, invited, [audit("invite", "workspace")], null),
      store.addMember({ ...member, id: "duplicate" }, invited, [audit("duplicate-event", "workspace")], null)
    ]);
    expect(results.sort()).toEqual(["conflict", "created"]);
    expect(await store.accounts.findById("invitee")).toEqual(invited);
    expect(await store.memberships.listByWorkspace("workspace")).toHaveLength(2);
    expect(await store.audit.listByOrganisation("org")).toHaveLength(2);

    const conflicting = account("other");
    conflicting.user.email = invited.user.email;
    expect(await store.addMember(membership("other-membership", "workspace", "other", "editor"), conflicting, [audit("other-event", "workspace")], null)).toBe("conflict");
    expect(await store.accounts.findById("other")).toBeNull();
    expect(await store.audit.listByOrganisation("org")).toHaveLength(2);
  });

  it("enforces membership uniqueness within each workspace while allowing membership in another", async () => {
    const store = await fixture();
    await store.accounts.create(account("member"));
    await store.createWorkspace(workspace("other"), membership("other-owner", "other", "owner", "owner"),
      [audit("other-create", "other")], null);
    const first = membership("first-member", "workspace", "member", "viewer");
    expect(await store.addMember(first, null, [audit("first-add", "workspace")], null)).toBe("created");
    const outcomes = await Promise.all([
      store.addMember(membership("duplicate-one", "workspace", "member", "editor"), null, [audit("dup-one", "workspace")], null),
      store.addMember(membership("duplicate-two", "workspace", "member", "owner"), null, [audit("dup-two", "workspace")], null)
    ]);
    expect(outcomes).toEqual(["conflict", "conflict"]);
    expect(await store.addMember(membership("second-member", "other", "member", "editor"), null,
      [audit("second-add", "other")], null)).toBe("created");
    expect(await store.memberships.findByWorkspaceAndUser("workspace", "member")).toMatchObject({ id: "first-member", role: "viewer" });
    expect(await store.memberships.findByWorkspaceAndUser("other", "member")).toMatchObject({ id: "second-member", role: "editor" });
    expect(await store.memberships.listByWorkspace("workspace")).toHaveLength(2);
    expect(await store.memberships.listByWorkspace("other")).toHaveLength(2);
  });

  it("does not count an invited owner as an eligible replacement", async () => {
    const store = await fixture();
    await store.addMember(membership("invited-owner", "workspace", "invitee", "owner"), account("invitee", true), [audit("invite", "workspace")], null);
    expect(await store.removeMember("workspace", "owner-membership", new Date(timestamp), audit("remove", "workspace"), null)).toBe("last_owner");
    expect(await store.changeMemberRole("workspace", "owner-membership", "viewer", new Date(timestamp), audit("demote", "workspace"), null)).toBe("last_owner");
    expect(await store.audit.listByOrganisation("org")).toHaveLength(2);
  });

  it("cannot concurrently remove or demote both usable workspace owners", async () => {
    const store = await fixture();
    await store.accounts.create(account("second"));
    await store.addMember(membership("second-owner", "workspace", "second", "owner"), null, [audit("second", "workspace")], null);
    const results = await Promise.all([
      store.removeMember("workspace", "owner-membership", new Date(timestamp), audit("remove", "workspace"), null),
      store.changeMemberRole("workspace", "second-owner", "viewer", new Date(timestamp), audit("demote", "workspace"), null)
    ]);
    expect(results.sort()).toEqual(["last_owner", "updated"]);
    expect((await store.memberships.listByWorkspace("workspace")).filter((item) => item.role === "owner")).toHaveLength(1);
    expect(await store.audit.listByOrganisation("org")).toHaveLength(3);
  });

  it("rejects cross-organisation provisioning and malformed audit without partial writes", async () => {
    const store = await fixture();
    const foreign = account("foreign");
    foreign.user.organisationId = "other-org";
    await expect(store.addMember(membership("foreign-member", "workspace", "foreign", "viewer"), foreign, [audit("foreign", "workspace")], null))
      .rejects.toThrow("Invalid provisioned account");
    await expect(store.addMember(membership("new-member", "workspace", "new", "viewer"), account("new"), [audit("bad", "other-workspace")], null))
      .rejects.toThrow("Invalid or duplicate audit event");
    expect(await store.accounts.findById("foreign")).toBeNull();
    expect(await store.accounts.findById("new")).toBeNull();
    expect(await store.memberships.listByWorkspace("workspace")).toHaveLength(1);
  });

  it("scopes grants, rejects duplicates, and records only successful changes", async () => {
    const store = await fixture();
    const grant: ResourceGrant = {
      id: "grant", workspaceId: "workspace", resourceType: "agent", resourceId: "agent",
      subjectType: "user", subjectId: "owner", actions: ["agent:read"], effect: "deny",
      createdBy: "owner", createdAt: timestamp, expiresAt: null
    };
    const results = await Promise.all([
      store.addGrant(grant, audit("grant-created", "workspace"), null),
      store.addGrant({ ...grant, id: "duplicate" }, audit("grant-duplicate", "workspace"), null)
    ]);
    expect(results.sort()).toEqual(["conflict", "created"]);
    expect(await store.grants.listByWorkspace("workspace")).toEqual([grant]);
    expect(await store.grants.listByWorkspace("other")).toEqual([]);
    expect(await store.removeGrant("other", "grant", audit("wrong-scope", "other"), null)).toBe("not_found");
    expect(await store.removeGrant("workspace", "grant", audit("grant-removed", "workspace"), null)).toBe("updated");
    expect(await store.grants.listByWorkspace("workspace")).toEqual([]);
    expect(await store.audit.listByOrganisation("org")).toHaveLength(3);
  });

  it("uses a workspace snapshot to reject stale updates and prevents writes after archival", async () => {
    const store = await fixture();
    const original = await store.workspaces.findById("workspace");
    expect(original).not.toBeNull();
    if (!original) throw new Error("Missing fixture");
    expect(await store.updateWorkspace({ ...original, name: "Renamed" }, original, audit("rename", "workspace"), null)).toBe("updated");
    expect(await store.updateWorkspace({ ...original, name: "Stale" }, original, audit("stale", "workspace"), null)).toBe("conflict");
    const current = await store.workspaces.findById("workspace");
    if (!current) throw new Error("Missing workspace");
    expect(await store.updateWorkspace({ ...current, status: "archived" }, current, audit("archive", "workspace"), null)).toBe("updated");
    expect(await store.addMember(membership("new-member", "workspace", "new", "viewer"), account("new"), [audit("invite", "workspace")], null)).toBe("archived");
    expect(await store.updateWorkspace({ ...current, name: "Changed" }, current, audit("change-archived", "workspace"), null)).toBe("archived");
    expect(await store.memberships.listByWorkspace("workspace")).toHaveLength(1);
    expect(await store.audit.listByOrganisation("org")).toHaveLength(3);
  });
});
