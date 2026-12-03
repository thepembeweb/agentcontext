import { describe,expect,it } from "vitest";
import type { DocumentRevision,KnowledgeDocument,Publication } from "./index";
import { chunkingV1,fuseRanks,productionChunks,tokenBound } from "./production-retrieval";

const document = { id: "doc",organisationId: "org",workspaceId: "ws",collectionId: "col",title: "Fixture" } as KnowledgeDocument;
const publication = { id: "pub",workspaceId: "ws",documentId: "doc",revisionId: "rev" } as Publication;
const revision = (markdown: string) => ({ id: "rev",workspaceId: "ws",documentId: "doc",markdown,provenance: [] } as unknown as DocumentRevision);
const config = { ...chunkingV1,target: 40,maximum: 64,overlap: 8 };

describe("versioned Markdown coverage",() => {
  for (const markdown of ["short","# Title\n\n## Nested\n\nParagraph\n","- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |",
    "# Section\n\n```ts\n# not a heading\n\ncode line\n```\n","🙂漢字".repeat(40),"x".repeat(500),"x".repeat(64),"x".repeat(65)]) {
    it("covers the complete revision "+markdown.slice(0,10),async () => {
      const chunks = await productionChunks(document,revision(markdown),publication,config);
      expect(await productionChunks(document,revision(markdown),publication,config)).toEqual(chunks);
      let covered = 0;
      for (const c of chunks) {
        const start = Number(c.metadata.start),end = Number(c.metadata.end);
        expect(start).toBeLessThanOrEqual(covered);
        expect(end).toBeGreaterThan(covered);
        expect(tokenBound(c.content)).toBeLessThanOrEqual(config.maximum);
        expect(c.content).toBe(markdown.slice(start,end));
        expect(tokenBound(markdown.slice(start,covered))).toBeLessThanOrEqual(config.overlap);
        covered = end;
      }
      expect(covered).toBe(markdown.length);
      expect((await productionChunks(document,revision(markdown),publication,{ ...config,version: "markdown-v2" }))[0]!.id).not.toBe(chunks[0]!.id);
    });
  }
  it("rejects empty input and overflow without an incomplete manifest",async () => {
    for (const text of [""," \n","x".repeat(65)]) await expect(productionChunks(document,revision(text),publication,{ ...config,maxChunks: 1 })).rejects.toThrow();
    expect(await productionChunks(document,revision("x".repeat(64)),publication,{ ...config,maxChunks: 1 })).toHaveLength(1);
  });
});
it("fuses one-based ranks, deduplicates within each list and breaks ties by identity",() => {
  const hit = (chunkId: string,score: number) => ({ chunkId,score,generationId: "g" });
  const [a,b] = fuseRanks([hit("a",99),hit("a",98),hit("b",97)],[hit("b",0.9),hit("a",0.7)]);
  expect([a?.chunkId,b?.chunkId]).toEqual(["a","b"]);
  expect(a?.fusion).toBeCloseTo(1/61+1/62);
  expect(a?.lexical).toBe(99);
  expect(fuseRanks([],[])).toEqual([]);
});
