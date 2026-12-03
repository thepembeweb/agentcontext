import {
  Permissions, ResourcePermissionMap,
  type Organisation, type Permission, type ResourceGrant, type ResourceType,
  type User, type Workspace, type WorkspaceMembership, type WorkspaceRole
} from "@agentcontext/domain";

export const rolePermissions: Readonly<Record<WorkspaceRole, readonly Permission[]>> = {
  owner: Permissions.filter((permission) => !permission.startsWith("organisation:")),
  editor: [
    "workspace:read", "artifact:read", "artifact:manage", "agent:read", "agent:create", "agent:update", "agent:execute",
    "knowledge:read", "knowledge:create", "knowledge:update",
    "skill:read", "skill:update", "tool:read", "tool:execute", "connector:read"
  ],
  viewer: ["workspace:read", "artifact:read", "agent:read", "knowledge:read", "skill:read", "tool:read", "connector:read"]
};

export type PermissionScope = "organisation-administration" | "workspace-administration" | "workspace-resource";

export const permissionScopes: Readonly<Record<Permission, PermissionScope>> = {
  "organisation:workspace:list": "organisation-administration",
  "organisation:workspace:create": "organisation-administration",
  "organisation:audit:read": "organisation-administration",
  "organisation:user:read": "organisation-administration",
  "organisation:user:manage": "organisation-administration",
  "organisation:user:self:update": "organisation-administration",
  "organisation:connector-policy:manage": "organisation-administration",
  "organisation:publication-policy:manage": "organisation-administration",
  "organisation:skill:manage": "organisation-administration",
  "organisation:connector:manage": "organisation-administration",
  "workspace:read": "workspace-administration",
  "workspace:update": "workspace-administration",
  "workspace:archive": "workspace-administration",
  "workspace:publication-policy:manage": "workspace-resource",
  "membership:read": "workspace-administration",
  "membership:invite": "workspace-administration",
  "membership:update": "workspace-administration",
  "membership:remove": "workspace-administration",
  "permission:manage": "workspace-resource",
  "audit:read": "workspace-administration",
  "artifact:read": "workspace-resource",
  "artifact:manage": "workspace-resource",
  "agent:read": "workspace-resource",
  "agent:create": "workspace-resource",
  "agent:update": "workspace-resource",
  "agent:delete": "workspace-resource",
  "agent:execute": "workspace-resource",
  "knowledge:read": "workspace-resource",
  "knowledge:create": "workspace-resource",
  "knowledge:update": "workspace-resource",
  "knowledge:publish": "workspace-resource",
  "knowledge:delete": "workspace-resource",
  "skill:read": "workspace-resource",
  "skill:update": "workspace-resource",
  "tool:read": "workspace-resource",
  "tool:execute": "workspace-resource",
  "connector:read": "workspace-resource",
  "connector:update": "workspace-resource"
};

const organisationOwnerWorkspaceActions: readonly Permission[] = [
  "workspace:read", "workspace:update", "workspace:archive",
  "membership:read", "membership:invite", "membership:update", "membership:remove"
];

export interface PermissionContext {
  user: User;
  organisation: Organisation;
  workspace: Workspace;
  membership: WorkspaceMembership | null;
  action: Permission;
  resource?: { id: string; workspaceId: string; type: ResourceType };
  parentResource?: { id: string; workspaceId: string; type: "knowledge-collection" };
  sourceResource?: { id: string; workspaceId: string; type: "quick-note" | "knowledge-source" };
  grants: readonly ResourceGrant[];
  now: Date;
}

export interface PermissionDecision {
  allowed: boolean;
  reasonCode: string;
  policyVersion: "m1-v1";
}

function decision(allowed: boolean, reasonCode: string): PermissionDecision {
  return { allowed, reasonCode, policyVersion: "m1-v1" };
}

export function evaluateOrganisationPermission(user: User, organisation: Organisation, action: Permission): PermissionDecision {
  if (user.status !== "active" || organisation.status !== "active") return decision(false, "INACTIVE_IDENTITY");
  if (user.mustChangePassword) return decision(false, "PASSWORD_CHANGE_REQUIRED");
  if (user.organisationId !== organisation.id) return decision(false, "ORGANISATION_MISMATCH");
  if (permissionScopes[action] !== "organisation-administration") return decision(false, "WRONG_PERMISSION_SCOPE");
  if (action === "organisation:user:self:update") return decision(true, "SELF_PROFILE_ALLOW");
  if (user.organisationRole === "organisation-owner") return decision(true, "ORGANISATION_OWNER_ALLOW");
  return decision(false, "DEFAULT_DENY");
}

export function evaluatePermission(context: PermissionContext): PermissionDecision {
  const prerequisite = evaluateWorkspacePrerequisites(context);
  if (!prerequisite.allowed || prerequisite.reasonCode === "ORGANISATION_OWNER_ADMIN") return prerequisite;
  const { membership, action, now } = context;
  if (!membership) return decision(false, "NOT_A_MEMBER");
  const matchingGrants = matchingResourceGrants(context);
  if (matchingGrants.some((grant) => grant.expiresAt !== null && !Number.isFinite(Date.parse(grant.expiresAt)))) {
    return decision(false, "INVALID_GRANT");
  }
  const activeGrants = matchingGrants.filter((grant) =>
    grant.expiresAt === null || Date.parse(grant.expiresAt) > now.getTime()
  );
  if (activeGrants.some((grant) => grant.effect === "deny")) return decision(false, "EXPLICIT_DENY");
  if (rolePermissions[membership.role]?.includes(action)) return decision(true, "ROLE_ALLOW");
  if (activeGrants.some((grant) => grant.effect === "allow")) return decision(true, "EXPLICIT_ALLOW");
  return decision(false, "DEFAULT_DENY");
}

