import { z } from "zod";
import { connectorOwnership } from "./knowledge-resources";
import { AwsSetupCreate, AwsSetupRevision } from "./aws-connector";

export const githubId = z.number().int().positive().safe();
export const githubRepositoryIds = z.array(githubId).max(64).refine(ids => new Set(ids).size === ids.length);
export const githubPage = z.number().int().min(1).max(20);
const revision = AwsSetupRevision.shape.expectedRevision;
const id = AwsSetupCreate.shape.operationId;
export const githubConnection = z.discriminatedUnion("authentication", [
  z.object({ authentication: z.literal("github-installation"), appId: githubId,
    clientId: z.string().regex(/^[A-Za-z0-9.]{1,100}$/u), installationId: githubId, accountId: githubId }).strict(),
  z.object({ authentication: z.literal("github-fine-grained-token"), userId: githubId, accountId: githubId }).strict()
]);
export type GitHubConnection = z.infer<typeof githubConnection>;
export const githubSetupCreate = z.discriminatedUnion("authentication", [
  z.object({ operationId: id, authentication: z.literal("github-installation") }).strict(),
  z.object({ operationId: id, authentication: z.literal("github-fine-grained-token"),
    expiresAt: z.number().int().safe().positive() }).strict()
]);
export const githubSetupVersion = z.object({ id, setupRevision: revision, accessRevision: revision }).strict();
export const githubSelection = githubSetupVersion.extend({ repositoryIds: githubRepositoryIds });
export const githubCallback = z.object({ id, state: z.string().regex(/^[a-f0-9]{64}$/u), installationId: githubId }).strict();
export const githubSetupStatus = githubSetupVersion.extend({
  ownership: connectorOwnership, createdBy: id, configurationRevision: revision,
  authentication: z.enum(["github-installation","github-fine-grained-token"]), accountId: githubId,
  installationId: githubId.nullable(), selected: githubRepositoryIds,
  progress: z.enum(["awaiting_material","awaiting_callback","selecting","verified_inactive","reverification_required","disabled"]),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime()
});
export type GitHubSetupStatus = z.infer<typeof githubSetupStatus>;
