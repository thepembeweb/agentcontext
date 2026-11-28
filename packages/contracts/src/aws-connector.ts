import { z } from "zod";
import { awsAccessProfile, awsProbeOutcomes, awsReadCapabilities, awsRegions, awsStates, awsVerificationReasons } from "@agentcontext/domain";
import { connectorOwnership } from "./knowledge-resources";

export { awsRegions, awsAccessProfile };
const id = z.string().min(1).max(200);
const accountId = z.string().regex(/^[0-9]{12}$/u);
const region = z.enum(awsRegions);
const capability = z.enum(awsReadCapabilities);
const reason = z.enum(awsVerificationReasons);
const revision = z.number().int().positive().safe();
const timestamp = z.string().datetime();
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
