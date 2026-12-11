import { OffsetTimestampDto } from "./timestamp";
import { z } from "zod";
import { atlassianOperationalBinding } from "./atlassian-onboarding";
import { atlassianInstant, atlassianPage, atlassianPathId, atlassianSpace } from "./atlassian-verification";
import { ToolArgumentsDto, ToolAttemptReceiptDto } from "./execution";

export const confluenceReadLimits = { pages: 20, requests: 174, results: 30, ancestry: 16, content: 16_000 } as const;
export const confluenceReadVersion = 1;
export const confluenceReadCapability = "read";

const spaceId = atlassianPathId.max(128);
const pageId = atlassianPathId.max(128);
const rootId = pageId;
const spaceArgs = z.object({ spaceId }).strict();
const treeArgs = spaceArgs.extend({ rootId });
const pageScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("space"), spaceId }).strict(),
  z.object({ kind: z.literal("page"), spaceId }).strict(),
  z.object({ kind: z.literal("tree"), spaceId, rootId }).strict()
]);
const base = { cloudId: atlassianPathId, trust: z.literal("untrusted-external") };
export const confluenceCurrentPage = atlassianPage.extend({
  title: atlassianSpace.shape.name, parentId: atlassianPage.shape.parentId,
  updatedAt: OffsetTimestampDto.nullable()
});
const listedPages = z.object({
  ...base, coverage: z.enum(["complete", "limited"]), pages: z.array(confluenceCurrentPage).max(confluenceReadLimits.results)
}).strict();
const spaces = z.object({ ...base, spaces: z.array(atlassianSpace).max(64) }).strict();

export const confluenceReadCatalogue = {
  "confluence.spaces.list": { args: z.object({}).strict(), result: spaces },
  "confluence.space.get": { args: spaceArgs, result: z.object({ ...base, space: atlassianSpace }).strict() },
  "confluence.pages.list": { args: spaceArgs, result: listedPages },
  "confluence.page.get": {
    args: z.object({ pageId, scope: pageScope }).strict(),
    result: z.object({ ...base, page: confluenceCurrentPage,
      content: z.string().min(1).max(confluenceReadLimits.content), normalizationVersion: z.literal(1) }).strict()
  },
  "confluence.page.children.list": { args: treeArgs, result: listedPages },
  "confluence.page.descendants.list": { args: treeArgs, result: listedPages }
} as const;

export type ConfluenceReadId = keyof typeof confluenceReadCatalogue;
export const confluenceReadId = (id: string): id is ConfluenceReadId => Object.hasOwn(confluenceReadCatalogue, id);
export const confluenceResourceIds = z.array(z.string().min(1).max(200)).min(1).max(64)
  .refine(ids => ids.every((id, index) => index === 0 || ids[index - 1]! < id), "Use canonical resource order");
const action = atlassianOperationalBinding.extend({
  product: z.literal("confluence"), deadline: atlassianInstant,
  requestBudget: z.number().int().min(1).max(confluenceReadLimits.requests),
  receipt: ToolAttemptReceiptDto, resources: confluenceResourceIds
}).strict();
export const atlassianConfluenceRead = z.discriminatedUnion("operation", [
  action.extend({ operation: z.literal("confluence.spaces.list"), args: confluenceReadCatalogue["confluence.spaces.list"].args }),
  action.extend({ operation: z.literal("confluence.space.get"), args: confluenceReadCatalogue["confluence.space.get"].args }),
  action.extend({ operation: z.literal("confluence.pages.list"), args: confluenceReadCatalogue["confluence.pages.list"].args }),
  action.extend({ operation: z.literal("confluence.page.get"), args: confluenceReadCatalogue["confluence.page.get"].args }),
  action.extend({ operation: z.literal("confluence.page.children.list"), args: confluenceReadCatalogue["confluence.page.children.list"].args }),
  action.extend({ operation: z.literal("confluence.page.descendants.list"), args: confluenceReadCatalogue["confluence.page.descendants.list"].args })
]);
export const atlassianConfluenceReadResult = z.object({
  binding: atlassianOperationalBinding.extend({ product: z.literal("confluence") }), observedAt: atlassianInstant,
  result: z.union([spaces, confluenceReadCatalogue["confluence.space.get"].result, listedPages,
    confluenceReadCatalogue["confluence.page.get"].result])
}).strict();
export const atlassianConfluenceEvidence = atlassianConfluenceReadResult.extend({ args: ToolArgumentsDto, resources: confluenceResourceIds });
export type AtlassianConfluenceRead = z.infer<typeof atlassianConfluenceRead>;
export type ConfluenceReadQuery = AtlassianConfluenceRead extends infer T ? T extends AtlassianConfluenceRead ?
  Pick<T, "cloudId" | "operation" | "args" | "resources"> : never : never;
export type ConfluencePage = z.infer<typeof confluenceCurrentPage>;

export function confluenceReadResource(request: { args: AtlassianConfluenceRead["args"] }) {
  const { args } = request;
  if ("scope" in args) {
    switch (args.scope.kind) {
      case "space": return args.scope.spaceId;
      case "page": return args.pageId;
      case "tree": return "tree:" + args.scope.rootId;
    }
  }
  if ("rootId" in args) return "tree:" + args.rootId;
  return "spaceId" in args ? args.spaceId : null;
}
