import { z } from "zod";
import { atlassianProductForProfile, atlassianSelectSite, atlassianSetupStatus } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianInstant, atlassianOpaqueId, atlassianPathId, atlassianVerificationResult } from "@agentcontext/contracts/atlassian-verification";
import { digest, internalId, reference, storageCommand, versionReference } from "@agentcontext/credential-management";
import type { CredentialBinding } from "@agentcontext/credential-management";
import { fingerprint } from "./fingerprint";

const identity = z.object({ schemaVersion: z.literal(1), organisationId: internalId, id: internalId }).strict();
const revision = atlassianSetupStatus.shape.setupRevision;
const setup = identity.extend({
  configurationId: internalId,
  registryDatabase: internalId,
  configurationPin: digest,
  attemptId: internalId.nullable(),
  grantKey: digest.nullable(),
  retirementCursor: internalId.nullable(),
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

const grantIdentity = attemptBinding.pick({ organisationId: true, workspaceId: true, ownerId: true, connectorId: true })
  .extend({ attemptId: internalId, grantKey: digest }).strict();
function reservationGeneration(value: z.infer<typeof grantIdentity>) {
  const { organisationId, workspaceId, ownerId, connectorId, attemptId, grantKey } = value;
  return fingerprint(["atlassian-reservation-v1", grantKey, organisationId, workspaceId, ownerId, connectorId, attemptId]);
}
export const atlassianGrantReservation = grantIdentity.extend({ generation: digest })
  .refine(value => value.generation === reservationGeneration(value));
export type AtlassianGrantReservation = z.infer<typeof atlassianGrantReservation>;
const registryRecord = grantIdentity.extend({
  generation: digest, id: digest, schemaVersion: z.literal(1), kind: z.enum(["owner", "held", "closed"]),
  fence: atlassianInstant.optional()
}).refine(row => row.generation === reservationGeneration(row) &&
  row.id === (row.kind === "owner" ? row.grantKey : row.generation) &&
  (row.fence === undefined || row.kind === "held"));

const refreshIntent = z.object({ proof: digest, ref: reference }).strict();
const refreshPhase = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("claimed") }).strict(),
  z.object({ phase: z.literal("dispatched") }).strict(),
  z.object({ phase: z.literal("admitting"), intent: refreshIntent }).strict(),
  z.object({ phase: z.literal("storage-uncertain"), intent: refreshIntent }).strict(),
  z.object({ phase: z.literal("reauthorization-required"), intent: refreshIntent,
    reason: z.enum(["successor-not-admitted", "successor-proof-mismatch"]) }).strict(),
  z.object({ phase: z.literal("committed"), intent: refreshIntent }).strict(),
  z.object({ phase: z.literal("blocked"), reason: z.enum(["rejected", "scope-withdrawn", "outcome-unknown"]) }).strict()
]);
const refreshAttempt = z.object({
  schemaVersion: z.literal(1), id: digest, generation: digest, previous: reference,
  attemptId: internalId, authority: digest, fence: atlassianInstant.positive(), deadline: atlassianInstant,
  changedAt: atlassianInstant, outcome: refreshPhase
}).strict().refine(row => row.id === fingerprint([row.generation, row.previous.versionId]) &&
  (!("intent" in row.outcome) || (row.outcome.intent.ref.organisationId === row.previous.organisationId &&
    row.outcome.intent.ref.credentialId === row.previous.credentialId && row.outcome.intent.ref.store === row.previous.store &&
    row.outcome.intent.ref.versionId !== row.previous.versionId)));
export type AtlassianRefreshAttempt = z.infer<typeof refreshAttempt>;

const attempt = identity.extend({
  binding: attemptBinding,
  sessionId: internalId, configurationPin: digest, createdRevision: revision,
  stateDigest: digest, issuedAt: atlassianInstant, expiresAt: atlassianInstant,
  status: z.enum(["awaiting", "claimed", "denied", "unknown", "exchanged", "admitting", "stored", "retiring", "retired", "superseded"]),
  claimedAt: atlassianInstant.nullable(),
  exchangeExpiresAt: atlassianInstant.nullable(),
  reservation: z.object({ candidate: atlassianSiteCandidate, command: atlassianSelectSite }).strict().nullable(),
  grant: z.object({ command: storageCommand, ref: reference, proof: digest, accessExpiresAt: atlassianInstant }).strict().nullable()
});
export type AtlassianAttempt = z.infer<typeof attempt>;

export function atlassianReservation(attempt: AtlassianAttempt): AtlassianGrantReservation | null {
  if (!attempt.reservation) return null;
  const { organisationId, workspaceId, ownerId, connectorId } = attempt.binding;
  const value = { organisationId, workspaceId, ownerId, connectorId, attemptId: attempt.id,
    grantKey: attempt.reservation.candidate.grantKey };
  return { ...value, generation: reservationGeneration(value) };
}

export const atlassianSetupSchemas = {
  atlassian_connector_setups: setup.refine(row => {
    const { data, evidence } = row;
    return data.id === row.id && data.ownership.organisationId === row.organisationId &&
      data.accessRevision <= data.setupRevision && data.createdAt <= data.updatedAt &&
      data.product === atlassianProductForProfile(data.profile) &&
      (!data.selection || data.selection.product === data.product) &&
      (!data.cloudId || !!data.accountId) && (!data.accountId || !!row.grantKey) &&
      (["verified_inactive", "operational"].includes(data.progress)) === !!evidence &&
      (evidence === null || (data.verifiedAt === evidence.observation.observedAt &&
        evidence.attemptId === row.attemptId && evidence.setupRevision === data.setupRevision &&
        evidence.accessRevision === data.accessRevision && evidence.observation.identity.cloudId === data.cloudId &&
        evidence.observation.identity.accountId === data.accountId && evidence.observation.product === data.product));
  }),
  atlassian_oauth_attempts: attempt.refine(row => {
    const { binding, grant } = row;
    if (row.id !== binding.originId || row.organisationId !== binding.organisationId || row.issuedAt >= row.expiresAt) return false;
    const reservation = row.reservation;
    if (reservation && (row.exchangeExpiresAt === null || reservation.command.id !== binding.connectorId ||
      reservation.command.cloudId !== reservation.candidate.cloudId)) return false;
    if (row.status === "exchanged" && (row.exchangeExpiresAt === null || row.claimedAt === null)) return false;
    if (["retiring", "retired"].includes(row.status) && !reservation) return false;
    if (!grant) return !["admitting", "stored"].includes(row.status);
    if (!reservation || grant.accessExpiresAt !== row.exchangeExpiresAt ||
      !["admitting", "stored", "retiring", "retired"].includes(row.status)) return false;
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
  atlassian_grant_reservations: registryRecord,
  atlassian_refresh_attempts: refreshAttempt,
  atlassian_application_revisions: z.object({
    schemaVersion: z.literal(1), id: internalId, revision, pin: digest, fence: atlassianInstant
  }).strict()
};
