import { z } from "zod";
import { AwsCustomerIdentity, AwsSetupCreate, AwsSetupPrincipal, ConnectorGrantDto, CreateConnectorGrantInput } from "@agentcontext/contracts";
import { credentialBinding, digest, failureCodes, internalId, reference, storageCommand } from "@agentcontext/credential-management";

const time = z.number().int().nonnegative().safe();
const base = z.object({ schemaVersion: z.literal(1), organisationId: internalId, credentialId: digest }).strict();
const actor = z.object({ principalId: internalId, sessionId: internalId, workspaceId: internalId }).strict();
export const verifiedTargets = z.array(CreateConnectorGrantInput.shape.target).min(1).max(128);
export const credentialSchemas = {
  connector_credential_grants: ConnectorGrantDto.omit({ effectiveStatus: true,effectivePurposes: true }).extend({ schemaVersion: z.literal(1),credentialId: digest }),
  connector_credentials: base.extend({
    binding: credentialBinding, revision: time, activeVersion: digest.nullable(), initialOperation: internalId,
    createdBy: internalId, createdAt: time, revokedAt: time.nullable(), cleanup: z.enum(["none","due","scheduled"]),
    pendingAtlassian: z.literal(true).optional(),
    operationalAtlassian: z.literal(true).optional(),
    atlassianRetirement: z.object({ cursor: internalId, revisit: z.boolean() }).strict().optional()
  }).refine(r => r.organisationId === r.binding.organisationId && (r.revokedAt === null || r.activeVersion === null) &&
    (!r.pendingAtlassian || (r.activeVersion === null && r.binding.authentication === "atlassian-delegated-oauth" &&
      r.binding.workspaceId !== null && r.binding.ownerId !== null)) &&
    (!r.operationalAtlassian || (!r.pendingAtlassian && r.revision > 0 && r.binding.authentication === "atlassian-delegated-oauth" &&
      r.binding.workspaceId !== null && r.binding.ownerId !== null)) &&
    (!r.atlassianRetirement || (r.operationalAtlassian && r.cleanup === "due" && r.revokedAt !== null))),
  connector_credential_versions: base.extend({ operationId: internalId, ref: reference, expiresAt: time.nullable(),
    createdAt: time, createdBy: internalId }).refine(r => r.ref.credentialId === r.credentialId && r.ref.organisationId === r.organisationId),
  connector_credential_operations: base.extend({ command: storageCommand, operationId: internalId, proof: digest,
    original: actor, recoveredBy: actor.nullable(), ref: reference, createdAt: time, attempts: time,
    state: z.enum(["admitted","unknown","failed","stored","verified","activated","orphan","retired-orphan"]),
    failure: z.enum(failureCodes).nullable(), verifiedAt: time.nullable(), targets: verifiedTargets.nullable(),
    verifiedProjection: z.object({ workspaceId: internalId,digest,scope: z.enum(["installation","workspace"]),
      workspaceAuthorityRevision: time.optional(),
      github: z.object({ configurationPin: digest, namespacePin: digest, enrollment: digest }).strict().optional() }).strict().optional(),
    // Organisation-scoped eligibility; the workspace activation path requires its own verifiedProjection.
    setupVerification: z.object({ attemptId: internalId, configurationRevision: time, accessRevision: time,
      observationProof: digest.optional(), acknowledgedAt: time.optional(), confirmationAdmittedAt: time.optional(),
      targets: z.array(CreateConnectorGrantInput.shape.target.extend({ region: AwsSetupCreate.shape.stackRegion })).min(1).max(128)
    }).strict().optional(),
    awsEnrollment: z.object({ workspaceId: internalId, attemptId: internalId, approval: digest,
      configurationRevision: time, accessRevision: time, workloadPrincipal: AwsSetupPrincipal,
      workloadRoleId: AwsCustomerIdentity.shape.roleId, customerRoleId: AwsCustomerIdentity.shape.roleId, desired: verifiedTargets
    }).strict().optional(),
    authorityRevision: time.nullable(), dependencyRevision: time.nullable(), githubRetiredAt: time.optional(),
    atlassianRetiredAt: time.optional()
  }).refine(r => r.operationId === r.command.operationId && r.ref.credentialId === r.credentialId && r.ref.organisationId === r.organisationId)
};
type Index = { collection: keyof typeof credentialSchemas; name: string; keys: string[]; unique: boolean };
function index(collection: Index["collection"], name: string, keys: string[], unique = true): Index {
  return { collection,name,keys: ["organisationId",...keys],unique };
}
export const credentialIndexes = [
  index("connector_credential_grants","credential_grant",["credentialId","id"]),
  index("connector_credential_grants","delegated_target",["workspaceId","credentialId","principalId","credentialVersion","revokedAt"],false),
  index("connector_credentials","credential_identity",["credentialId"]),
  index("connector_credentials","connector_owner",["binding.workspaceId","binding.connectorId","binding.originId"]),
  index("connector_credentials","personal_owner",["binding.ownerId","credentialId"],false),
  index("connector_credentials","cleanup_due",["cleanup","credentialId"],false),
  index("connector_credential_versions","exact_version",["credentialId","ref.versionId"]),
  index("connector_credential_operations","credential_operation",["credentialId","operationId"]),
  index("connector_credential_operations","candidate_revision",["credentialId","command.expectedRevision","state"],false),
  index("connector_credential_operations","credential_recovery",["state","credentialId","operationId"],false)
];
