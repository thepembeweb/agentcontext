import { readResponseBody } from "@agentcontext/adapters-openai";
import { retrievalLimits,tokenBound,voyageV1 } from "@agentcontext/domain";
import type { RerankingProvider } from "@agentcontext/ports";
import { z } from "zod";

const responseDto = z.object({ model: z.literal(voyageV1.model), data: z.array(z.object({
  index: z.number().int().nonnegative(), relevance_score: z.number().finite()
})).max(32), usage: z.object({ total_tokens: z.number().int().nonnegative().safe() }).optional() });

export function createVoyageReranker(credential: () => string | undefined, dispatch = globalThis.fetch): RerankingProvider {
  const key = credential();
  if (!key || !/^\S+$/u.test(key)) throw new Error("Invalid Voyage configuration");
  return { async rank(query, documents, parent) {
    const input = [...documents];
    if (!query.trim() || tokenBound(query) > retrievalLimits.queryBytes || !input.length || input.length > 32 ||
        input.some(t => !t.length || tokenBound(t) > retrievalLimits.documentBytes)) throw new Error("Invalid reranker input");
    const signal = AbortSignal.any([parent,AbortSignal.timeout(10000)]);
    try {
      const response = await dispatch("https://api.voyageai.com/v1/rerank", { method: "POST", redirect: "error", signal,
        headers: { Authorization: "Bearer "+key, "Content-Type": "application/json" },
        body: JSON.stringify({ model: voyageV1.model,query,documents: input,top_k: input.length,return_documents: false,truncation: false }) });
      if (!response.ok) { void response.body?.cancel(); throw new Error(); }
      const raw = responseDto.parse(JSON.parse(await readResponseBody(response,signal,() => signal.throwIfAborted())));
      if (raw.data.length !== input.length || raw.data.some(v => v.index >= input.length) ||
          new Set(raw.data.map(v => v.index)).size !== input.length) throw new Error();
      return { order: raw.data.map(v => ({ index: v.index,score: v.relevance_score })), tokens: raw.usage?.total_tokens ?? null };
    } catch { throw new Error(signal.aborted ? "Voyage deadline exceeded" : "Voyage response unavailable or invalid"); }
  } };
}
