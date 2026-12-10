import { describe, expect, it, vi } from "vitest";
import { confluenceReadObservation, selectConfluenceRead } from "./confluence-reads";
import { normalizeConfluenceContent } from "./confluence-content";
import { AtlassianTransport, confluenceCursor } from "./transport";
import type { ConfluenceReadQuery } from "@agentcontext/contracts/confluence-reads";

const cloudId = "cloud-a", spaceId = "space-7", rootId = "root-1";
const selected = { product: "confluence", selection: { kind: "page-tree", spaceId,pageId: rootId } } as const;
const query = (pageId: string): ConfluenceReadQuery => ({
  cloudId, resources: ["tree:" + rootId], operation: "confluence.page.get",
  args: { pageId,scope: { kind: "tree",spaceId,rootId } }
});
const text = (value: string) => ({ type: "text",text: value });
const para = (value: string) => ({ type: "paragraph",content: [text(value)] });
const doc = (...content: unknown[]) => JSON.stringify({ type: "doc",version: 1,content });
const page = (id: string, parentId: string | null, extra = {}) => ({
  id, parentId, parentType: parentId ? "page" : null, spaceId,title: id,status: "current",version: { number: 4 },...extra
});

function fixture(request: ConfluenceReadQuery, data: Record<string, unknown>, cursor?: string) {
  const observation = confluenceReadObservation(request);
  const signal = new AbortController().signal;
  const send = vi.fn(async (url: URL) => {
    expect(url.origin).toBe("https://api.atlassian.com");
    expect(url.pathname).toContain("/ex/confluence/" + cloudId + "/wiki/api/v2/");
    if (url.pathname.endsWith("/descendants")) return Response.json({
      results: Object.keys(data).filter(id => id !== rootId && id !== "body").map(id => ({ id,type: "page" })),
      ...(cursor && { _links: { next: cursor } })
    });
    const row = data[url.pathname.split("/").at(-1)!];
    if (!row) return new Response(null,{ status: 404 });
    return Response.json(url.searchParams.has("body-format")
      ? { ...(row as object),body: { atlas_doc_format: { representation: "atlas_doc_format",value: doc(para("Fixture")) } },
        ...data.body as object }
      : row);
  });
  const transport = new AtlassianTransport(send,{ now: () => new Date(1000) }, {
    signal, beforeDispatch() {}, trackTransport() {},
    async assertCurrent(operation) {
      if (!observation.permits(operation)) throw Error("Unexpected operation");
      return signal;
    }
  },"synthetic-bearer",60_000);
  return { read: () => observation.observe(transport,[]),send };
}

describe("Confluence read scope", () => {
  it("requires a separate tree profile and exact root", () => {
    expect(selectConfluenceRead(query("child"),selected,"confluence-trees-v1")).toEqual(selected);
    expect(() => selectConfluenceRead(query("child"),selected,"confluence-pages")).toThrow("insufficient-scope");
    expect(() => selectConfluenceRead({ ...query("child"),resources: ["somewhere-else"] },selected,"confluence-trees-v1"))
      .toThrow("authority-denied");
  });

  it("keeps selected space metadata separate from page content", () => {
    const spaces = { product: "confluence" as const,selection: { kind: "spaces" as const,spaceIds: [spaceId] } };
    expect(selectConfluenceRead({ cloudId,resources: [spaceId],operation: "confluence.space.get",args: { spaceId } },
      spaces,"confluence-spaces")).toEqual(spaces);
    expect(() => selectConfluenceRead({ cloudId,resources: [spaceId],operation: "confluence.pages.list",args: { spaceId } },
      spaces,"confluence-spaces")).toThrow("insufficient-scope");
    expect(() => selectConfluenceRead({ cloudId,resources: ["outside"],operation: "confluence.space.get",args: { spaceId: "outside" } },
      spaces,"confluence-spaces")).toThrow("authority-denied");
  });

  it("rechecks the descendant and root before projecting the current page body", async () => {
    const f = fixture(query("child"),{ [rootId]: page(rootId,null), child: page("child",rootId) });
    await expect(f.read()).resolves.toMatchObject({ page: { id: "child",parentId: rootId,version: 4 },content: "Fixture" });
    expect(f.send.mock.calls.filter(([url]) => url.searchParams.has("body-format"))).toHaveLength(1);
  });

  it.each([
    ["moved", page("child","outside")],
    ["cross-space",page("child",rootId,{ spaceId: "other" })],
    ["archived",page("child",rootId,{ status: "archived" })],
    ["trashed",page("child",rootId,{ status: "trashed" })],
    ["cycle",page("child","child")],
    ["ambiguous parent",page("child",rootId,{ parentType: "folder" })]
  ])("excludes a %s descendant before body dispatch", async (_label,child) => {
    const f = fixture(query("child"),{ [rootId]: page(rootId,null),child });
    await expect(f.read()).rejects.toMatchObject({ code: "page-inaccessible" });
    expect(f.send.mock.calls.some(([url]) => url.searchParams.has("body-format"))).toBe(false);
  });

  it("rejects page version changes without disclosing content", async () => {
    const f = fixture(query("child"),{ [rootId]: page(rootId,null),child: page("child",rootId),body: { version: { number: 5 } } });
    await expect(f.read()).rejects.toMatchObject({ code: "page-inaccessible" });
  });

  it("rejects continuations for other roots, repeated cursors and unexpected context", async () => {
    const route = { kind: "descendants",id: rootId } as const;
    const valid = "/wiki/api/v2/pages/" + rootId + "/descendants?limit=50&cursor=opaque";
    expect(confluenceCursor(cloudId,null,valid,route)).toBe("opaque");
    for (const next of [valid.replace(rootId,"other"),valid + "&cursor=second",valid + "&depth=3"]) {
      expect(() => confluenceCursor(cloudId,null,next,route)).toThrow("malformed-response");
    }
    const f = fixture(query("child"),{ [rootId]: page(rootId,null), child: page("child",rootId) },valid);
    await expect(f.read()).rejects.toMatchObject({ code: "malformed-response" });
  });
});

describe("Confluence ADF normalization", () => {
  it("preserves supported blocks and keeps links and embeds inert", () => {
    const cell = (value: string) => ({ type: "tableCell",content: [para(value)] });
    const row = (...values: string[]) => ({ type: "tableRow",content: values.map(cell) });
    const value = normalizeConfluenceContent(doc(
      { type: "heading",attrs: { level: 2 },content: [text("Heading")] },
      { type: "bulletList",content: [{ type: "listItem",content: [para("First")] }] },
      { type: "table",content: [row("Column","Value"),row("Item","42")] },
      { type: "codeBlock",content: [text("console.log(1)")] },
      { type: "paragraph",content: [{ ...text("Read more"),marks: [{ type: "link",attrs: { href: "https://example.test" } }] }] },
      { type: "extension",content: [para("Do not process")] }, { type: "media",attrs: { url: "https://external.test" } }
    ));
    for (const part of ["## Heading","- First","| Item | 42 |","console.log(1)","Read more [link]"]) expect(value).toContain(part);
    expect(value).not.toMatch(/example.test|external.test|Do not process/u);
  });

  it("rejects bad structure and excessive content", () => {
    expect(() => normalizeConfluenceContent("{")).toThrow("malformed-response");
    expect(() => normalizeConfluenceContent(doc({ type: "heading",attrs: { level: 9 } }))).toThrow("malformed-response");
    expect(() => normalizeConfluenceContent(doc(...Array(12).fill(para("x".repeat(1400)))))).toThrow("response-limit");
  });
});
