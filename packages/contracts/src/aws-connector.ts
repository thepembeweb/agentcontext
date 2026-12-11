import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { awsAccessProfile, awsProbeOutcomes, awsReadCapabilities, awsRegions, awsStates, awsVerificationReasons,
  awsSetupPageSize, awsSetupRegions, awsSetupRolePath, awsSetupTemplateVersion } from "@agentcontext/domain";
import { connectorOwnership } from "./knowledge-resources";

export { awsRegions, awsAccessProfile };
const id = z.string().min(1).max(200);
const accountId = z.string().length(12).regex(/^[0-9]{12}$/u);
const region = z.enum(awsRegions);
const capability = z.enum(awsReadCapabilities);
const reason = z.enum(awsVerificationReasons);
const revision = z.number().int().positive().safe();
const timestamp = TimestampDto;
const distinct = (values: readonly string[]) => new Set(values).size === values.length;
const capabilities = z.array(capability).min(1).max(awsReadCapabilities.length).refine(distinct);
const authentication = z.enum(["managed-role", "workspace-role", "temporary-session"]);
export const AwsSettingsDto = z.object({
  name: z.string().trim().min(1).max(100), accountId, partition: z.literal("aws"), accessProfile: z.literal(awsAccessProfile),
  enabledRegions: z.array(region).min(1).max(awsRegions.length).refine(distinct)
}).strict();
export const AwsIndependentInput = AwsSettingsDto.extend({ authentication: z.enum(["workspace-role", "temporary-session"]) });
export const AwsResourceScopeDto = z.object({ providerResourceId: id, region, capabilities }).strict();
const resource = AwsResourceScopeDto.extend({ connectorId: id, accountId, kind: z.literal("lambda-function"),
  provider: z.literal("aws"), name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u), inventoryRevision: revision });
const probe = z.object({ region, capability, outcome: z.enum(awsProbeOutcomes), reason }).strict();
const grantRows = z.array(AwsResourceScopeDto).min(1).max(64).refine(rows => distinct(rows.map(r => JSON.stringify([r.region, r.providerResourceId]))));
export const AwsShareInput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("active"), workspaceId: id, expectedRevision: z.number().int().nonnegative().safe(), resources: grantRows }).strict(),
  z.object({ status: z.literal("revoked"), workspaceId: id, expectedRevision: revision }).strict()
]);
export const AwsShareDto = z.object({ id, organisationId: id, workspaceId: id, connectorId: id, revision,
  status: z.enum(["active", "revoked"]), resources: grantRows, grantedBy: id, createdAt: timestamp, updatedAt: timestamp }).strict();
export const AwsOperationInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.enum(["verify", "disable", "reactivate", "disconnect"]), expectedRevision: revision }).strict(),
  z.object({ operation: z.literal("configure"), expectedRevision: revision, settings: AwsSettingsDto.pick({ name: true, enabledRegions: true }) }).strict()
]);
export const AwsManagementDto = AwsSettingsDto.extend({
  id, ownership: connectorOwnership, authentication, createdBy: id, createdAt: timestamp, updatedAt: timestamp,
  configurationRevision: revision, accessRevision: revision, status: z.enum(awsStates), eligibility: z.enum(["eligible", "unavailable", "policy-blocked"]),
  sessionExpiresAt: z.number().int().safe().nullable(), lastVerifiedAt: timestamp.nullable(), verificationReason: reason.nullable(), probes: z.array(probe.extend({ verifiedAt: timestamp, configurationRevision: revision })),
  inventory: z.array(resource), shares: z.array(AwsShareDto),
  setup: z.object({ simulated: z.literal(true), expectedRoleArn: id.nullable(), externalId: id.nullable(), stackName: id.nullable(),
    stackRegion: region.nullable(), templateVersion: id.nullable() }).strict()
});
export const AwsSummaryDto = AwsManagementDto.pick({ id: true, name: true, ownership: true, status: true, eligibility: true, accessRevision: true });
export const AwsDiscoveryDto = z.object({ id, name: id, mode: z.enum(["managed", "independent"]), resources: z.array(AwsResourceScopeDto) }).strict();
const identityObservation = z.object({ accountId, partition: id, profile: id, connectorId: id, ownership: connectorOwnership,
  authentication, roleArn: id.nullable(), externalIdAccepted: z.boolean(), expiresAt: z.number().int().safe().nullable() }).strict();
