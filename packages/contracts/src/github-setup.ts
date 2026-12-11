import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { connectorOwnership } from "./knowledge-resources";
import { AwsSetupCreate, AwsSetupRevision } from "./aws-connector";

export const githubId = z.number().int().positive().safe();
export const githubRepositoryIds = z.array(githubId).max(64).refine(ids => new Set(ids).size === ids.length);
export const githubFineGrainedToken = z.string().regex(/^github_pat_[A-Za-z0-9_]{30,245}$/u);
export const githubPage = z.number().int().min(1).max(20);
const revision = AwsSetupRevision.shape.expectedRevision;
const id = AwsSetupCreate.shape.operationId;
export const githubPersonalExpiry = z.number().int().safe().positive();
export const githubConnection = z.discriminatedUnion("authentication", [
  z.object({ authentication: z.literal("github-installation"), appId: githubId,
    clientId: z.string().regex(/^[A-Za-z0-9.]{1,100}$/u), installationId: githubId, accountId: githubId }).strict(),
  z.object({ authentication: z.literal("github-fine-grained-token"), userId: githubId, accountId: githubId }).strict()
]);
export type GitHubConnection = z.infer<typeof githubConnection>;
export const githubSetupCreate = z.discriminatedUnion("authentication", [
  z.object({ operationId: id, authentication: z.literal("github-installation") }).strict(),
  z.object({ operationId: id, authentication: z.literal("github-fine-grained-token"),
    expiresAt: githubPersonalExpiry }).strict()
]);
export const githubSetupVersion = z.object({ id, setupRevision: revision, accessRevision: revision }).strict();
export const githubSelection = githubSetupVersion.extend({ repositoryIds: githubRepositoryIds });
export const githubWorkspaceEnrollment = githubSelection.extend({
  workspaceId: id, repositoryIds: githubRepositoryIds.refine(ids => ids.length > 0)
});
export const githubWorkspaceScope = z.object({
  id, workspaceId: id, expectedRevision: revision, repositoryIds: githubRepositoryIds
}).strict();
export const githubInstallationRelease = githubSetupVersion.extend({ credentialRevision: revision });
export const githubCredentialCandidate = z.object({ id, workspaceId: id, operationId: id }).strict();
export const githubCredentialRotation = githubCredentialCandidate.extend({
  expectedRevision: revision, expiresAt: githubPersonalExpiry.nullable()
});
export const githubRepositoryCheckTool = { id: "github.repository.check", version: 1 } as const;
export const githubRepositoryCheckArguments = z.object({ repositoryId: githubId }).strict();
export const githubRepositoryCheckResult = githubRepositoryCheckArguments.extend({ verified: z.literal(true) });
export const githubCallback = z.object({ id, state: z.string().regex(/^[a-f0-9]{64}$/u), installationId: githubId }).strict();
export const githubSetupStatus = githubSetupVersion.extend({
  ownership: connectorOwnership, createdBy: id, configurationRevision: revision,
  authentication: z.enum(["github-installation","github-fine-grained-token"]), accountId: githubId,
  installationId: githubId.nullable(), selected: githubRepositoryIds,
  progress: z.enum(["awaiting_material","awaiting_callback","selecting","verified_inactive","enrolled","activated","reverification_required","disabled"]),
  createdAt: TimestampDto, updatedAt: TimestampDto
});
export type GitHubSetupStatus = z.infer<typeof githubSetupStatus>;
