import { describe, expect, it } from "vitest";
import {
  Permissions,
  type Organisation, type ResourceGrant, type User, type Workspace, type WorkspaceMembership
} from "@agentcontext/domain";
import { evaluateOrganisationPermission, evaluatePermission, type PermissionContext } from "./permission-policy";

const time = "2026-01-01T00:00:00.000Z";
const organisation: Organisation = { id: "org", name: "Example", slug: "example", status: "active", createdAt: time, updatedAt: time };
const user: User = {
  id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
  displayName: "User", status: "active", mustChangePassword: false, createdAt: time, updatedAt: time, lastLoginAt: null
};
const workspace: Workspace = {
  id: "workspace", organisationId: "org", name: "Agents", description: "", type: "agent",
  status: "active", createdBy: "user", createdAt: time, updatedAt: time
};
const membership: WorkspaceMembership = {
  id: "membership", workspaceId: "workspace", userId: "user", role: "viewer",
  status: "active", createdBy: "user", createdAt: time, updatedAt: time
};
const context: PermissionContext = {
  organisation, user, workspace, membership, action: "agent:read",
  resource: { id: "agent", workspaceId: "workspace", type: "agent" }, grants: [], now: new Date(time)
};
const grant: ResourceGrant = {
  id: "grant", workspaceId: "workspace", resourceType: "agent", resourceId: "agent",
  subjectType: "user", subjectId: "user", actions: ["agent:read"], effect: "deny",
  createdBy: "owner", createdAt: time, expiresAt: null
};

describe("workspace permission policy", () => {
  const editor = [
    "workspace:read", "agent:read", "agent:create", "agent:update", "agent:execute",
    "knowledge:read", "knowledge:create", "knowledge:update",
    "skill:read", "skill:update", "tool:read", "tool:execute", "connector:read"
  ];
  const viewer = ["workspace:read", "agent:read", "knowledge:read", "skill:read", "tool:read", "connector:read"];
  it.each(Permissions)("evaluates %s for each workspace role", (action) => {
    const ws = { ...workspace, type: action.startsWith("knowledge:") ? "knowledge" as const : "agent" as const };
    const { resource: _resource, ...workspaceContext } = context;
    for (const [role, expected] of [["owner", !action.startsWith("organisation:")], ["editor", editor.includes(action)], ["viewer", viewer.includes(action)]] as const) {
      expect(evaluatePermission({ ...workspaceContext, workspace: ws, membership: { ...membership, role }, action }).allowed)
        .toBe(expected);
    }
  });

  it("applies explicit deny before roles and allows", () => {
    const allow = { ...grant, id: "allow", effect: "allow" as const };
    expect(evaluatePermission({ ...context, grants: [allow, grant] })).toMatchObject({ allowed: false, reasonCode: "EXPLICIT_DENY" });
    expect(evaluatePermission({ ...context, membership: { ...membership, role: "owner" }, grants: [grant] }).allowed).toBe(false);
  });

  it("permits matching resource allows without granting unrelated resources", () => {
    const allow = { ...grant, effect: "allow" as const, actions: ["agent:update" as const] };
    expect(evaluatePermission({ ...context, action: "agent:update", grants: [allow] }).reasonCode).toBe("EXPLICIT_ALLOW");
    expect(evaluatePermission({ ...context, action: "agent:update", grants: [{ ...allow, resourceId: "other" }] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, action: "agent:update", grants: [{ ...allow, subjectType: "workspace-role", subjectId: "viewer" }] }).allowed).toBe(true);
  });

  it("ignores expired grants and fails closed on malformed expiration", () => {
    expect(evaluatePermission({ ...context, grants: [{ ...grant, expiresAt: time }] }).allowed).toBe(true);
    expect(evaluatePermission({ ...context, grants: [{ ...grant, expiresAt: "invalid" }] }).reasonCode).toBe("INVALID_GRANT");
  });

  it("does not allow grants to bypass identity, membership or resource scope", () => {
    const allow = { ...grant, effect: "allow" as const };
    expect(evaluatePermission({ ...context, user: { ...user, status: "suspended" }, grants: [allow] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, user: { ...user, mustChangePassword: true }, grants: [allow] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, membership: null, grants: [allow] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, membership: { ...membership, userId: "another" }, grants: [allow] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, user: { ...user, organisationId: "other" }, grants: [allow] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, resource: { id: "agent", workspaceId: "other", type: "agent" }, grants: [allow] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, workspace: { ...workspace, type: "knowledge" }, grants: [allow] }).allowed).toBe(false);
  });

  it("permits archived reads but denies mutations", () => {
    const archived = { ...workspace, status: "archived" as const };
    expect(evaluatePermission({ ...context, workspace: archived }).allowed).toBe(true);
    expect(evaluatePermission({ ...context, workspace: archived, action: "agent:update", membership: { ...membership, role: "owner" } }).allowed).toBe(false);
  });

  it("allows non-member organisation owners only the explicit workspace administration actions", () => {
    const owner = { ...user, organisationRole: "organisation-owner" as const };
    const { resource: _resource, ...workspaceContext } = context;
    for (const action of ["workspace:read", "workspace:update", "workspace:archive",
      "membership:read", "membership:invite", "membership:update", "membership:remove"] as const) {
      expect(evaluatePermission({ ...workspaceContext, user: owner, membership: null, action }).reasonCode)
        .toBe("ORGANISATION_OWNER_ADMIN");
    }
    for (const action of ["permission:manage", "agent:read", "agent:execute", "audit:read"] as const) {
      expect(evaluatePermission({ ...workspaceContext, user: owner, membership: null, action }).allowed).toBe(false);
    }
    expect(evaluatePermission({ ...workspaceContext, user: owner, membership: null,
      workspace: { ...workspace, type: "knowledge" }, action: "knowledge:read" }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, user: owner, membership: null, grants: [{ ...grant, effect: "allow" }] }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, user: owner, membership, grants: [] }).allowed).toBe(true);
    expect(evaluatePermission({ ...workspaceContext, user: owner, membership, action: "agent:create" }).allowed).toBe(false);
    expect(evaluatePermission({ ...context, user: owner, membership, grants: [grant] }).reasonCode).toBe("EXPLICIT_DENY");
  });

  it("limits organisation authority to active identities in the same organisation", () => {
    const owner = { ...user, organisationRole: "organisation-owner" as const };
    const { resource: _resource, ...workspaceContext } = context;
    expect(evaluateOrganisationPermission(owner, organisation, "organisation:workspace:list").allowed).toBe(true);
    expect(evaluateOrganisationPermission(owner, organisation, "organisation:workspace:create").allowed).toBe(true);
    expect(evaluateOrganisationPermission(user, organisation, "organisation:workspace:list").allowed).toBe(false);
    expect(evaluateOrganisationPermission(owner, { ...organisation, id: "other" }, "organisation:workspace:list").allowed).toBe(false);
    expect(evaluatePermission({ ...workspaceContext, user: { ...owner, status: "suspended" }, membership: null, action: "membership:invite" }).allowed).toBe(false);
    expect(evaluatePermission({ ...workspaceContext, user: owner, membership: null, workspace: { ...workspace, organisationId: "other" }, action: "membership:invite" }).allowed).toBe(false);
  });
});
