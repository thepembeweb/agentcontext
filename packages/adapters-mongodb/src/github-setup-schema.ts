import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { githubConnection, githubRepositoryIds, githubSetupStatus } from "@agentcontext/contracts/github-setup";
import { digest, internalId, reference, storageCommand, versionReference, type CredentialBinding } from "@agentcontext/credential-management";
import { z } from "zod";
import { verifiedTargets } from "./credential-schema";

const base = z.object({ schemaVersion: z.literal(1), organisationId: internalId, id: internalId }).strict();
const revision = githubSetupStatus.shape.setupRevision;
const authorityBinding = z.object({
  organisationRevision: revision,
  workspace: z.object({ authorityRevision: revision, dependencyRevision: revision }).strict().nullable()
}).strict();
export type GitHubAuthorityBinding = z.infer<typeof authorityBinding>;
const timestamp = TimestampDto;
const callback = z.object({ hash: digest, principalId: internalId, sessionId: internalId,
  revision, expiresAt: z.number().int().positive().safe(), consumedAt: timestamp.nullable() }).strict();
const retainedScope = z.array(z.object({
  workspaceId: internalId, repositoryIds: githubRepositoryIds.refine(ids => ids.length > 0)
}).strict()).max(100).refine(scopes => new Set(scopes.map(scope => scope.workspaceId)).size === scopes.length);
const setup = base.extend({
  originId: internalId, operationId: internalId, commandHash: digest, creatorSessionId: internalId,
  configurationId: internalId, configurationPin: digest, reservation: digest,
  releasedCredentialRevision: revision.optional(),
  releasedScopes: retainedScope.optional(),
  replacesId: internalId.optional(),
  replacementScopes: retainedScope.optional(),
  connection: githubConnection, command: storageCommand, ref: reference, callback: callback.nullable(), data: githubSetupStatus
});
export type GitHubSetup = z.infer<typeof setup>;
export function githubSetupBinding(row: GitHubSetup): CredentialBinding {
  const ownership = row.data.ownership;
  return { organisationId: row.organisationId, connectorId: row.id, originId: row.originId,
    provider: "github", authentication: row.connection.authentication,
    workspaceId: ownership.type === "workspace" ? ownership.workspaceId : null,
    ownerId: ownership.type === "workspace" ? row.data.createdBy : null };
}
export const githubSetupSchemas = {
  github_connector_setups: setup.refine(row => {
    const { data, connection, command, callback: correlation } = row;
    const managed = connection.authentication === "github-installation";
    const ref = versionReference(githubSetupBinding(row), command.operationId, row.ref.store === "mongodb" ? "mongodb" : "aws-secrets-manager");
    return data.id === row.id && data.ownership.organisationId === row.organisationId &&
      (data.ownership.type === "organisation") === managed && data.authentication === connection.authentication &&
      data.accountId === connection.accountId && command.connectorId === row.id && command.expectedRevision === 0 &&
      (command.expiresAt === null) === managed && ref.organisationId === row.ref.organisationId &&
      ref.versionId === row.ref.versionId && ref.credentialId === row.ref.credentialId &&
      !["enrolled","activated","reverification_required"].includes(data.progress) && data.accessRevision <= data.setupRevision && data.createdAt <= data.updatedAt &&
      (row.releasedCredentialRevision === undefined || (managed && data.progress === "disabled")) &&
      (!row.releasedScopes || row.releasedCredentialRevision !== undefined) &&
      (row.replacesId === undefined ? row.replacementScopes === undefined :
        row.replacesId !== row.id && !!row.replacementScopes?.length &&
          (managed || row.replacementScopes.length === 1 && data.ownership.type === "workspace" &&
            row.replacementScopes[0]?.workspaceId === data.ownership.workspaceId) &&
          data.selected.every(id => row.replacementScopes!.some(scope => scope.repositoryIds.includes(id)))) &&
      (data.installationId === null || (managed && data.installationId === connection.installationId)) &&
      (!correlation || (managed && correlation.revision <= data.setupRevision &&
        (correlation.consumedAt !== null) === (data.installationId !== null))) &&
      (!managed || !["selecting","verified_inactive"].includes(data.progress) || !!correlation?.consumedAt) &&
      (data.progress !== "awaiting_callback" || (managed && data.installationId === null)) &&
      (data.progress !== "verified_inactive" || data.selected.length > 0);
  }),
  github_verified_coverage: base.extend({ configurationId: internalId, configurationPin: digest, connection: githubConnection,
    configurationRevision: revision, accessRevision: revision, setupRevision: revision, credentialVersion: digest,
    authority: authorityBinding, admissionDigest: digest, selected: githubRepositoryIds, targets: verifiedTargets, verifiedAt: timestamp
  }).refine(row => {
    const remaining = new Set(row.selected.map(String));
    return (row.authority.workspace === null) === (row.connection.authentication === "github-installation") &&
      row.targets.every(target => target.region === null && target.capability === "read" && remaining.delete(target.providerResourceId)) &&
      remaining.size === 0;
  })
};