const regionalObservation = z.object({ region, probes: z.array(probe.omit({ region: true })).max(awsReadCapabilities.length),
  resources: z.array(AwsResourceScopeDto.extend({ name: resource.shape.name, accountId, connectorId: id })).max(64) }).strict();
const failure = z.object({ ok: z.literal(false), reason: reason.exclude(["VERIFIED"]) }).strict();
export const AwsIdentityObservationDto = z.discriminatedUnion("ok", [failure, z.object({ ok: z.literal(true), value: identityObservation }).strict()]);
export const AwsRegionalObservationDto = z.discriminatedUnion("ok", [failure, z.object({ ok: z.literal(true), value: regionalObservation }).strict()]);

// Commercial regions reviewed for Lambda, CloudWatch and CloudFormation in setup template v1.
export { awsSetupRegions };
const setupRegion = z.enum(awsSetupRegions);
const setupRegions = z.array(setupRegion).min(1).max(awsSetupRegions.length).refine(distinct);
const setupId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}(?![\s\S])/u);
const logFunctions = z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/u)).max(8).refine(distinct);
export const AwsSetupSettings = AwsSettingsDto.pick({ name: true }).extend({
  enabledRegions: setupRegions, stackRegion: setupRegion, logFunctions
});
export const AwsSetupCreate = AwsSetupSettings.extend({
  name: AwsSetupSettings.shape.name.optional(), logFunctions: logFunctions.optional(),
  accountId, partition: AwsSettingsDto.shape.partition, accessProfile: AwsSettingsDto.shape.accessProfile,
  operationId: setupId
});
export const AwsSetupRevision = z.object({ expectedRevision: revision }).strict();
export const AwsSetupChange = z.discriminatedUnion("operation", [
  AwsSetupRevision.extend({ operation: z.literal("verify"), operationId: setupId }),
  AwsSetupRevision.extend({ operation: z.literal("configure"), settings: AwsSetupSettings }),
  AwsSetupRevision.extend({ operation: z.enum(["resume", "acknowledge", "disable"]) })
]);
export const AwsSetupPrincipal = z.string().max(512).regex(/^arn:aws:iam::[0-9]{12}:role\/(?:[a-zA-Z0-9+=,.@_-]+\/)*[a-zA-Z0-9+=,.@_-]{1,64}(?![\s\S])/u);
export const AwsVerificationFinding = z.enum(["verified", "access_denied", "region_unavailable", "region_not_enabled",
  "resource_absent", "throttled", "temporary_failure", "indeterminate", "identity_mismatch", "role_mismatch",
  "external_id", "workload_identity", "expired", "invalid_response", "timeout", "cancelled", "incomplete",
  "stale", "authority_denied", "protected_storage"]);
const runtimeResource = AwsResourceScopeDto.extend({ region: setupRegion });
const enrollmentResources = z.array(runtimeResource).min(1).max(32)
  .refine(rows => distinct(rows.map(row => JSON.stringify([row.region,row.providerResourceId]))));
export const AwsWorkspaceEnrollment = z.object({ workspaceId: setupId, expectedRevision: revision,
  resources: enrollmentResources,desiredResources: enrollmentResources.optional() }).strict();
export const AwsWorkspaceRestriction = z.object({ workspaceId: setupId, expectedShareRevision: revision,
  resources: enrollmentResources.or(z.tuple([])) }).strict();
