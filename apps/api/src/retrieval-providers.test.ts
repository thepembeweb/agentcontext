import { describe,expect,it,vi } from "vitest";
import { createEmbeddingProvider } from "@agentcontext/adapters-openai";
import { embeddingV1,voyageV1 } from "@agentcontext/domain";
import { createVoyageReranker } from "./voyage-reranker";

const vector = (n: number) => Array<number>(embeddingV1.dimensions).fill(n);
const signal = () => AbortSignal.timeout(3000);
const reply = (body: unknown) => vi.fn<typeof fetch>(async () => Response.json(body));
describe("production provider transports",() => {
  it("uses the official embedding SDK and remaps the complete indexed response",async () => {
    const dispatch = reply({ model: embeddingV1.model,usage: { prompt_tokens: 5 },data: [
      { index: 1,embedding: vector(2) },{ index: 0,embedding: vector(1) }] });
    const provider = createEmbeddingProvider(() => "fixture",dispatch);
    expect(await provider.embed(["first","second"],signal())).toEqual({ vectors: [vector(1),vector(2)],tokens: 5 });
    const [url,init] = dispatch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/embeddings");
    expect(JSON.parse(String(init?.body))).toMatchObject({ input: ["first","second"],dimensions: 1536,encoding_format: "float" });
  });
  it("rejects malformed dimensions, mapping, model, missing and oversized envelopes",async () => {
    for (const raw of [{ model: embeddingV1.model,data: [] },{ model: "other",data: [{ index: 0,embedding: vector(1) }] },
      { model: embeddingV1.model,data: [{ index: 1,embedding: vector(1) }] },{ model: embeddingV1.model,data: [{ index: 0,embedding: [1] }] },
      { model: embeddingV1.model,data: [{ index: 0,embedding: vector(1) },{ index: 0,embedding: vector(2) }] },{ extra: "x".repeat(600000) }]) {
      await expect(createEmbeddingProvider(() => "private-key",reply(raw)).embed(["protected"],signal())).rejects.toThrow("Embedding response");
    }
  });
  it("maps Voyage indexes and never requests document echoes or truncation",async () => {
    const dispatch = reply({ model: voyageV1.model,data: [{ index: 1,relevance_score: 0.9 },{ index: 0,relevance_score: 0.1 }] });
    const result = await createVoyageReranker(() => "fixture",dispatch).rank("q",["a","b"],signal());
    expect(result).toEqual({ order: [{ index: 1,score: 0.9 },{ index: 0,score: 0.1 }],tokens: null });
    expect(JSON.parse(String(dispatch.mock.calls[0]![1]?.body))).toMatchObject({ truncation: false,return_documents: false });
  });
  it("fails closed on duplicate, missing and out-of-range Voyage mappings",async () => {
    for (const indexes of [[1,1],[0],[0,2]]) {
      const dispatch = reply({ model: voyageV1.model,data: indexes.map(index => ({ index,relevance_score: 1 })) });
      await expect(createVoyageReranker(() => "fixture",dispatch).rank("q",["a","b"],signal())).rejects.toThrow("Voyage response");
      expect(dispatch).toHaveBeenCalledTimes(1);
    }
  });
  it("rejects absent credentials at composition",() => {
    expect(() => createEmbeddingProvider(() => undefined)).toThrow();
    expect(() => createVoyageReranker(() => undefined)).toThrow();
  });
});
