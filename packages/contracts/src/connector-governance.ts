import { z } from "zod";
import { authenticationCategories, awsReadCapabilities, connectorPurposes, credentialStatuses, grantStatuses, governanceProviders } from "@agentcontext/domain";

export { authenticationCategories, defaultConnectorRestrictions, governanceProviders } from "@agentcontext/domain";

const id = z.string().trim().min(1).max(256);
const instant = z.number().int().nonnegative().max(8640000000000000);
const revision = z.number().int().nonnegative().safe();
const distinct = (rows: readonly string[]) => new Set(rows).size === rows.length;
export const ConnectorRestrictionsDto = z.object({
  allowedProviders: z.array(z.enum(governanceProviders)).max(governanceProviders.length).refine(distinct),
  allowedAuthentication: z.array(z.enum(authenticationCategories)).max(authenticationCategories.length).refine(distinct),
  allowWrites: z.boolean(), allowBackground: z.boolean(),
  maxPersonalLifetimeMs: z.number().int().positive().max(90 * 86400000),
  maxGrantLifetimeMs: z.number().int().positive().max(30 * 86400000)
}).strict();
export const ConnectorGrantTargetDto = z.object({
  providerResourceId: id, capability: z.enum(["read", "jira:issue:create", ...awsReadCapabilities]),
  region: z.enum(["eu-west-1", "us-east-1", "us-west-2"]).nullable()
}).strict();
const authorisation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delegation"), purposes: z.array(z.enum(connectorPurposes)).min(1).max(3).refine(distinct) }).strict(),
  z.object({ kind: z.literal("background-consent"), agentProfileId: id, agentProfileVersionId: id, selectionRevision: revision, delegationId: id.nullable() }).strict()
]);
export const CreateConnectorGrantInput = z.object({
  expectedRevision: revision, expectedCredentialVersion: revision.positive().optional(), principalId: id, target: ConnectorGrantTargetDto, expiresAt: instant, authorisation
}).strict();
export const ConnectorRevisionInput = z.object({ expectedRevision: revision }).strict();
export const ConnectorGrantDto = CreateConnectorGrantInput.omit({ expectedRevision: true, expectedCredentialVersion: true }).extend({
  id, organisationId: id, workspaceId: id, connectorId: id, provider: z.enum(governanceProviders), ownerId: id,
  credentialVersion: revision, createdAt: instant, revision, revokedAt: instant.nullable(), effectiveStatus: z.enum(grantStatuses),
  effectivePurposes: z.array(z.enum(connectorPurposes)).max(3)
}).strict();
export const ConnectorGovernanceDto = z.object({
  simulated: z.literal(true), provider: z.enum(governanceProviders), authentication: z.enum(authenticationCategories),
  credentialVersion: revision, revision, expiresAt: instant.nullable(), active: z.boolean(), targets: z.array(ConnectorGrantTargetDto),
  credentialStatus: z.enum(credentialStatuses), observedAt: instant, validUntil: instant.nullable(), grants: z.array(ConnectorGrantDto)
}).strict();
