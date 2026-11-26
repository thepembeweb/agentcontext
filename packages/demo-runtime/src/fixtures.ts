import type { Organisation, ResourceGrant, User, Workspace, WorkspaceMembership, WorkspaceRole, WorkspaceType } from "@agentcontext/domain";

export const demoOrganisationId = "organisation-northstar";
export const demoPassword = "Synthetic-demo-password-2026!";
const timestamp = "2026-01-01T00:00:00.000Z";

export const demoOrganisation: Organisation = {
  id: demoOrganisationId, name: "Northstar Engineering", slug: "northstar-engineering",
  status: "active", createdAt: timestamp, updatedAt: timestamp
};

function user(id: string, displayName: string, options: { owner?: boolean; invited?: boolean; suspended?: boolean } = {}): User {
  return {
    id: `user-${id}`, organisationId: demoOrganisationId,
    organisationRole: options.owner ? "organisation-owner" : "organisation-member",
    email: `${id}@example.test`, displayName, status: options.suspended ? "suspended" : options.invited ? "invited" : "active",
    mustChangePassword: options.invited ?? false, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
  };
}

export const demoUsers: readonly User[] = [
  user("olivia", "Olivia", { owner: true }),
  user("daniel", "Daniel"),
  user("maya", "Maya"),
  user("alex", "Alex"),
  user("sam", "Sam"),
  user("jordan", "Jordan"),
  user("taylor", "Taylor"),
  user("temporary", "Temporary User", { invited: true }),
  user("suspended", "Suspended User", { suspended: true })
];

function workspace(id: string, name: string, type: WorkspaceType, owner: string): Workspace {
  return {
    id, organisationId: demoOrganisationId, name, description: "", type, status: "active",
    createdBy: `user-${owner}`, createdAt: timestamp, updatedAt: timestamp
  };
}

export const demoWorkspaces: readonly Workspace[] = [
  workspace("workspace-platform", "Platform Engineering Agents", "agent", "daniel"),
  workspace("workspace-checkout", "Checkout Knowledge", "knowledge", "maya"),
  workspace("workspace-cloud", "Cloud Operations Agents", "agent", "daniel"),
  workspace("workspace-engineering", "Engineering Knowledge", "knowledge", "maya"),
  workspace("workspace-restricted", "Restricted Security Agents", "agent", "daniel")
];

function membership(workspaceId: string, userId: string, role: WorkspaceRole, creator: string): WorkspaceMembership {
  return {
    id: `membership-${workspaceId}-${userId}`, workspaceId, userId: `user-${userId}`, role, status: "active",
    createdBy: `user-${creator}`, createdAt: timestamp, updatedAt: timestamp
  };
}

export const demoMemberships: readonly WorkspaceMembership[] = [
  membership("workspace-platform", "daniel", "owner", "daniel"),
  membership("workspace-platform", "alex", "editor", "daniel"),
  membership("workspace-platform", "jordan", "viewer", "daniel"),
  membership("workspace-platform", "taylor", "viewer", "daniel"),
  membership("workspace-platform", "temporary", "viewer", "daniel"),
  membership("workspace-checkout", "maya", "owner", "maya"),
  membership("workspace-checkout", "sam", "editor", "maya"),
  membership("workspace-checkout", "jordan", "viewer", "maya"),
  membership("workspace-cloud", "daniel", "owner", "daniel"),
  membership("workspace-cloud", "alex", "viewer", "daniel"),
  membership("workspace-engineering", "maya", "owner", "maya"),
  membership("workspace-engineering", "sam", "editor", "maya"),
  membership("workspace-restricted", "daniel", "owner", "daniel")
];

export const demoGrants: readonly ResourceGrant[] = [{
  id: "grant-taylor-deny", workspaceId: "workspace-platform", resourceType: "agent",
  resourceId: "agent-lambda-investigator", subjectType: "user", subjectId: "user-taylor",
  actions: ["agent:read"], effect: "deny", createdBy: "user-daniel", createdAt: timestamp, expiresAt: null
}];
