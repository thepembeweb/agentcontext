import { TimestampDto, OffsetTimestampDto } from "./timestamp";
import { z } from "zod";
import { githubCallback, githubFineGrainedToken, githubId, githubPage, githubPersonalExpiry, githubRepositoryIds, githubSetupCreate, githubSetupStatus,
  githubSetupVersion, githubWorkspaceEnrollment, githubWorkspaceScope } from "./github-setup";

const connectorId = githubSetupVersion.shape.id;
const credentialRevision = z.number().int().nonnegative().safe();
export const GitHubManagementParams = z.object({ connectorId }).strict();
export const GitHubManagementScope = z.object({ workspaceId: githubWorkspaceScope.shape.workspaceId.optional() }).strict();
export const GitHubManagementListQuery = GitHubManagementScope.extend({ after: connectorId.optional() });
export const GitHubWorkspaceShare = githubWorkspaceScope.omit({ id: true, expectedRevision: true }).extend({
  kind: z.enum(["managed-share", "independent-enrollment"]),
  status: z.enum(["active", "revoked", "unavailable"]),
  revision: githubWorkspaceScope.shape.expectedRevision,
  shareRevision: githubWorkspaceScope.shape.expectedRevision.nullable(),
  usable: z.boolean()
});
export const GitHubManagedStatus = githubSetupStatus.omit({ createdBy: true, accountId: true, configurationRevision: true }).extend({
  credentialRevision: credentialRevision.nullable(),
  expiresAt: z.number().int().safe().positive().nullable(),
  verifiedAt: TimestampDto.nullable(),
  credentialStatus: z.enum(["pending", "active", "expired", "revoked", "unavailable"]),
  verifiedRepositoryIds: githubRepositoryIds,
  sharesComplete: z.boolean(),
  replacesId: connectorId.nullable(),
  replacementAvailable: z.boolean(),
  shares: z.array(GitHubWorkspaceShare).max(100)
});
export const GitHubManagementPage = z.object({ setups: z.array(GitHubManagedStatus).max(25), next: connectorId.nullable() }).strict();

const revision = githubSetupVersion.omit({ id: true });
const repository = z.object({
  id: githubId, name: z.string().min(1).max(100), fullName: z.string().min(3).max(200),
  owner: z.string().min(1).max(100), visibility: z.literal("private"), archived: z.boolean(),
  defaultBranch: z.string().min(1).max(1024), updatedAt: OffsetTimestampDto.optional()
}).strict();
export const GitHubDiscoveryPage = z.object({
  repositories: z.array(repository).max(50), page: githubPage, next: githubPage.nullable(),
  complete: z.boolean()
}).strict();

export const GitHubManagementCommand = z.discriminatedUnion("operation", [
  revision.extend({ operation: z.enum(["admit-app", "reconcile", "begin-installation", "verify", "abandon", "retire"]) }),
  revision.extend({ operation: z.literal("prepare-replacement"),
    operationId: connectorId, expiresAt: githubPersonalExpiry.nullable() }),
  githubCallback.omit({ id: true }).extend({ operation: z.literal("complete-installation") }),
  revision.extend({ operation: z.literal("discover"), page: githubPage }),
  revision.extend({ operation: z.literal("select"), repositoryIds: githubRepositoryIds }),
  githubWorkspaceEnrollment.omit({ id: true }).extend({ operation: z.literal("enroll") }),
  githubWorkspaceScope.omit({ id: true }).extend({ operation: z.literal("restrict") }),
  revision.extend({ operation: z.literal("activate"), workspaceId: githubWorkspaceScope.shape.workspaceId }),
  revision.extend({ operation: z.enum(["revoke", "cleanup", "release"]),
    workspaceId: githubWorkspaceScope.shape.workspaceId, credentialRevision })
]);

export const GitHubManagementOutcome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status"), setup: GitHubManagedStatus }).strict(),
  z.object({ kind: z.literal("discovery"), result: GitHubDiscoveryPage }).strict(),
  z.object({ kind: z.literal("fixture-installation"), setup: GitHubManagedStatus, state: githubCallback.shape.state,
    installationId: githubId }).strict(),
  z.object({ kind: z.literal("installation"), setup: GitHubManagedStatus,
    url: z.string().max(400).regex(/^https:\/\/github\.com\/apps\/[a-z\d-]+\/installations\/new\?state=[a-f\d]{64}$/u) }).strict()
]);

export const GitHubPatSubmission = revision.extend({
  token: githubFineGrainedToken
});
export const githubProtectedBodyLimit = 8 * 1024;

export type GitHubManagementScope = z.infer<typeof GitHubManagementScope>;
export type GitHubManagementListQuery = z.infer<typeof GitHubManagementListQuery>;
export type GitHubManagedStatus = z.infer<typeof GitHubManagedStatus>;
export type GitHubManagementPage = z.infer<typeof GitHubManagementPage>;
export type GitHubDiscoveryPage = z.infer<typeof GitHubDiscoveryPage>;
export type GitHubManagementCommand = z.infer<typeof GitHubManagementCommand>;
export type GitHubManagementOutcome = z.infer<typeof GitHubManagementOutcome>;
export type GitHubPatSubmission = z.infer<typeof GitHubPatSubmission>;

export interface GitHubManagement {
  list(query: GitHubManagementListQuery): Promise<GitHubManagementPage>;
  create(scope: GitHubManagementScope, input: z.infer<typeof githubSetupCreate>): Promise<GitHubManagedStatus>;
  inspect(scope: GitHubManagementScope, id: string): Promise<GitHubManagedStatus>;
  operate(scope: GitHubManagementScope, id: string, command: GitHubManagementCommand): Promise<GitHubManagementOutcome>;
  submitPat(workspaceId: string, id: string, command: GitHubPatSubmission): Promise<GitHubManagedStatus>;
}
