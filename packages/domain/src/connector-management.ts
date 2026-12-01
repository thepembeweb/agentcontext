import type { AwsRegion } from "./aws-connector";
import type { ConnectorAccessMode } from "./identity";

export type GroupMember = { connectorId: string; providerResourceId: string } & (
  { provider: "aws"; kind: "lambda-function"; region: AwsRegion } |
  { provider: "github"; kind: "repository"; region: null } |
  { provider: "jira"; kind: "project"; region: null } |
  { provider: "confluence"; kind: "page" | "page-tree" | "space"; region: null });
export const groupLimits = { groups: 64, members: 64, plans: 64, mappings: 128, choices: 512 } as const;
export const memberKey = (m: GroupMember) => JSON.stringify([m.connectorId, m.provider, m.kind, m.providerResourceId, m.region]);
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
  profiles: string[]; sources: string[]; groups: { id: string; name: string; eligibleMembers: number }[];
  expiresAt: number; auditId: string | null; groupAction: "retain" | "map" | "remove"; pausedJobs: boolean;
}
