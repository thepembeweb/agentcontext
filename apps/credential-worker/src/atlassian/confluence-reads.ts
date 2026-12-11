import { OffsetTimestampDto } from "@agentcontext/contracts/timestamp";
import {
  confluenceReadCatalogue, confluenceReadLimits, confluenceReadResource, type ConfluenceReadQuery, type ConfluencePage
} from "@agentcontext/contracts/confluence-reads";
import { confluenceAcquisitionLimits, type ConfluenceSourceFailure } from "@agentcontext/contracts/confluence-source";
import { sha256 } from "@agentcontext/domain";
import { confluenceTreeOAuthProfile, type AtlassianOAuthProfile } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianPage, atlassianPathId, atlassianSpace, type AtlassianSelection } from "@agentcontext/contracts/atlassian-verification";
import { z } from "zod";
import { normalizeConfluenceContent } from "./confluence-content";
import { AtlassianFailure, confluenceCursor, pageSize, type AtlassianTransport, type VerificationAuthority } from "./transport";

type ConfluenceSelection = Extract<AtlassianSelection, { product: "confluence" }>;
type Operation = Parameters<VerificationAuthority["assertCurrent"]>[0];
const deny = (): never => { throw new AtlassianFailure("authority-denied"); };

export function selectConfluenceRead(request: ConfluenceReadQuery, selected: AtlassianSelection, profile: AtlassianOAuthProfile): ConfluenceSelection {
  if (selected.product !== "confluence") return deny();
  const scope = selected.selection;
  const resource = confluenceReadResource(request);
  if (resource ? request.resources.length !== 1 || request.resources[0] !== resource : request.operation !== "confluence.spaces.list") return deny();
  if (scope.kind === "spaces") {
    const ids = request.resources;
    if (ids.some(id => !scope.spaceIds.includes(id))) return deny();
    if (request.operation === "confluence.page.get" && request.args.scope.kind !== "space") return deny();
    if (request.operation === "confluence.page.children.list" || request.operation === "confluence.page.descendants.list") return deny();
    if ((request.operation === "confluence.pages.list" || request.operation === "confluence.page.get") && profile !== "confluence-pages") {
      throw new AtlassianFailure("insufficient-scope");
    }
    return { product: "confluence", selection: { kind: "spaces", spaceIds: ids } };
  }
  if (scope.kind === "page") {
    if (request.operation !== "confluence.page.get" || request.args.scope.kind !== "page" ||
        request.args.pageId !== scope.pageId || request.args.scope.spaceId !== scope.spaceId || profile !== "confluence-pages") return deny();
    return selected;
  }
  if (profile !== confluenceTreeOAuthProfile) throw new AtlassianFailure("insufficient-scope");
  if (request.operation === "confluence.page.get") {
    const target = request.args.scope;
    if (target.kind !== "tree" || target.rootId !== scope.pageId || target.spaceId !== scope.spaceId) return deny();
  } else if ((request.operation !== "confluence.page.children.list" && request.operation !== "confluence.page.descendants.list") ||
      request.args.rootId !== scope.pageId || request.args.spaceId !== scope.spaceId) return deny();
  return selected;
}

const links = z.object({ next: z.string().max(2048).optional() }).optional();
const candidate = z.object({ id: atlassianPathId, type: z.string().min(1).max(32).optional() });
const inventory = z.object({ results: z.array(candidate).max(pageSize), _links: links });
const page = z.object({
  id: atlassianPage.shape.id, spaceId: atlassianPage.shape.spaceId, parentId: atlassianPage.shape.parentId.optional(),
  parentType: z.string().min(1).max(32).nullish(), status: z.string().min(1).max(32),
  title: atlassianSpace.shape.name,
  version: z.object({ number: atlassianPage.shape.version, createdAt: OffsetTimestampDto.optional() })
});
const bodyPage = page.extend({
  body: z.object({ atlas_doc_format: z.object({
    representation: z.literal("atlas_doc_format"), value: z.string().max(confluenceReadLimits.content * 8)
  }) })
});

export type ConfluenceCapture = {
  pages: { page: ConfluencePage; content: string }[];
  failures: Set<ConfluenceSourceFailure>;
  resume?: { inventory: string; offset: number };
  requestsLeft(): number;
  progress?: { inventory: string; offset: number; total: number };
};

