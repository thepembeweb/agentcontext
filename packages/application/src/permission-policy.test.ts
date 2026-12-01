import { describe, expect, it } from "vitest";
import {
  Permissions,
  type Organisation, type ResourceGrant, type User, type Workspace, type WorkspaceMembership
} from "@agentcontext/domain";
import { evaluateOrganisationPermission, evaluatePermission, evaluatePermissionForWrite, type PermissionContext } from "./permission-policy";

const time = "2026-01-01T00:00:00.000Z";
const organisation: Organisation = { id: "org", name: "Example", slug: "example", status: "active", connectorPolicy: { allowIndependentConnectors: true }, publicationPolicy: { requireIndependentReview: false }, createdAt: time, updatedAt: time };
const user: User = {
  id: "user", organisationId: "org", organisationRole: "organisation-member", email: "user@example.test",
  displayName: "User", status: "active", mustChangePassword: false, createdAt: time, updatedAt: time, lastLoginAt: null
};
const workspace: Workspace = {
  id: "workspace", organisationId: "org", name: "Agents", description: "", type: "agent",
  connectorAccessMode: "managed", publicationPolicy: "require-independent-reviewer", status: "active", createdBy: "user", createdAt: time, updatedAt: time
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
    "workspace:read", "artifact:read", "artifact:manage", "agent:read", "agent:create", "agent:update", "agent:execute",
    "knowledge:read", "knowledge:create", "knowledge:update",
    "skill:read", "skill:update", "tool:read", "tool:execute", "connector:read"
  ];
  const viewer = ["workspace:read", "artifact:read", "agent:read", "knowledge:read", "skill:read", "tool:read", "connector:read"];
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

  it("inherits collection grants for documents and applies denies at either scope", () => {
    const document = {
      ...context, workspace: { ...workspace, type: "knowledge" as const }, action: "knowledge:read" as const,
      resource: { id: "document", workspaceId: "workspace", type: "knowledge-document" as const },
      parentResource: { id: "collection", workspaceId: "workspace", type: "knowledge-collection" as const }
    };
    const collectionDeny: ResourceGrant = {
      ...grant, resourceType: "knowledge-collection", resourceId: "collection", actions: ["knowledge:read"]
    };
    const documentAllow: ResourceGrant = {
      ...collectionDeny, id: "document-allow", resourceType: "knowledge-document", resourceId: "document", effect: "allow"
    };
    expect(evaluatePermission({ ...document, grants: [collectionDeny, documentAllow] }).reasonCode).toBe("EXPLICIT_DENY");
    const collectionAllow = { ...collectionDeny, effect: "allow" as const, actions: ["knowledge:update" as const] };
    expect(evaluatePermission({ ...document, action: "knowledge:update", grants: [collectionAllow] }).reasonCode).toBe("EXPLICIT_ALLOW");
    const documentDeny = { ...documentAllow, effect: "deny" as const };
    expect(evaluatePermission({ ...document, grants: [{ ...collectionDeny, effect: "allow" }, documentDeny] }).reasonCode).toBe("EXPLICIT_DENY");
    expect(evaluatePermission({ ...document, grants: [{ ...collectionDeny, resourceId: "other" }] }).allowed).toBe(true);
    expect(evaluatePermission({ ...document, grants: [{ ...collectionDeny, expiresAt: "invalid" }] }).reasonCode).toBe("INVALID_GRANT");
  });

  it("fails closed for missing or invalid document collection scope and still requires membership", () => {
    const document = {
      ...context, workspace: { ...workspace, type: "knowledge" as const }, action: "knowledge:read" as const,
      resource: { id: "document", workspaceId: "workspace", type: "knowledge-document" as const }
    };
    const parentResource = { id: "collection", workspaceId: "workspace", type: "knowledge-collection" as const };
    expect(evaluatePermission(document).reasonCode).toBe("RESOURCE_SCOPE_MISMATCH");
    expect(evaluatePermission({ ...document, parentResource: { ...parentResource, workspaceId: "other" } }).allowed).toBe(false);
    expect(evaluatePermission({ ...document, parentResource, membership: null }).reasonCode).toBe("NOT_A_MEMBER");
    expect(evaluatePermission({ ...context, parentResource }).reasonCode).toBe("RESOURCE_SCOPE_MISMATCH");
  });

  it("ignores expired grants and fails closed on malformed expiration", () => {
    expect(evaluatePermission({ ...context, grants: [{ ...grant, expiresAt: time }] }).allowed).toBe(true);
    expect(evaluatePermission({ ...context, grants: [{ ...grant, expiresAt: "invalid" }] }).reasonCode).toBe("INVALID_GRANT");
  });

  it("uses the last effective allow expiry, but no deadline when role or unbounded access suffices", () => {
    const first = { ...grant, effect: "allow" as const, actions: ["agent:update" as const], expiresAt: "2026-01-01T00:00:01.000Z" };
    const second = { ...first, id: "second", expiresAt: "2026-01-01T00:00:02.000Z" };
    const update = { ...context, action: "agent:update" as const, grants: [first, second] };
    expect(evaluatePermissionForWrite(update)).toMatchObject({
      decision: { reasonCode: "EXPLICIT_ALLOW" }, validUntil: Date.parse(second.expiresAt)
    });
    expect(evaluatePermissionForWrite({ ...update, grants: [first, { ...second, expiresAt: null }] }).validUntil).toBeNull();
    expect(evaluatePermissionForWrite({ ...update, membership: { ...membership, role: "editor" } })).toMatchObject({
      decision: { reasonCode: "ROLE_ALLOW" }, validUntil: null
    });
    expect(evaluatePermissionForWrite({ ...update, grants: [first, { ...second, effect: "deny" }] }).decision.reasonCode).toBe("EXPLICIT_DENY");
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
