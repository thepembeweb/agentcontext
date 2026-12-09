import { z } from "zod";

// Provider IDs are case-sensitive opaque strings. Use the narrower segment schema only where an ID is
// interpolated into an API route. Stable IDs from Jira and Confluence must never cross a Number conversion.
export const atlassianOpaqueId = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9_:.-]*$/u);
export const atlassianPathId = atlassianOpaqueId.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u);
const scopeId = atlassianOpaqueId.max(128);
const product = z.enum(["jira", "confluence"]);
export const atlassianInstant = z.number().int().nonnegative().safe();
export const atlassianFingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const label = z.string().min(1).max(256).refine(value => [...value].every(char => {
  const code = char.charCodeAt(0);
  return code >= 32 && (code < 127 || code > 159);
}));

export const atlassianConnection = z.object({
  authentication: z.literal("atlassian-delegated-oauth"),
  applicationId: atlassianOpaqueId,
  accountId: atlassianOpaqueId,
  cloudId: atlassianPathId,
  product
}).strict();

export const atlassianIndependentScope = z.object({
  ownership: z.literal("workspace"),
  organisationId: scopeId,
  workspaceId: scopeId,
  ownerId: scopeId,
  connectorId: scopeId,
  configurationRevision: atlassianInstant
}).strict();

export const atlassianProject = z.object({
  id: atlassianOpaqueId, key: label, name: label,
  projectTypeKey: label.optional()
}).strict();
export const atlassianSpace = z.object({
  id: atlassianPathId, key: label, name: label,
  type: label.optional(), status: label.optional()
}).strict();
export const atlassianPage = z.object({
  id: atlassianPathId, spaceId: atlassianPathId, parentId: atlassianPathId.nullable(),
  version: z.number().int().positive().safe()
}).strict();

// A root observation gives the same evidence as a page observation. The root does not authorize its descendants.
export const atlassianConfluenceSelection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("spaces"), spaceIds: z.array(atlassianPathId).max(64) }).strict(),
  z.object({ kind: z.enum(["page", "page-tree"]), spaceId: atlassianPathId, pageId: atlassianPathId }).strict()
]);
export const atlassianSelection = z.discriminatedUnion("product", [
  z.object({ product: z.literal("jira"), projectIds: z.array(atlassianOpaqueId).max(64) }).strict(),
  z.object({ product: z.literal("confluence"), selection: atlassianConfluenceSelection }).strict()
]).superRefine((value, context) => {
  const ids = value.product === "jira" ? value.projectIds
    : value.selection.kind === "spaces" ? value.selection.spaceIds : [];
  if (ids.length !== new Set(ids).size) context.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate resource ID" });
});

const coverage = z.enum(["complete", "page-limit"]);
const site = z.object({
  cloudId: atlassianPathId,
  name: label
}).strict();
export const atlassianSiteDiscovery = z.object({
  sites: z.array(site).max(64),
  availableSiteCount: z.number().int().nonnegative().max(256)
}).strict();
const evidence = {
  scope: atlassianIndependentScope,
  site,
  observedAt: atlassianInstant,
  expiresAt: atlassianInstant,
  configurationFingerprint: atlassianFingerprint,
  coverage
};
export const atlassianVerificationResult = z.discriminatedUnion("product", [
  z.object({
    ...evidence, product: z.literal("jira"), identity: atlassianConnection.extend({ product: z.literal("jira") }),
    projects: z.array(atlassianProject.extend({ observation: z.literal("browse-projects"), canCreateTask: z.literal(true).optional() })).max(64)
  }).strict(),
  z.object({
    ...evidence, product: z.literal("confluence"),
    identity: atlassianConnection.extend({ product: z.literal("confluence") }),
    spaces: z.array(atlassianSpace.extend({ observation: z.literal("space-metadata-visible") })).max(64),
    page: atlassianPage.extend({ observation: z.enum(["page-metadata-visible", "tree-root-metadata-visible"]) }).nullable()
  }).strict()
]);

export type AtlassianSelection = z.infer<typeof atlassianSelection>;
export type AtlassianConnection = z.infer<typeof atlassianConnection>;
export type AtlassianVerificationResult = z.infer<typeof atlassianVerificationResult>;
