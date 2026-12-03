import OpenAI from "openai";
import { z } from "zod";
import { embeddingV1,embeddingProfiles, tokenBound, validVector } from "@agentcontext/domain";
import type { EmbeddingProvider } from "@agentcontext/ports";
import { readResponseBody } from "./response-body";

const envelope = z.object({ model: z.literal(embeddingV1.model), data: z.array(z.object({
  index: z.number().int().nonnegative(), embedding: z.array(z.number().finite()).max(embeddingV1.dimensions)
})).max(embeddingV1.batchSize), usage: z.object({ prompt_tokens: z.number().int().nonnegative().safe() }).optional() });

// Provider errors can include request content and headers. Preserve only the public classification.
function embeddingFailure(error: unknown,signal: AbortSignal) {
  return new Error(signal.aborted ? "Embedding deadline exceeded" :
    error instanceof OpenAI.APIError && error.status === 429 ? "Embedding rate limited" : "Embedding response unavailable or invalid");
}

export function createEmbeddingProvider(credential: () => string | undefined, dispatch = globalThis.fetch,
  profile: keyof typeof embeddingProfiles = "native"): EmbeddingProvider {
  const configuration = embeddingProfiles[profile];
  const apiKey = credential();
  if (!apiKey || !/^\S+$/u.test(apiKey) || process.env.OPENAI_CUSTOM_HEADERS) throw new Error("Invalid embedding configuration");
  const client = new OpenAI({ apiKey, baseURL: "https://api.openai.com/v1", adminAPIKey: null, organization: null,
    project: null, webhookSecret: null, logLevel: "off", maxRetries: 0, fetchOptions: { redirect: "error" } });
  return { configuration, async embed(texts, parent) {
    const input = [...texts];
    if (!input.length || input.length > embeddingV1.batchSize || input.some(t => !t.length || tokenBound(t) > embeddingV1.maxInput) ||
        process.env.OPENAI_CUSTOM_HEADERS) throw new Error("Invalid embedding input");
    const signal = AbortSignal.any([parent,AbortSignal.timeout(10000)]);
    try {
      const scoped = client.withOptions({ fetch: async (url,init) => {
        const response = await dispatch(url,init);
        if (!response.ok) { void response.body?.cancel(); return new Response(null,{ status: response.status }); }
        return response;
      } });
      const response = await scoped.embeddings.create({ input, model: configuration.model, dimensions: configuration.dimensions,
        encoding_format: "float" }, { signal }).asResponse();
      const raw = envelope.parse(JSON.parse(await readResponseBody(response,signal,() => signal.throwIfAborted())));
      const data = raw.data.sort((a,b) => a.index-b.index);
      if (data.length !== input.length || data.some((item,i) => item.index !== i || !validVector(item.embedding,configuration.dimensions)))
        throw new Error();
      return { vectors: data.map(item => item.embedding), tokens: raw.usage?.prompt_tokens ?? null };
    } catch (error) { throw embeddingFailure(error,signal); }
  } };
}
