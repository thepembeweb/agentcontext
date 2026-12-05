import { AwsCustomerIdentity, AwsSetupPrincipal, AwsSetupStatus, AwsVerificationAttempt } from "@agentcontext/contracts";
import { digest, internalId, reference, storageCommand } from "@agentcontext/credential-management";
import { z } from "zod";
import type { CredentialBinding } from "@agentcontext/credential-management";

export const awsAttemptKey = z.object({ principalId: internalId, sessionId: internalId, operationId: internalId }).strict();
export const awsAttemptRecord = z.object({
  attempt: AwsVerificationAttempt, ref: reference, originId: internalId, trustedPrincipal: AwsSetupPrincipal,
  workloadRoleId: AwsCustomerIdentity.shape.roleId, expectedRoleArn: AwsSetupPrincipal, enabledRegions: AwsSetupStatus.shape.enabledRegions,
  logFunctions: AwsSetupStatus.shape.logFunctions
}).strict();

export const awsSetupSchemas = {
  aws_connector_setups: z.object({
    schemaVersion: z.literal(1), organisationId: internalId, id: internalId,
    // Disabled installations retain their row and receipt without reserving an account/profile pair.
    uniquenessKey: z.string().max(185), operationId: internalId, commandHash: digest,replaces: internalId.optional(),
    originId: internalId, creatorSessionId: internalId, nonce: digest, keyConfirmation: digest,
    trustedPrincipal: AwsSetupPrincipal, issuedConfigurationRevision: AwsSetupStatus.shape.configurationRevision.nullable(), command: storageCommand,
    ref: reference, data: AwsSetupStatus.omit({ verification: true,runtimeStatus: true }), verificationKey: awsAttemptKey.optional()
  }).strict().superRefine((r, ctx) => {
    const d = r.data;
    const valid = d.mode === "live" && d.id === r.id && d.ownership.type === "organisation" &&
      d.ownership.organisationId === r.organisationId && r.command.connectorId === r.id &&
      r.command.expiresAt === null && r.command.expectedRevision === 0 &&
      d.expectedRoleArn === `arn:${d.partition}:iam::${d.accountId}:role${d.expectedRolePath}${d.expectedRoleName}` &&
      d.stackName === d.expectedRoleName && r.ref.organisationId === r.organisationId &&
      (d.status === "disabled" ? r.uniquenessKey === `disabled:${r.id}` :
        r.uniquenessKey === `${d.accountId}:${d.accessProfile}` || !!r.replaces && r.uniquenessKey === `replacement:${r.replaces}`) &&
      r.replaces !== r.id &&
      (d.status === "disabled") === (d.progress === "disabled") &&
      (d.progress === "awaiting_verification") === (d.acknowledgedAt !== null) &&
      d.stackRegionLocked === (r.issuedConfigurationRevision !== null) &&
      (r.issuedConfigurationRevision === null || r.issuedConfigurationRevision <= d.configurationRevision);
    if (!valid) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid AWS setup binding" });
  })
};

export function awsSetupBinding(setup: z.infer<typeof awsSetupSchemas.aws_connector_setups>): CredentialBinding {
  return { organisationId: setup.organisationId, connectorId: setup.id, originId: setup.originId,
    workspaceId: null, ownerId: null, provider: "aws", authentication: "managed-role" };
}