export function confluenceReadObservation(request: ConfluenceReadQuery) {
  const { cloudId, args, operation } = request;
  const spaceId = ("scope" in args ? args.scope.spaceId : "spaceId" in args ? args.spaceId : null);
  const rootId = "scope" in args && args.scope.kind === "tree" ? args.scope.rootId : "rootId" in args ? args.rootId : null;
  const exactPage = "pageId" in args && args.scope.kind === "page" ? args.pageId : null;
  const candidates = new Set<string>();
  let bodyId: string | undefined;

  function permits(op: Operation) {
    if (op === "disclosure" || op.operation === "sites") return true;
    if (op.cloudId !== cloudId) return false;
    switch (op.operation) {
      case "confluence-identity": case "confluence-spaces": return true;
      case "confluence-space": return spaceId === op.id || (operation === "confluence.spaces.list" && request.resources.includes(op.id));
      case "confluence-descendants": return rootId === op.id;
      case "confluence-space-pages": return operation === "confluence.pages.list" && spaceId === op.id;
      case "confluence-page": return rootId === op.id || exactPage === op.id || candidates.has(op.id);
      case "confluence-page-body": return bodyId === op.id;
      default: return false;
    }
  }

  function matching(raw: z.infer<typeof page>, id: string, capture?: ConfluenceCapture) {
    if (raw.id === id && raw.spaceId !== spaceId) capture?.failures.add("page-moved");
    if (raw.id !== id || raw.spaceId !== spaceId || raw.status !== "current" || raw.parentId === id) {
      throw new AtlassianFailure("page-inaccessible");
    }
    return raw;
  }
  function project(raw: z.infer<typeof page>): ConfluencePage {
    return { id: raw.id, spaceId: raw.spaceId, parentId: raw.parentId ?? null, version: raw.version.number,
      title: raw.title, updatedAt: raw.version.createdAt ?? null };
  }
  const identity = (raw: z.infer<typeof page>) =>
    [raw.id, raw.spaceId, raw.parentId ?? null, raw.parentType ?? null, raw.version.number, raw.status];
  const samePage = (left: z.infer<typeof page>, right: z.infer<typeof page>) =>
    JSON.stringify(identity(left)) === JSON.stringify(identity(right));

  async function discover(transport: AtlassianTransport, kind: "space-pages" | "descendants", id: string) {
    const seenCursors = new Set<string>();
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    for (let index = 0; index < confluenceReadLimits.pages; index++) {
      const { data, link } = await transport.read({
        operation: kind === "space-pages" ? "confluence-space-pages" : "confluence-descendants", cloudId, id, cursor
      }, inventory, "page-inaccessible");
      for (const item of data.results) {
        if (item.id === rootId || seenIds.has(item.id) || (kind === "descendants" && !item.type)) {
          throw new AtlassianFailure("malformed-response");
        }
        seenIds.add(item.id);
        if (kind === "space-pages" || item.type === "page") candidates.add(item.id);
      }
      cursor = confluenceCursor(cloudId, link, data._links?.next, { kind, id });
      if (!cursor) return true;
      if (seenCursors.has(cursor) || data.results.length === 0) throw new AtlassianFailure("malformed-response");
      seenCursors.add(cursor);
    }
    return false;
  }

  async function observe(transport: AtlassianTransport, spaces: readonly z.infer<typeof atlassianSpace>[], acquisition?: ConfluenceCapture) {
    const base = { cloudId, trust: "untrusted-external" } as const;
    if (operation === "confluence.spaces.list") return transport.finish(confluenceReadCatalogue[operation].result, { ...base, spaces });
    if (operation === "confluence.space.get") return transport.finish(confluenceReadCatalogue[operation].result, { ...base, space: spaces[0] });

    const seen = new Map<string, z.infer<typeof page>>();
    async function current(id: string, fresh = false) {
      const cached = seen.get(id);
      if (!fresh && cached) return cached;
      const { data } = await transport.read({ operation: "confluence-page", cloudId, id }, page, "page-inaccessible");
      const item = matching(data, id, acquisition);
      if (cached && !samePage(cached, item)) {
        if (cached.version.number !== item.version.number) acquisition?.failures.add("page-version-changed");
        throw new AtlassianFailure("page-inaccessible");
      }
      seen.set(id, item);
      return item;
    }
    async function ancestry(item: z.infer<typeof page>, fresh = false) {
      if (!rootId) return item;
      const visited = new Set<string>();
      let currentPage = item;
      while (currentPage.id !== rootId) {
        if (visited.size >= confluenceReadLimits.ancestry || visited.has(currentPage.id) ||
            !currentPage.parentId || (currentPage.parentId !== rootId && !candidates.has(currentPage.parentId)) ||
            (currentPage.parentType != null && currentPage.parentType !== "page")) {
          throw new AtlassianFailure("page-inaccessible");
        }
        visited.add(currentPage.id);
        currentPage = await current(currentPage.parentId, fresh);
      }
      return item;
    }

    async function contentOf(id: string) {
      const before = await ancestry(await current(id, true), true);
      bodyId = before.id;
      const { data } = await transport.read({ operation: "confluence-page-body", cloudId, id: before.id }, bodyPage, "page-inaccessible");
      if (!samePage(before, matching(data, before.id, acquisition))) {
        if (before.version.number !== data.version.number) acquisition?.failures.add("page-version-changed");
        throw new AtlassianFailure("page-inaccessible");
      }
      const content = normalizeConfluenceContent(data.body.atlas_doc_format.value);
      const after = await ancestry(await current(before.id, true), true);
      return transport.finish(confluenceReadCatalogue["confluence.page.get"].result, {
        ...base, page: project(after), content, normalizationVersion: 1
      });
    }

    if (operation === "confluence.page.get") {
      if (args.scope.kind === "space") candidates.add(args.pageId);
      if (rootId && args.pageId !== rootId) await discover(transport, "descendants", rootId);
      if (rootId && args.pageId !== rootId && !candidates.has(args.pageId)) throw new AtlassianFailure("page-inaccessible");
      const result = await contentOf(args.pageId);
      acquisition?.pages.push(result);
      return result;
    }

    const anchor = rootId ?? spaceId;
    if (!anchor) return deny();
    if (rootId) await current(rootId);
    let complete = await discover(transport, rootId ? "descendants" : "space-pages", anchor);
    const pages: ConfluencePage[] = [];
    const ids = acquisition ? [...(rootId ? [rootId] : []), ...[...candidates].sort()] : [...candidates];
    const boundedInventory = complete && ids.length <= confluenceAcquisitionLimits.inventory;
    const inventory = acquisition && boundedInventory ? await sha256(JSON.stringify(ids)) : undefined;
    const offset = inventory && acquisition?.resume?.inventory === inventory ? acquisition.resume.offset : 0;
    const limit = acquisition ? confluenceAcquisitionLimits.batch : confluenceReadLimits.results;
    // Reserve enough requests to recheck the longest allowed chain on both sides of the body read.
    const requestCost = rootId ? 2 * confluenceReadLimits.ancestry + 4 : 3;
    for (const id of ids.slice(offset, offset + limit)) {
      if (acquisition && acquisition.requestsLeft() < requestCost) break;
      try {
        if (acquisition) {
          const result = await contentOf(id);
          acquisition.pages.push(result);
          pages.push(result.page);
        } else {
          const item = await ancestry(await current(id));
          if (operation !== "confluence.page.children.list" || item.parentId === rootId) pages.push(project(item));
        }
      } catch (error) {
        if (!(error instanceof AtlassianFailure) || error.code !== "page-inaccessible") throw error;
        complete = false;
      }
    }
    if (rootId) await current(rootId, true);
    const limited = !complete || offset + pages.length < ids.length;
    if (acquisition && complete && inventory && (pages.length || !ids.length)) {
      acquisition.progress = { inventory,offset,total: ids.length };
    } else if (acquisition && (limited || !boundedInventory)) {
      acquisition.failures.add("incomplete-inventory");
    }
    return transport.finish(confluenceReadCatalogue[operation].result, {
      ...base, pages, coverage: limited ? "limited" : "complete"
    });
  }

  return { permits, observe };
}
