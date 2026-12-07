import type {
  DocumentRevision, KnowledgeCollection, KnowledgeDocument, QuickNote, Organisation, ResourceGrant, User, Workspace,
  WorkspaceMembership, WorkspaceRole, WorkspaceType
} from "@agentcontext/domain";

export const demoOrganisationId = "organisation-northstar";
export const demoPassword = "Synthetic-demo-password-2026!";
const timestamp = "2026-01-01T00:00:00.000Z";

export const demoOrganisation: Organisation = {
  id: demoOrganisationId, name: "Northstar Engineering", slug: "northstar-engineering",
  status: "active", connectorPolicy: { allowIndependentConnectors: true }, publicationPolicy: { requireIndependentReview: false }, createdAt: timestamp, updatedAt: timestamp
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

function workspace(id: string, name: string, type: WorkspaceType, owner: string, connectorAccessMode: Workspace["connectorAccessMode"] = "managed"): Workspace {
  return {
    id, organisationId: demoOrganisationId, name, description: "", type, connectorAccessMode,
    publicationPolicy: connectorAccessMode === "managed" ? "require-independent-reviewer" : "allow-owner-self-approval", status: "active",
    createdBy: `user-${owner}`, createdAt: timestamp, updatedAt: timestamp
  };
}

export const demoWorkspaces: readonly Workspace[] = [
  workspace("workspace-platform", "Platform Engineering Agents", "agent", "daniel"),
  workspace("workspace-checkout", "Checkout Knowledge", "knowledge", "maya", "independent"),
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

export const demoKnowledgeCollections: readonly KnowledgeCollection[] = [{
  id: "collection-checkout", organisationId: demoOrganisationId, workspaceId: "workspace-checkout",
  name: "Checkout Architecture", description: "Synthetic checkout architecture drafts.", tags: ["checkout"],
  status: "active", reviewIntervalDays: null, createdBy: "user-maya", createdAt: timestamp, updatedAt: timestamp
}];

export const demoKnowledgeDrafts: readonly { document: KnowledgeDocument; revision: DocumentRevision }[] = [{
  document: {
    id: "document-checkout-architecture", organisationId: demoOrganisationId, workspaceId: "workspace-checkout",
    collectionId: "collection-checkout", title: "Checkout Architecture", slug: "checkout-architecture",
    description: "An incomplete synthetic architecture draft.", tags: ["checkout"], status: "draft",
    currentDraftRevisionId: "revision-checkout-1", publishedRevisionId: null, searchableRevisionId: null,
    sourceNote: null, refinerySource: null,
    createdBy: "user-maya", createdAt: timestamp, updatedAt: timestamp, archivedAt: null
  },
  revision: {
    id: "revision-checkout-1", documentId: "document-checkout-architecture", workspaceId: "workspace-checkout",
    revisionNumber: 1, parentRevisionId: null, markdown: "# Checkout architecture\n\nCheckout publishes order events to SQS.\n",
    contentHash: "940b972b5a9616e0805cbe24621e17ba6e95826fdf79cca5a39b076175eb6acd",
    changeSummary: "Synthetic draft", provenance: [], createdBy: "user-maya", createdAt: timestamp
  }
}];

export const demoQuickNotes: readonly QuickNote[] = [
  {
    id: "note-checkout-retries", workspaceId: "workspace-checkout", title: "Investigate duplicate events",
    content: "Checkout retries may be causing duplicate events. This observation is unverified.",
    tags: ["checkout", "retries"], createdBy: "user-maya", createdAt: timestamp, updatedAt: timestamp, status: "active", version: 1
  },
  {
    id: "note-visibility-timeout", workspaceId: "workspace-checkout", title: "Ask about queue visibility",
    content: "Ask the platform team why the visibility timeout is 180 seconds.",
    tags: ["checkout", "question"], createdBy: "user-sam", createdAt: timestamp, updatedAt: timestamp, status: "active", version: 1
  }
];

export const qaOwner: User = { ...user("olivia", "QA Owner", { owner: true }), email: "qa-owner@example.test" };
export const qaUsers = [
  user("sarah", "Sarah"), user("james", "James"), user("priya", "Priya"), user("thomas", "Thomas"), user("emma", "Emma")
] as const;

export const qaWorkspaces = [
  workspace("workspace-qa-repository", "Repository Intelligence", "agent", "priya", "independent"),
  workspace("workspace-qa-business-operations", "Business Operations", "agent", "daniel"),
  workspace("workspace-qa-business-knowledge", "Business Knowledge", "knowledge", "maya"),
  workspace("workspace-qa-empty-agent", "Empty Agent Workspace", "agent", "daniel"),
  workspace("workspace-qa-empty-knowledge", "Empty Knowledge Workspace", "knowledge", "maya")
] as const;

export const qaMemberships = [
  ...qaWorkspaces.map(ws => membership(ws.id, ws.createdBy.slice(5), "owner", ws.createdBy.slice(5))),
  membership("workspace-platform", "sarah", "owner", "daniel"),
  membership("workspace-platform", "james", "viewer", "daniel"),
  membership("workspace-platform", "thomas", "editor", "daniel")
];

export const qaGrants: readonly ResourceGrant[] = [
  { ...demoGrants[0]!, id: "grant-qa-james-execute", subjectId: "user-james", actions: ["agent:execute"], effect: "allow" },
  { ...demoGrants[0]!, id: "grant-qa-thomas-allow", subjectId: "user-thomas", actions: ["agent:read", "agent:execute"], effect: "allow" },
  { ...demoGrants[0]!, id: "grant-qa-thomas-deny", subjectId: "user-thomas", actions: ["agent:read", "agent:execute", "agent:update"] }
];
