import { z } from "zod";
import { atlassianProductForProfile, atlassianSetupStatus } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianInstant, atlassianOpaqueId, atlassianPathId, atlassianVerificationResult } from "@agentcontext/contracts/atlassian-verification";
import { digest, internalId, reference, storageCommand, versionReference } from "@agentcontext/credential-management";
import type { CredentialBinding } from "@agentcontext/credential-management";

const identity = z.object({ schemaVersion: z.literal(1), organisationId: internalId, id: internalId }).strict();
const revision = atlassianSetupStatus.shape.setupRevision;
const setup = identity.extend({
  configurationId: internalId,
  configurationPin: digest,
  attemptId: internalId.nullable(),
  grantKey: digest.nullable(),
  evidence: z.object({
    attemptId: internalId, accessRevision: revision, setupRevision: revision,
    credential: reference, observation: atlassianVerificationResult
  }).strict().nullable(),
  data: atlassianSetupStatus
});

export type AtlassianSetup = z.infer<typeof setup>;
export const atlassianSiteCandidate = z.object({
  accountId: atlassianOpaqueId, cloudId: atlassianPathId, grantKey: digest
}).strict();
export type AtlassianSiteCandidate = z.infer<typeof atlassianSiteCandidate>;

export function atlassianSetupBinding(row: AtlassianSetup, originId: string): CredentialBinding {
  const { ownership, ownerId, product, authentication } = row.data;
  return { organisationId: row.organisationId, connectorId: row.id, originId,
    workspaceId: ownership.workspaceId, ownerId, provider: product, authentication };
}

const attemptBinding = z.object({
  organisationId: internalId, workspaceId: internalId, ownerId: internalId,
  connectorId: internalId, originId: internalId, provider: atlassianSetupStatus.shape.product,
  authentication: atlassianSetupStatus.shape.authentication
}).strict();

const attempt = identity.extend({
  binding: attemptBinding,
  sessionId: internalId, configurationPin: digest, createdRevision: revision,
  stateDigest: digest, issuedAt: atlassianInstant, expiresAt: atlassianInstant,
  status: z.enum(["awaiting", "claimed", "denied", "unknown", "admitting", "stored", "retiring", "retired", "superseded"]),
  claimedAt: atlassianInstant.nullable(),
  siteCandidate: atlassianSiteCandidate.nullable(),
  grant: z.object({ command: storageCommand, ref: reference, proof: digest, accessExpiresAt: atlassianInstant }).strict().nullable()
});
export type AtlassianAttempt = z.infer<typeof attempt>;

export const atlassianSetupSchemas = {
  atlassian_connector_setups: setup.refine(row => {
    const { data, evidence } = row;
    return data.id === row.id && data.ownership.organisationId === row.organisationId &&
      data.accessRevision <= data.setupRevision && data.createdAt <= data.updatedAt &&
      data.product === atlassianProductForProfile(data.profile) &&
      (!data.selection || data.selection.product === data.product) &&
      (!data.cloudId || !!data.accountId) && (!data.accountId || !!row.grantKey) &&
      (data.progress === "verified_inactive") === !!evidence &&
      (evidence === null || (data.verifiedAt === evidence.observation.observedAt &&
        evidence.attemptId === row.attemptId && evidence.setupRevision === data.setupRevision &&
        evidence.accessRevision === data.accessRevision && evidence.observation.identity.cloudId === data.cloudId &&
        evidence.observation.identity.accountId === data.accountId && evidence.observation.product === data.product));
  }),
  atlassian_oauth_attempts: attempt.refine(row => {
    const { binding, grant } = row;
    if (row.id !== binding.originId || row.organisationId !== binding.organisationId || row.issuedAt >= row.expiresAt) return false;
    if (!grant) return !["admitting", "stored", "retiring", "retired"].includes(row.status);
    const expected = versionReference(binding, grant.command.operationId, grant.ref.store === "mongodb" ? "mongodb" : "aws-secrets-manager");
    return row.claimedAt !== null && row.claimedAt < row.expiresAt &&
      grant.command.operationId === row.id && grant.command.connectorId === binding.connectorId &&
      grant.command.expectedRevision === 0 && grant.command.expiresAt === null &&
      expected.credentialId === grant.ref.credentialId && expected.versionId === grant.ref.versionId &&
      expected.organisationId === grant.ref.organisationId;
  }),
  atlassian_setup_operations: identity.extend({
    ownerId: internalId, workspaceId: internalId, setupId: internalId, commandDigest: digest
  }),
  atlassian_grant_reservations: identity.extend({ id: digest, workspaceId: internalId, ownerId: internalId, setupId: internalId })
};
