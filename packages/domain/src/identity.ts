export const OrganisationStatuses = ["active", "suspended"] as const;
export const OrganisationRoles = ["organisation-owner", "organisation-member"] as const;
export const UserStatuses = ["invited", "active", "suspended", "disabled"] as const;
export const WorkspaceTypes = ["knowledge", "agent"] as const;
export const ConnectorAccessModes = ["managed", "independent"] as const;
export const PublicationPolicies = ["require-independent-reviewer", "allow-owner-self-approval"] as const;
export const WorkspaceStatuses = ["active", "archived"] as const;
export const WorkspaceRoles = ["owner", "editor", "viewer"] as const;
export const MembershipStatuses = ["active", "removed"] as const;
export const ResourceTypes = [
  "artifact", "agent", "skill", "tool", "connector", "knowledge-collection",
  "knowledge-document", "quick-note", "knowledge-source"
] as const;
export const GrantSubjects = ["user", "workspace-role"] as const;
export const GrantEffects = ["allow", "deny"] as const;
export const Permissions = [
  "organisation:workspace:list", "organisation:workspace:create", "organisation:audit:read",
  "organisation:user:read", "organisation:user:manage", "organisation:user:self:update",
  "organisation:connector-policy:manage",
  "organisation:publication-policy:manage",
  "organisation:connector:manage", "organisation:skill:manage",
  "workspace:read", "workspace:update", "workspace:archive",
  "workspace:publication-policy:manage",
  "membership:read", "membership:invite", "membership:update", "membership:remove",
  "artifact:read", "artifact:manage",
  "agent:read", "agent:create", "agent:update", "agent:delete", "agent:execute",
  "knowledge:read", "knowledge:create", "knowledge:update", "knowledge:publish", "knowledge:delete",
  "skill:read", "skill:update", "tool:read", "tool:execute",
  "connector:read", "connector:update", "permission:manage", "audit:read"
] as const;
export const GrantablePermissions = [
  "artifact:read", "artifact:manage",
  "agent:read", "agent:update", "agent:delete", "agent:execute",
  "knowledge:read", "knowledge:update", "knowledge:publish", "knowledge:delete",
  "skill:read", "skill:update", "tool:read", "tool:execute", "connector:read", "connector:update"
] as const;

export type OrganisationStatus = (typeof OrganisationStatuses)[number];
export type OrganisationRole = (typeof OrganisationRoles)[number];
export type UserStatus = (typeof UserStatuses)[number];
export type WorkspaceType = (typeof WorkspaceTypes)[number];
export type ConnectorAccessMode = (typeof ConnectorAccessModes)[number];
export type PublicationPolicy = (typeof PublicationPolicies)[number];
export type WorkspaceStatus = (typeof WorkspaceStatuses)[number];
export type WorkspaceRole = (typeof WorkspaceRoles)[number];
export type MembershipStatus = (typeof MembershipStatuses)[number];
export type ResourceType = (typeof ResourceTypes)[number];
export type GrantSubject = (typeof GrantSubjects)[number];
export type GrantEffect = (typeof GrantEffects)[number];
export type Permission = (typeof Permissions)[number];
export type GrantablePermission = (typeof GrantablePermissions)[number];

const knowledgeResourcePermissions: readonly GrantablePermission[] = [
  "knowledge:read", "knowledge:update", "knowledge:publish", "knowledge:delete"
];
export const ResourcePermissionMap: Readonly<Record<ResourceType, readonly GrantablePermission[]>> = {
  artifact: ["artifact:read", "artifact:manage"],
  agent: ["agent:read", "agent:update", "agent:delete", "agent:execute"],
  skill: ["skill:read", "skill:update"],
  tool: ["tool:read", "tool:execute"],
  connector: ["connector:read", "connector:update"],
  "knowledge-collection": knowledgeResourcePermissions,
  "knowledge-document": knowledgeResourcePermissions,
  "quick-note": knowledgeResourcePermissions,
  "knowledge-source": knowledgeResourcePermissions
};

export interface Organisation {
  id: string;
  name: string;
  slug: string;
  status: OrganisationStatus;
  connectorPolicy: import("./connector-governance").OrganisationConnectorPolicy;
  publicationPolicy: { requireIndependentReview: boolean };
  createdAt: string;
  updatedAt: string;
}

export interface User {
  id: string;
  organisationId: string;
  organisationRole: OrganisationRole;
  email: string;
  displayName: string;
  status: UserStatus;
  mustChangePassword: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

export interface UserCredential {
  userId: string;
  passwordHash: string;
  passwordChangedAt: string;
  credentialVersion: number;
}

export interface Session {
  id: string;
  userId: string;
  secretHash: string;
  csrfSecretHash: string;
  credentialVersion: number;
  createdAt: string;
  expiresAt: string;
  lastActivityAt: string;
  revokedAt: string | null;
}

export interface Workspace {
  id: string;
  organisationId: string;
  name: string;
  description: string;
  type: WorkspaceType;
  connectorAccessMode: ConnectorAccessMode;
  publicationPolicy: PublicationPolicy;
  status: WorkspaceStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceMembership {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  status: MembershipStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResourceGrant {
  id: string;
  workspaceId: string;
  resourceType: ResourceType;
  resourceId: string;
  subjectType: GrantSubject;
  subjectId: string;
  actions: GrantablePermission[];
  effect: GrantEffect;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface AuditEvent {
  id: string;
  organisationId: string;
  workspaceId: string | null;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  outcome: "success" | "failure" | "denied";
  requestId: string;
  timestamp: string;
  metadata: Record<string, string | number | boolean | null>;
}