const observedResource = resource.extend({ region: setupRegion });
export const AwsVerificationRegion = z.object({
  region: setupRegion, observedAt: timestamp, discovery: z.enum(["complete", "incomplete", "unavailable"]),
  probes: z.array(probe.pick({ capability: true }).extend({ finding: AwsVerificationFinding })).max(4),
  resources: z.array(observedResource).max(8),
  metricsWithData: z.array(observedResource.shape.providerResourceId).max(8)
}).strict();
export const AwsCustomerIdentity = z.object({
  accountId, roleId: z.string().regex(/^AROA[A-Z0-9]{12,24}$/u),
  assumedRoleArn: z.string().max(256).regex(/^arn:aws:sts::[0-9]{12}:assumed-role\/AgentContext-[a-f0-9]{40}\/acv-[a-f0-9]{32}$/u),
  expiresAt: timestamp, missingExternalIdDenied: z.boolean(), incorrectExternalIdDenied: z.boolean()
}).strict();
export const AwsVerificationEvidence = z.object({
  finding: AwsVerificationFinding, identity: AwsCustomerIdentity.nullable(),
  regions: z.array(AwsVerificationRegion).max(awsSetupRegions.length)
}).strict();
export const AwsVerificationAttempt = z.object({
  id: setupId, setupRevision: revision, configurationRevision: revision, accessRevision: revision,
  authorityRevision: revision, credentialVersion: z.string().regex(/^[a-f0-9]{64}$/u),
  startedAt: timestamp, deadline: timestamp, completedAt: timestamp.nullable(),
  state: z.enum(["running", "verified", "failed", "indeterminate", "stale"]),
  evidence: AwsVerificationEvidence.nullable()
}).strict();
export type AwsOnboardingEvidence = z.infer<typeof AwsVerificationEvidence>;
export type AwsOnboardingAttempt = z.infer<typeof AwsVerificationAttempt>;
export type AwsFinding = z.infer<typeof AwsVerificationFinding>;

export const AwsSetupStatus = AwsSetupSettings.extend({
  verification: AwsVerificationAttempt.extend({ activationEligible: z.boolean(), requiresReverification: z.boolean() }).optional(),
  id: setupId, ownership: connectorOwnership.options[1], accountId, partition: AwsSettingsDto.shape.partition,
  accessProfile: AwsSettingsDto.shape.accessProfile, profileVersion: z.literal(1), regionListVersion: z.literal(1),
  provider: z.literal("aws"), authentication: z.literal("managed-role"), mode: z.enum(["live", "simulated"]),
  expectedRoleName: z.string().regex(/^AgentContext-[a-f0-9]{40}$/u), expectedRolePath: z.literal(awsSetupRolePath),
  expectedRoleArn: AwsSetupPrincipal, stackName: z.string().regex(/^AgentContext-[a-f0-9]{40}$/u),
  templateVersion: z.literal(awsSetupTemplateVersion),
  configurationRevision: revision, accessRevision: revision, setupRevision: revision,
  stackRegionLocked: z.boolean(),
  runtimeStatus: z.enum(["enrolled", "active", "revoked", "unavailable"]).optional(),
  status: z.enum(["pending_setup", "disabled"]), progress: z.enum(["preparing", "storage_unavailable", "template_ready", "awaiting_verification", "disabled"]),
  acknowledgedAt: timestamp.nullable(), createdBy: id, createdAt: timestamp, updatedAt: timestamp
});
export const AwsSetupArtifact = z.object({
  template: z.string().min(1).max(51200), digest: z.string().regex(/^[a-f0-9]{64}$/u),
  stackName: AwsSetupStatus.shape.stackName, stackRegion: setupRegion,
  accountId, expectedRoleArn: AwsSetupPrincipal, templateVersion: AwsSetupStatus.shape.templateVersion,
  setupRevision: revision, mode: AwsSetupStatus.shape.mode, capability: z.literal("CAPABILITY_NAMED_IAM"),
  consoleUrl: z.string().url().max(200)
}).strict();
export const AwsSetupParameters = z.object({
  setupRevision: revision, digest: AwsSetupArtifact.shape.digest,
  externalId: z.string().length(64).regex(/^[a-f0-9]{64}$/u)
}).strict();
export const AwsSetupListQuery = z.object({ after: setupId.optional() }).strict();
export const AwsSetupPage = z.object({ mode: AwsSetupStatus.shape.mode, items: z.array(AwsSetupStatus).max(awsSetupPageSize), next: setupId.nullable() }).strict();
export type AwsSetupConfiguration = z.infer<typeof AwsSetupSettings>;
export type AwsSetupCreation = z.infer<typeof AwsSetupCreate>;
export type AwsSetupMutation = z.infer<typeof AwsSetupChange>;
export type AwsSetupList = z.infer<typeof AwsSetupListQuery>;
export type AwsSetupView = z.infer<typeof AwsSetupStatus>;
