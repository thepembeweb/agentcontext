import { createHash } from "node:crypto";
import { InvalidResponseBody,readResponseBody } from "@agentcontext/adapters-openai";
import { retrievalLimits,tokenBound,voyageV1 } from "@agentcontext/domain";
import type { RerankingProvider } from "@agentcontext/ports";
import { z } from "zod";

export const voyageRerankEndpoint = "https://ai.mongodb.com/v1/rerank";

const responseDto = z.object({ model: z.string().min(1), data: z.array(z.object({
  index: z.number().int().nonnegative().safe(), relevance_score: z.number().finite()
})).max(32), usage: z.object({ total_tokens: z.number().int().nonnegative().safe() }).optional() });
const responseUsageDto = responseDto.pick({ model: true,usage: true });

type VoyageStage = "configuration" | "request" | "http" | "body" | "json" | "schema" | "model" | "mapping" | "usage";
type VoyageClassification = "invalid_credentials_configuration" | "invalid_request" | "authentication_rejected" |
  "permission_rejected" | "billing_restricted" | "rate_limited" | "provider_server_failure" | "unexpected_http_status" |
  "transport_failure" | "deadline_exceeded" | "cancelled" | "invalid_response_body" | "invalid_json" |
  "invalid_response_schema" | "unexpected_model" | "invalid_candidate_mapping" | "invalid_usage";

interface VoyageResponseMetadata { httpStatus: number | null; requestIdSha256: string | null }
export interface VoyageFailure extends VoyageResponseMetadata {
  stage: VoyageStage;
  classification: VoyageClassification;
  providerReportedTokens?: number;
}

export class VoyageRerankError extends Error {
  constructor(readonly diagnostic: VoyageFailure) {
    super("Voyage rerank failed ("+diagnostic.stage+"/"+diagnostic.classification+")");
    this.name = "VoyageRerankError";
  }
}

const noResponse = { httpStatus: null,requestIdSha256: null };
const httpFailures: Readonly<Record<number,VoyageClassification>> = {
  400: "invalid_request",401: "authentication_rejected",402: "billing_restricted",403: "permission_rejected",
  422: "invalid_request",429: "rate_limited"
};

function interrupted(signal: AbortSignal,stage: "request" | "body",metadata: VoyageResponseMetadata) {
  const classification = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? "deadline_exceeded" : "cancelled";
  return new VoyageRerankError({ ...metadata,stage,classification });
}

export function createVoyageReranker(credential: () => string | undefined,dispatch = globalThis.fetch,
  observeResponse?: (metadata: VoyageResponseMetadata) => void): RerankingProvider {
  const key = credential();
  if (!key || !/^\S+$/u.test(key))
    throw new VoyageRerankError({ ...noResponse,stage: "configuration",classification: "invalid_credentials_configuration" });
  return { async rank(query, documents, parent) {
    const input = [...documents];
    if (!query.trim() || tokenBound(query) > retrievalLimits.queryBytes || !input.length || input.length > 32 ||
        input.some(t => !t.length || tokenBound(t) > retrievalLimits.documentBytes))
      throw new VoyageRerankError({ ...noResponse,stage: "request",classification: "invalid_request" });
    const signal = AbortSignal.any([parent,AbortSignal.timeout(10000)]);
    if (signal.aborted) throw interrupted(signal,"request",noResponse);
    let response: Response;
    try {
      response = await dispatch(voyageRerankEndpoint, { method: "POST", redirect: "error", signal,
        headers: { Authorization: "Bearer "+key, "Content-Type": "application/json" },
        body: JSON.stringify({ model: voyageV1.model,query,documents: input,top_k: input.length,return_documents: false,truncation: false }) });
    } catch {
      if (signal.aborted) throw interrupted(signal,"request",noResponse);
      throw new VoyageRerankError({ ...noResponse,stage: "request",classification: "transport_failure" });
    }

    const requestId = response.headers.get("x-request-id");
    const metadata = { httpStatus: response.status || null,requestIdSha256: requestId && /^[\w.-]{1,128}$/u.test(requestId)
      ? createHash("sha256").update(requestId).digest("hex") : null };
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      const classification = httpFailures[response.status] ??
        (response.status >= 500 && response.status < 600 ? "provider_server_failure" : "unexpected_http_status");
      throw new VoyageRerankError({ ...metadata,stage: "http",classification });
    }

    let body: string;
    try {
      body = await readResponseBody(response,signal,() => signal.throwIfAborted());
    } catch (error) {
      if (signal.aborted) throw interrupted(signal,"body",metadata);
      const classification = error instanceof InvalidResponseBody && error.reason === "transport"
        ? "transport_failure" : "invalid_response_body";
      throw new VoyageRerankError({ ...metadata,stage: "body",classification });
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new VoyageRerankError({ ...metadata,stage: "json",classification: "invalid_json" });
    }

    const validationError = (stage: VoyageStage,classification: VoyageClassification) => {
      const evidence = responseUsageDto.safeParse(json);
      const tokens = evidence.success && evidence.data.model === voyageV1.model ? evidence.data.usage?.total_tokens : undefined;
      return new VoyageRerankError({ ...metadata,stage,classification,...(tokens !== undefined && { providerReportedTokens: tokens }) });
    };
    const result = responseDto.safeParse(json);
    if (!result.success) {
      const { path } = result.error.issues[0]!;
      if (path[0] === "usage") throw validationError("usage","invalid_usage");
      if (path[0] === "data" && path[2] === "index")
        throw validationError("mapping","invalid_candidate_mapping");
      throw validationError("schema","invalid_response_schema");
    }
    const { model,data,usage } = result.data;
    if (model !== voyageV1.model) throw new VoyageRerankError({ ...metadata,stage: "model",classification: "unexpected_model" });
    if (data.length !== input.length || data.some(v => v.index >= input.length) ||
        new Set(data.map(v => v.index)).size !== input.length)
      throw validationError("mapping","invalid_candidate_mapping");
    observeResponse?.(metadata);
    return { order: data.map(v => ({ index: v.index,score: v.relevance_score })),tokens: usage?.total_tokens ?? null };
  } };
}
