import { describe,expect,it,vi } from "vitest";
import { embeddingV1,type KnowledgeChunk,type KnowledgeDocument } from "@agentcontext/domain";
import type { SearchScope } from "@agentcontext/ports";
import { ProductionRanker } from "./production-ranking";

function fixture() {
  const doc = { id: "doc",organisationId: "org",collectionId: "col",workspaceId: "ws",searchableRevisionId: "rev" } as KnowledgeDocument;
  const chunk: KnowledgeChunk = { id: "chunk",documentId: doc.id,collectionId: doc.collectionId,workspaceId: "ws",revisionId: "rev",
    publicationId: "pub",ordinal: 0,metadata: { title: "Journal" },headingPath: [],provenance: [],content: "approved material",
    contentHash: "a".repeat(64),embeddingReference: null,indexVersion: "markdown-v1" };
  const member = { generationId: "generation",chunk };
  let now = 0,valid = true,id = 0;
  const settle = vi.fn(async (_id: string,_tokens: number | null,_success: boolean) => {});
  const store = { pinProfile: async () => "balanced-v1",pin: async () => [member],permit: vi.fn(async () => {}),
    issue: vi.fn(async (id: string) => ({ settle: (tokens: number | null,success: boolean) => settle(id,tokens,success) })),settle };
  const hit = { generationId: member.generationId,chunkId: chunk.id,score: 12 };
  const vector = Array<number>(1536).fill(0.5);
  const search = { lexical: vi.fn(async (_s: SearchScope) => [hit]),vector: vi.fn(async (_s: SearchScope) => [hit]) };
  const embedding = { configuration: embeddingV1,embed: vi.fn(async () => ({ vectors: [vector],tokens: 2 })) };
  const voyage = { rank: vi.fn(async () => ({ order: [{ index: 0,score: 0.8 }],tokens: 8 })) };
  const check = async () => { if (!valid) throw new Error("Authority changed"); };
  const ranker = new ProductionRanker({ store,search,embedding,voyage,defaultTier: "balanced",ids: { next: () => "op"+ ++id },
    monotonic: () => now,narrow: () => {},remainingAuthorityMs: () => 10000,organisationId: "org",workspaceId: "ws",disclose: check });
  const run = () => ranker.rank([doc],["pub"],{ query: "journal",strategy: "hybrid",rerank: true,topK: 1 },check,0);
  return { ranker,doc,run,search,embedding,voyage,store,hit,expire: () => { now = 13000; },revoke: () => { valid = false; } };
}
describe("production ranking boundaries",() => {
  it("passes the same exact scope to both search stages and settles both provider attempts",async () => {
    const f = fixture(), result = await f.run();
    const scope = f.search.lexical.mock.calls[0]![0];
    expect(scope).toEqual(f.search.vector.mock.calls[0]![0]);
    expect(scope.members).toMatchObject([{ documentId: "doc",revisionId: "rev",generationId: "generation",chunkId: "chunk" }]);
    expect(result.production).toMatchObject({ requests: 2,reservedMicroUsd: 2,estimatedMicroUsd: 2,reranker: "voyage-lite-v1" });
    expect(f.store.issue).toHaveBeenCalledTimes(2);
    expect(f.store.settle).toHaveBeenCalledTimes(2);
  });
  it("withholds foreign search identities before external reranking",async () => {
    const f = fixture();
    f.search.lexical.mockResolvedValue([{ ...f.hit,generationId: "foreign" }]);
    await expect(f.run()).rejects.toThrow();
    expect(f.voyage.rank).not.toHaveBeenCalled();
  });
  it("rechecks expiry and withdrawal before reranking and before disclosure",async () => {
    for (const stage of ["lexical","voyage"] as const) {
      const f = fixture();
      if (stage === "lexical") f.search.lexical.mockImplementation(async () => { f.revoke(); return [f.hit]; });
      else f.voyage.rank.mockImplementation(async () => { f.revoke(); return { order: [{ index: 0,score: 1 }],tokens: 7 }; });
      await expect(f.run()).rejects.toThrow("Authority changed");
      if (stage === "lexical") expect(f.voyage.rank).not.toHaveBeenCalled();
    }
  });
  it("captures caller-owned commands before asynchronous admission",async () => {
    const f = fixture();
    const command = { query: "journal",strategy: "vector" as const,rerank: false,topK: 1 };
    const pending = f.ranker.rank([f.doc],["pub"],command,async () => {},0);
    command.query = "unapproved";
    command.topK = 0;
    expect((await pending).results).toHaveLength(1);
    expect(f.embedding.embed).toHaveBeenCalledWith(["journal"],expect.any(AbortSignal));
  });
  it("withholds a provider request when distribution is revoked during reservation",async () => {
    const f = fixture();
    f.store.permit.mockResolvedValueOnce().mockRejectedValueOnce(new Error("distribution withdrawn"));
    await expect(f.run()).rejects.toThrow("distribution withdrawn");
    expect(f.embedding.embed).not.toHaveBeenCalled();
    expect(f.store.settle).toHaveBeenCalledWith("op1",0,false);
  });
  it("preserves unknown cost after provider failure and fails the requested strategy",async () => {
    const f = fixture(); f.voyage.rank.mockRejectedValue(new Error("unavailable"));
    await expect(f.run()).rejects.toThrow("unavailable");
    expect(f.store.settle).toHaveBeenLastCalledWith("op2",null,false);
    expect(f.voyage.rank).toHaveBeenCalledTimes(1);
  });
  it("rejects expiry, missing distribution rights and oversized input before paid issue",async () => {
    const f = fixture(); f.expire();
    await expect(f.run()).rejects.toThrow("deadline");
    expect(f.store.issue).not.toHaveBeenCalled();
    const denied = fixture(); denied.store.permit.mockRejectedValue(new Error("distribution denied"));
    await expect(denied.run()).rejects.toThrow("distribution denied");
    expect(denied.embedding.embed).not.toHaveBeenCalled();
    const large = fixture();
    await expect(large.ranker.rank([large.doc],["pub"],{ query: "🙂".repeat(600),strategy: "vector",topK: 1 },async () => {},0)).rejects.toThrow();
    expect(large.store.issue).not.toHaveBeenCalled();
  });
});
