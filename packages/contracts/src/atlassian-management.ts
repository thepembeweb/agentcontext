import { z } from "zod";
import {
  atlassianAuthorizationStart, atlassianCallbackContinuation, atlassianOAuthProfile, atlassianPageCandidate,
  atlassianResourceDiscovery, atlassianSelectResources, atlassianSelectSite, atlassianSetupCommand,
  atlassianSetupCreate, atlassianSetupKey, atlassianSetupStatus, atlassianSetupVersion
} from "./atlassian-onboarding";
import { atlassianOpaqueId, atlassianPathId, atlassianSiteDiscovery } from "./atlassian-verification";

export const atlassianManagementPath = "/api/v1/workspaces/:id/atlassian";
export const atlassianFixtureConsentPath = "/oauth/atlassian/fixture-consent";
export const atlassianManagementParams = atlassianSetupKey;
export const atlassianManagementQuery = z.object({ after: atlassianSetupKey.shape.id.optional() }).strict();
export const atlassianManagementPageSize = 10;
export const atlassianManagementBodyLimit = 8192;
export const atlassianManagedSetup = atlassianSetupStatus.extend({
  management: z.enum(["available", "restricted"])
});
export const atlassianManagementPage = z.object({
  applicationId: atlassianOpaqueId,
  setups: z.array(atlassianManagedSetup).max(atlassianManagementPageSize),
  next: atlassianSetupKey.shape.id.nullable(),
  profiles: z.array(atlassianOAuthProfile).max(atlassianOAuthProfile.options.length),
  activationAvailable: z.boolean()
}).strict();

export const atlassianManagementCommand = z.discriminatedUnion("operation", [
  atlassianSetupCreate.extend({ operation: z.literal("create") }),
  atlassianCallbackContinuation.extend({ operation: z.literal("continue-callback") }),
  atlassianSetupVersion.extend({ operation: z.literal("discover-sites") }),
  atlassianSetupVersion.extend({ operation: z.literal("inspect-account"), cloudId: atlassianPathId }),
  atlassianSetupVersion.extend({ operation: z.literal("discover-resources"), page: atlassianPageCandidate.optional() }),
  atlassianSelectSite.extend({ operation: z.literal("select-site"), accountId: atlassianOpaqueId }),
  atlassianSelectResources.extend({ operation: z.literal("select-resources") }),
  atlassianSetupCommand.extend({
    operation: z.enum(["begin", "recover", "verify", "activate", "retire", "recover-retirement", "abandon"])
  })
]);

export const atlassianAccountCandidate = z.object({ accountId: atlassianOpaqueId, cloudId: atlassianPathId }).strict();
export const atlassianManagementOutcome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setup"), setup: atlassianSetupStatus }).strict(),
  z.object({ kind: z.literal("authorization"), result: atlassianAuthorizationStart }).strict(),
  z.object({ kind: z.literal("sites"), result: atlassianSiteDiscovery }).strict(),
  z.object({ kind: z.literal("account"), result: atlassianAccountCandidate }).strict(),
  z.object({ kind: z.literal("resources"), result: atlassianResourceDiscovery }).strict()
]);

export const atlassianManagementPageResponse = z.object({ data: atlassianManagementPage }).strict();
export const atlassianManagementResponse = z.object({ data: atlassianManagementOutcome }).strict();
export type AtlassianManagementCommand = z.input<typeof atlassianManagementCommand>;
export type AtlassianManagementOutcome = z.output<typeof atlassianManagementOutcome>;
