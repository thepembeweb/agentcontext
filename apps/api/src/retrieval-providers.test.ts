import { describe,expect,it,vi } from "vitest";
import { createEmbeddingProvider } from "@agentcontext/adapters-openai";
import { embeddingV1,voyageV1 } from "@agentcontext/domain";
import { createVoyageReranker,VoyageRerankError,type VoyageFailure } from "./voyage-reranker";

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
      await expect(createVoyageReranker(() => "fixture",dispatch).rank("q",["a","b"],signal())).rejects.toMatchObject({
        diagnostic: { stage: "mapping",classification: "invalid_candidate_mapping",httpStatus: 200 }
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
    }
  });
  it("rejects absent credentials at composition",() => {
    expect(() => createEmbeddingProvider(() => undefined)).toThrow();
    expect(() => createVoyageReranker(() => undefined)).toThrow();
  });
});

const secret = "secret-key-canary-4d7c";
const privateQuery = "private-query-canary-1951";
const privateCandidate = "private-candidate-canary-0af3";
const rawError = "raw-provider-error-canary-d17c";
const replyHeaders = { "x-request-id": secret,"x-private": privateCandidate };
const validVoyage = { model: voyageV1.model,data: [{ index: 0,relevance_score: 0.75 }],usage: { total_tokens: 9 } };

async function expectVoyageFailure(dispatch: typeof fetch,expected: Partial<VoyageFailure>,parent = signal()) {
  const result = await createVoyageReranker(() => secret,dispatch).rank(privateQuery,[privateCandidate],parent)
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(VoyageRerankError);
  const error = result as VoyageRerankError;
  expect(error.diagnostic).toMatchObject(expected);
  expect(error.cause).toBeUndefined();
  const logged = [String(error),error.stack,JSON.stringify(error)].join("\n");
  for (const canary of [secret,privateQuery,privateCandidate,rawError]) expect(logged).not.toContain(canary);
}

describe("Voyage rerank diagnostics",() => {
  it.each([
    [400,"invalid_request"],[401,"authentication_rejected"],[402,"billing_restricted"],
    [403,"permission_rejected"],[404,"unexpected_http_status"],[429,"rate_limited"],
    [500,"provider_server_failure"],[503,"provider_server_failure"],[504,"provider_server_failure"]
  ] as const)("classifies HTTP %i without reflecting its error body or correlation header",async (httpStatus,classification) => {
    const cancel = vi.fn();
    const body = new ReadableStream({ start: controller => controller.enqueue(new TextEncoder().encode(rawError)),cancel },{ highWaterMark: 0 });
    const dispatch = vi.fn<typeof fetch>(async () => new Response(body,{ status: httpStatus,headers: replyHeaders }));
    await expectVoyageFailure(dispatch,{ stage: "http",classification,httpStatus,requestIdSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(cancel).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("classifies transport rejection before and after response headers",async () => {
    const dispatch = vi.fn<typeof fetch>(async () => { throw new Error(rawError); });
    await expectVoyageFailure(dispatch,{ stage: "request",classification: "transport_failure",httpStatus: null });
    expect(dispatch).toHaveBeenCalledOnce();
    await expectVoyageFailure(async () => new Response(new ReadableStream({
      start: controller => controller.error(new Error(rawError))
    })),{ stage: "body",classification: "transport_failure",httpStatus: 200 });
  });

  it("classifies timeouts before and after response headers without leaking abort reasons",async () => {
    const before = new AbortController();
    await expectVoyageFailure(async () => {
      before.abort(new DOMException(rawError,"TimeoutError"));
      throw new Error(rawError);
    },{ stage: "request",classification: "deadline_exceeded",httpStatus: null },before.signal);
    const after = new AbortController();
    await expectVoyageFailure(async () => new Response(new ReadableStream({
      pull: () => after.abort(new DOMException(rawError,"TimeoutError"))
    },{ highWaterMark: 0 })),{ stage: "body",classification: "deadline_exceeded",httpStatus: 200 },after.signal);
  });

  it("keeps invalid JSON and oversized bodies distinct",async () => {
    await expectVoyageFailure(async () => new Response("invalid JSON "+rawError,{ headers: replyHeaders }),
      { stage: "json",classification: "invalid_json",httpStatus: 200 });
    await expectVoyageFailure(async () => new Response("x",{ headers: { "content-length": "524289" } }),
      { stage: "body",classification: "invalid_response_body",httpStatus: 200 });
  });

  it.each([
    [{ ...validVoyage,data: [{ index: 0,relevance_score: rawError }] },"schema","invalid_response_schema"],
    [{ ...validVoyage,model: secret },"model","unexpected_model"],
    [{ ...validVoyage,data: [{ index: -1,relevance_score: 1 }] },"mapping","invalid_candidate_mapping"],
    [{ ...validVoyage,data: [{ index: 1,relevance_score: 1 }] },"mapping","invalid_candidate_mapping"],
    [{ ...validVoyage,usage: { total_tokens: rawError } },"usage","invalid_usage"],
    [{ ...validVoyage,usage: { total_tokens: -1 } },"usage","invalid_usage"],
    [{ ...validVoyage,usage: {} },"usage","invalid_usage"]
  ] as const)("classifies malformed successful responses (%o)",async (body,stage,classification) => {
    await expectVoyageFailure(async () => Response.json(body,{ headers: replyHeaders }),{ stage,classification,httpStatus: 200 });
  });

});
