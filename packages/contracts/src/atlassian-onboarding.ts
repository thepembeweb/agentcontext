import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { AwsSetupCreate, AwsSetupRevision } from "./aws-connector";
import { connectorOwnership } from "./knowledge-resources";
import {
  atlassianConnection, atlassianFingerprint, atlassianInstant, atlassianOpaqueId, atlassianPage, atlassianPathId, atlassianProject,
  atlassianSelection, atlassianSpace
} from "./atlassian-verification";

const id = AwsSetupCreate.shape.operationId;
const revision = AwsSetupRevision.shape.expectedRevision;
export const jiraTaskCreationOAuthProfile = "jira-task-create-v1" as const;
export const confluenceTreeOAuthProfile = "confluence-trees-v1" as const;
export const atlassianOAuthProfile = z.enum(["jira", jiraTaskCreationOAuthProfile,
  "confluence-spaces", "confluence-pages", confluenceTreeOAuthProfile]);
export type AtlassianOAuthProfile = z.infer<typeof atlassianOAuthProfile>;
export const atlassianProductForProfile = (profile: AtlassianOAuthProfile) => profile === "jira" || profile === jiraTaskCreationOAuthProfile ? "jira" : "confluence";
const confluenceSpaceScopes = ["read:confluence-user", "read:space:confluence"] as const;
const confluencePageScopes = [...confluenceSpaceScopes, "read:page:confluence"] as const;
export const atlassianScopesByProfile = {
  jira: ["read:jira-user", "read:jira-work"],
  [jiraTaskCreationOAuthProfile]: ["read:jira-user", "read:jira-work", "write:jira-work"],
  "confluence-spaces": confluenceSpaceScopes,
  "confluence-pages": confluencePageScopes,
  [confluenceTreeOAuthProfile]: [...confluencePageScopes, "read:hierarchical-content:confluence"]
} as const satisfies Record<AtlassianOAuthProfile, readonly string[]>;
export const atlassianSetupCreate = z.object({ operationId: id, profile: atlassianOAuthProfile }).strict();
export const atlassianSetupKey = z.object({ id }).strict();
export const atlassianSetupVersion = atlassianSetupKey.extend({ setupRevision: revision, accessRevision: revision });
export const atlassianSetupCommand = atlassianSetupVersion.extend({ operationId: id });
export const atlassianSelectSite = atlassianSetupCommand.extend({ cloudId: atlassianPathId });
export const atlassianSelectResources = atlassianSetupCommand.extend({ selection: atlassianSelection });
export const atlassianPageCandidate = z.object({ spaceId: atlassianPathId, pageId: atlassianPathId }).strict();
export const atlassianResourceDiscovery = z.discriminatedUnion("product", [
  z.object({ product: z.literal("jira"), projects: z.array(atlassianProject).max(1000), complete: z.boolean() }).strict(),
  z.object({ product: z.literal("confluence"), spaces: z.array(atlassianSpace).max(1000), complete: z.boolean(),
    page: atlassianPage.nullable() }).strict()
]);
export const atlassianOpaqueState = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const atlassianCallbackContinuation = z.object({ handle: atlassianOpaqueState }).strict();

export const atlassianSetupProgress = z.enum([
  "pending", "awaiting_authorization", "exchanging", "material_recovery_required", "site_selection", "resource_selection",
  "verified_inactive", "operational", "authorization_denied", "exchange_unknown", "grant_conflict", "reauthorization_required", "abandoned"
]);

export const atlassianActionTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("jira-project"), projectId: atlassianOpaqueId }).strict(),
  z.object({ kind: z.literal("confluence-space"), spaceId: atlassianPathId }).strict(),
  z.object({ kind: z.literal("confluence-page"), ...atlassianPageCandidate.shape }).strict(),
  z.object({ kind: z.literal("confluence-tree-root"), ...atlassianPageCandidate.shape }).strict()
]);

export const atlassianOperationalBinding = atlassianSetupVersion.extend({
  enrollmentId: id,
  configurationRevision: revision,
  grantGeneration: atlassianFingerprint,
  credentialId: atlassianFingerprint,
  credentialVersion: atlassianFingerprint,
  accountId: atlassianOpaqueId,
  cloudId: atlassianPathId,
  product: atlassianConnection.shape.product
});
export const atlassianVerificationAction = atlassianOperationalBinding.extend({
  operation: z.literal("verify-resource"),
  target: atlassianActionTarget,
  deadline: atlassianInstant,
  requestBudget: z.number().int().min(1).max(175)
});
export const atlassianVerificationActionResult = z.object({
  binding: atlassianOperationalBinding,
  target: atlassianActionTarget,
  observedAt: atlassianInstant
}).strict();
export type AtlassianOperationalBinding = z.infer<typeof atlassianOperationalBinding>;
export type AtlassianVerificationAction = z.infer<typeof atlassianVerificationAction>;

export const atlassianSetupStatus = atlassianSetupVersion.extend({
  ownership: connectorOwnership.options[0], ownerId: id,
  authentication: atlassianConnection.shape.authentication, product: atlassianConnection.shape.product,
  profile: atlassianOAuthProfile, configurationRevision: revision,
  progress: atlassianSetupProgress, accountId: atlassianOpaqueId.nullable(), cloudId: atlassianPathId.nullable(),
  selection: atlassianSelection.nullable(), accessExpiresAt: atlassianInstant.nullable(),
  verifiedAt: atlassianInstant.nullable(),
  retirement: z.enum(["none", "due", "scheduled"]).default("none"),
  createdAt: TimestampDto, updatedAt: TimestampDto
}).strict();

export const atlassianAuthorizationStart = z.object({
  setup: atlassianSetupStatus,
  authorizationUrl: z.string().url().max(2048).nullable(),
  expiresAt: atlassianInstant.nullable()
}).strict();
export type AtlassianSetupStatus = z.output<typeof atlassianSetupStatus>;
export type AtlassianSetupCommand = z.input<typeof atlassianSetupCommand>;
