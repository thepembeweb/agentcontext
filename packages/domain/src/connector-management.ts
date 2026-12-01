import type { AwsRegion } from "./aws-connector";
import type { ConnectorAccessMode } from "./identity";
import { lambdaResource } from "./lambda-tools";

export type GroupMember = { connectorId: string; providerResourceId: string } & (
  { provider: "aws"; kind: "lambda-function"; region: AwsRegion } |
  { provider: "github"; kind: "repository"; region: null } |
  { provider: "jira"; kind: "project"; region: null } |
  { provider: "confluence"; kind: "page" | "page-tree" | "space"; region: null });
export const groupLimits = { groups: 64, members: 64, plans: 64, mappings: 128, choices: 512 } as const;
export const memberKey = (m: GroupMember) => JSON.stringify([m.connectorId, m.provider, m.kind, m.providerResourceId, m.region]);
export const groupUpstreamIdPattern = /^[A-Za-z0-9_.:/-]+$/u;
export function isExactGroupMember(m: GroupMember): boolean {
  if (!m || Object.keys(m).length !== 5 || typeof m.connectorId !== "string" || !m.connectorId.length || m.connectorId.length > 200 ||
      typeof m.providerResourceId !== "string" || m.providerResourceId.length > 200 ||
      !groupUpstreamIdPattern.test(m.providerResourceId) || m.providerResourceId.includes("://")) return false;
  switch (m.provider) {
    case "aws": return m.kind === "lambda-function" && lambdaResource(m.providerResourceId, m.region) !== null;
    case "github": return m.kind === "repository" && m.region === null;
    case "jira": return m.kind === "project" && m.region === null;
    case "confluence": return m.region === null && (m.kind === "page-tree" ? m.providerResourceId.startsWith("tree:") :
      (m.kind === "space" || m.kind === "page") && !m.providerResourceId.startsWith("tree:"));
    default: return false;
  }
}
export function validGroupMembership(members: readonly GroupMember[]): boolean {
  if (!Array.isArray(members) || members.length > groupLimits.members) return false;
  const keys = new Set<string>();
  for (const member of members) {
    if (!isExactGroupMember(member)) return false;
    keys.add(memberKey(member));
  }
  return keys.size === members.length;
}
export interface ResourceGroup {
  id: string; organisationId: string; workspaceId: string; name: string; description: string; revision: number;
  status: "active" | "archived"; createdBy: string; createdAt: string; updatedAt: string; members: GroupMember[];
}
export interface EligibleMember { member: GroupMember; connectorName: string; name: string; capabilities: readonly string[] }
export const migrationBlockers = ["ORGANISATION_POLICY", "MANAGEMENT_AUTHORITY", "UNMAPPED_BINDING", "DESTINATION_UNAVAILABLE",
  "PAUSE_JOBS", "ACTIVE_WORK", "STALE_REVIEW", "SCOPE_LIMIT", "PERSONAL_SCOPE"] as const;
export type MigrationBlocker = typeof migrationBlockers[number];
export interface MigrationMapping { source: GroupMember; destination: GroupMember; capabilities: readonly string[] }
export interface KnowledgeMigrationWrites {
  connectors: import("./knowledge-resources").Connector[]; installations: import("./knowledge-resources").ConnectorInstallation[];
  resources: import("./knowledge-resources").ConnectorResource[]; shares: import("./knowledge-resources").ConnectorWorkspaceShare[];
  sources: import("./knowledge-resources").KnowledgeSource[];
}
export interface MigrationPlan {
  id: string; workspaceId: string; generation: number; revision: number; from: ConnectorAccessMode; to: ConnectorAccessMode;
  status: "blocked" | "ready" | "completed" | "cancelled"; blockers: MigrationBlocker[]; mappings: MigrationMapping[];
  profiles: string[]; sources: string[]; groups: { id: string; name: string; eligibleMembers: number; mappedDestinations: GroupMember[]; mergedMembers: number }[];
  expiresAt: number; auditId: string | null; groupAction: "retain" | "map" | "remove"; pausedJobs: boolean;
}
