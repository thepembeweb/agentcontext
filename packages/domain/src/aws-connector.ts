import type { Connector, ConnectorWorkspaceShare } from "./knowledge-resources";

export const awsRegions = ["eu-west-1", "us-east-1", "us-west-2"] as const;
export const awsSetupRegions = ["af-south-1", ...awsRegions] as const;
export const awsReadCapabilities = ["lambda:inventory", "lambda:configuration", "cloudwatch:metrics", "cloudwatch:logs"] as const;
export const awsAccessProfile = "lambda-cloudwatch-readonly-v1" as const;
export const awsStates = ["pending_setup", "verifying", "connected", "insufficient_permissions", "disconnected", "disabled"] as const;
export const awsProbeOutcomes = ["verified", "unavailable", "insufficient_permissions", "retryable", "unsupported", "unverified"] as const;
export const awsVerificationReasons = ["VERIFIED", "WRONG_ACCOUNT", "WRONG_ROLE", "EXTERNAL_ID_MISMATCH", "WRONG_OWNER",
  "UNSUPPORTED_PARTITION", "WRONG_PROFILE", "UNSUPPORTED_REGION", "INSUFFICIENT_PERMISSIONS", "UNAVAILABLE",
  "UNSUPPORTED_CAPABILITY", "UNVERIFIED", "PROPAGATION_DELAY", "VERIFICATION_TIMEOUT", "EXPIRED", "DISCONNECTED", "INVALID_RESPONSE"] as const;
export type AwsRegion = typeof awsRegions[number];
export type AwsCapability = typeof awsReadCapabilities[number];
export type AwsStatus = typeof awsStates[number];
export type AwsReason = typeof awsVerificationReasons[number];
export type AwsAuth = "managed-role" | "workspace-role" | "temporary-session";
export interface AwsSettings {
  name: string;
  accountId: string;
  partition: "aws";
  accessProfile: typeof awsAccessProfile;
  enabledRegions: readonly AwsRegion[];
}
export type AwsOperation = { operation: "verify" | "disable" | "reactivate" | "disconnect"; expectedRevision: number } |
  { operation: "configure"; expectedRevision: number; settings: Pick<AwsSettings, "name" | "enabledRegions"> };
export type AwsShareChange = { workspaceId: string; expectedRevision: number } & (
  { status: "revoked" } | { status: "active"; resources: readonly AwsResourceScope[] });
export interface AwsResourceScope {
  providerResourceId: string;
  region: AwsRegion;
  capabilities: readonly AwsCapability[];
}
export interface AwsResource extends AwsResourceScope {
  connectorId: string;
  accountId: string;
  provider: "aws";
  kind: "lambda-function";
  name: string;
  inventoryRevision: number;
}
export interface AwsProbe {
  capability: AwsCapability;
  region: AwsRegion;
  outcome: typeof awsProbeOutcomes[number];
  reason: AwsReason;
  verifiedAt: string;
  configurationRevision: number;
}
export interface AwsShare extends Pick<ConnectorWorkspaceShare, "id" | "organisationId" | "workspaceId" | "connectorId" | "revision" | "status"> {
  resources: readonly AwsResourceScope[];
  grantedBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface AwsConfiguration extends AwsSettings {
  id: string;
  ownership: Connector["ownership"];
  authentication: AwsAuth;
  expectedRoleArn: string | null;
  externalId: string | null;
  stackName: string | null;
  stackRegion: AwsRegion | null;
  templateVersion: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  status: AwsStatus;
  configurationRevision: number;
  accessRevision: number;
  lastVerifiedAt: string | null;
  verificationReason: AwsReason | null;
  probes: readonly AwsProbe[];
  sessionExpiresAt: number | null;
  inventory: readonly AwsResource[];
  shares: readonly AwsShare[];
}
export interface AwsDiscovery {
  id: string;
  name: string;
  mode: "managed" | "independent";
  resources: readonly AwsResourceScope[];
}
export function awsRoleArn(accountId: string, connectorId: string) {
  return `arn:aws:iam::${accountId}:role/agentcontext/${connectorId}`;
}
export function awsLambdaId(accountId: string, region: typeof awsSetupRegions[number], name: string) {
  return `arn:aws:lambda:${region}:${accountId}:function:${name}`;
}
export function awsScopeIncluded(row: AwsResourceScope, inventory: readonly AwsResourceScope[]) {
  return inventory.some(r => r.providerResourceId === row.providerResourceId && r.region === row.region &&
    row.capabilities.every(cap => r.capabilities.includes(cap)));
}
export function awsVisibleResources(record: AwsConfiguration, workspaceId: string): AwsResourceScope[] {
  if (record.status !== "connected") return [];
  if (record.ownership.type === "workspace") return record.ownership.workspaceId === workspaceId ?
    record.inventory.map(({ providerResourceId, region, capabilities }) => ({ providerResourceId, region, capabilities })) : [];
  const share = record.shares.find(s => s.workspaceId === workspaceId && s.status === "active");
  return (share?.resources ?? []).flatMap(grant => {
    const row = record.inventory.find(r => r.region === grant.region && r.providerResourceId === grant.providerResourceId);
    const capabilities = row?.capabilities.filter(cap => grant.capabilities.includes(cap)) ?? [];
    return capabilities.length ? [{ providerResourceId: grant.providerResourceId, region: grant.region, capabilities }] : [];
  });
}
export const awsTransitions: Record<AwsStatus, readonly AwsStatus[]> = {
  pending_setup: ["verifying", "disabled"],
  verifying: ["connected", "insufficient_permissions", "disconnected", "pending_setup", "disabled"],
  connected: ["verifying", "disconnected", "pending_setup", "disabled"],
  insufficient_permissions: ["verifying", "pending_setup", "disabled"],
  disconnected: ["verifying", "pending_setup", "disabled"],
  disabled: ["pending_setup"]
};
