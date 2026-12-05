import { awsLambdaId, awsSetupRegions } from "./aws-connector";
import type { ConnectorAccessMode } from "./identity";

export type GroupMember = { connectorId: string; providerResourceId: string } & (
  { provider: "aws"; kind: "lambda-function"; region: typeof awsSetupRegions[number] } |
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
    case "aws": {
      const match = /^arn:aws:lambda:[a-z0-9-]+:([0-9]{12}):function:([A-Za-z0-9_-]{1,64})$/u.exec(m.providerResourceId);
      return m.kind === "lambda-function" && awsSetupRegions.includes(m.region) && !!match &&
        m.providerResourceId === awsLambdaId(match[1]!,m.region,match[2]!);
    }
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
/** M5.9 group review and commit share the same stable, exact-destination de-duplication. */
export function mappedGroup(group: ResourceGroup, replacements: ReadonlyMap<string,GroupMember>, action: MigrationPlan["groupAction"]) {
  const targets = group.members.flatMap(member => replacements.get(memberKey(member)) ?? []);
  if (!targets.length) return null;
  const transformed = group.members.flatMap(member => {
    const destination = replacements.get(memberKey(member));
    if (!destination || action === "retain") return [member];
    return action === "map" ? [destination] : [];
  });
  const members = [...new Map(transformed.map(member => [memberKey(member),member])).values()];
  const mapped = new Set(targets.map(memberKey));
  return { members, summary: { id: group.id, name: group.name, eligibleMembers: targets.length,
    mergedMembers: transformed.length - members.length, mappedDestinations: action === "map" ? members.filter(m => mapped.has(memberKey(m))) : [] } };
}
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