function matchingResourceGrants(context: PermissionContext): readonly ResourceGrant[] {
  const { user, workspace, membership, action, resource, parentResource, grants } = context;
  if (!resource || !membership) return [];
  const resources = [resource, parentResource].filter((item) => item !== undefined);
  return grants.filter((grant) =>
    grant.workspaceId === workspace.id &&
    resources.some((item) => grant.resourceId === item.id && grant.resourceType === item.type) &&
    grant.actions.some((grantAction) => grantAction === action) &&
    ((grant.subjectType === "user" && grant.subjectId === user.id) ||
      (grant.subjectType === "workspace-role" && grant.subjectId === membership.role))
  );
}

/** A role allow has no grant deadline; multiple allows remain valid through the latest expiry. */
export function evaluatePermissionForWrite(context: PermissionContext): { decision: PermissionDecision; validUntil: number | null } {
  const result = evaluatePermission(context);
  if (!result.allowed || result.reasonCode !== "EXPLICIT_ALLOW") return { decision: result, validUntil: null };
  const grants = matchingResourceGrants(context).filter((grant) =>
    grant.effect === "allow" && (grant.expiresAt === null || Date.parse(grant.expiresAt) > context.now.getTime()));
  if (grants.some((grant) => grant.expiresAt === null)) return { decision: result, validUntil: null };
  return { decision: result, validUntil: grants.reduce((latest, grant) => Math.max(latest, Date.parse(grant.expiresAt!)), -Infinity) };
}

type PermissionResources = Pick<PermissionContext, "resource" | "parentResource" | "sourceResource">;

function sourceMatches(workspaceId: string, { resource, sourceResource }: PermissionResources) {
  return !sourceResource || (resource?.type === "knowledge-document" &&
    ["quick-note", "knowledge-source"].includes(sourceResource.type) &&
    sourceResource.workspaceId === workspaceId && !!sourceResource.id);
}

function primaryMatches(workspaceId: string, action: Permission, { resource, parentResource }: PermissionResources) {
  if (resource && (resource.workspaceId !== workspaceId ||
      !ResourcePermissionMap[resource.type]?.some(permission => permission === action))) return false;
  if (resource?.type !== "knowledge-document") return !parentResource;
  return parentResource?.type === "knowledge-collection" && parentResource.workspaceId === workspaceId && !!parentResource.id;
}

/** Structural compatibility only. The resource owner resolves actual ancestry and entitlement. */
export function permissionScopeMatches(workspaceId: string, action: Permission, scope: PermissionResources) {
  return primaryMatches(workspaceId, action, scope) && sourceMatches(workspaceId, scope);
}

export function evaluateScopedPermission(context: PermissionContext): { decision: PermissionDecision; validUntil: number | null } {
  const { sourceResource, ...base } = context;
  if (!sourceMatches(context.workspace.id, context)) {
    return { decision: decision(false, "RESOURCE_SCOPE_MISMATCH"), validUntil: null };
  }
  const result = evaluatePermissionForWrite(base);
  if (!result.decision.allowed || !sourceResource) return result;
  const { parentResource: _parent, resource: _resource, ...sourceContext } = base;
  const source = evaluatePermissionForWrite({ ...sourceContext, action: "knowledge:read", resource: sourceResource });
  if (!source.decision.allowed) return source;
  const deadlines = [result.validUntil, source.validUntil].filter((value): value is number => value !== null);
  return { decision: result.decision, validUntil: deadlines.length ? Math.min(...deadlines) : null };
}

export function evaluateWorkspacePrerequisites(context: PermissionContext): PermissionDecision {
  const { user, organisation, workspace, membership, action, resource, now } = context;
  if (user.status !== "active" || organisation.status !== "active") return decision(false, "INACTIVE_IDENTITY");
  if (user.mustChangePassword) return decision(false, "PASSWORD_CHANGE_REQUIRED");
  if (user.organisationId !== organisation.id || workspace.organisationId !== organisation.id) {
    return decision(false, "ORGANISATION_MISMATCH");
  }
  if (permissionScopes[action] === "organisation-administration") return decision(false, "WRONG_PERMISSION_SCOPE");
  if (workspace.status === "archived" && !action.endsWith(":read")) return decision(false, "WORKSPACE_ARCHIVED");
  if (!primaryMatches(workspace.id, action, context)) {
    return decision(false, "RESOURCE_SCOPE_MISMATCH");
  }
  if (!Number.isFinite(now.getTime())) return decision(false, "INVALID_CLOCK");
  if (user.organisationRole === "organisation-owner" && organisationOwnerWorkspaceActions.includes(action) && !resource) {
    return decision(true, "ORGANISATION_OWNER_ADMIN");
  }
  if (!membership || membership.status !== "active" ||
      membership.userId !== user.id || membership.workspaceId !== workspace.id) {
    return decision(false, "NOT_A_MEMBER");
  }
  if (((action.startsWith("agent:") || action.startsWith("artifact:")) && workspace.type !== "agent") ||
      (action.startsWith("knowledge:") && workspace.type !== "knowledge")) {
    return decision(false, "WRONG_WORKSPACE_TYPE");
  }

  return decision(true, "MEMBERSHIP_ALLOW");
}
