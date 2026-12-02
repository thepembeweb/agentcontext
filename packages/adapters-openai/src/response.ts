import { fitsUtf8, guardrailLimits } from "@agentcontext/domain";
import type { ModelUsage, ProviderModelAttempt, ProviderModelOutcome } from "@agentcontext/domain";
import { ModelCallIdDto, ModelJsonDto, ModelUsageDto, ToolArgumentsDto } from "@agentcontext/contracts/model-gateway";
import { costMicros, modelId } from "./catalog";
import { record } from "./schema";
import type { translate } from "./request";

type Request = ReturnType<typeof translate>;
export const invalid = (): ProviderModelOutcome => ({ kind: "failure", code: "invalid_provider_response" });

export function usageOf(raw: unknown): ModelUsage | undefined {
  if (!record(raw)) return;
  const input = raw.input_tokens_details, output = raw.output_tokens_details;
  if ((input != null && !record(input)) || (output != null && !record(output))) return;
  const result = ModelUsageDto.safeParse({
    inputTokens: raw.input_tokens, outputTokens: raw.output_tokens, totalTokens: raw.total_tokens,
    ...(input?.cached_tokens !== undefined && { cachedInputTokens: input.cached_tokens }),
    ...(output?.reasoning_tokens !== undefined && { reasoningTokens: output.reasoning_tokens }), provenance: "provider-reported"
  });
  if (!result.success) return;
  const u = result.data;
  const cost = u.inputTokens > 0 && u.cachedInputTokens === undefined ? undefined :
    costMicros(modelId, u.inputTokens, u.outputTokens, u.cachedInputTokens ?? 0);
  return { ...u, ...(cost !== undefined && { costUsdMicros: cost }) };
}

function outcome(raw: Record<string, unknown>, req: Request): ProviderModelOutcome {
  if (raw.object !== "response" || raw.model !== req.body.model || (raw.service_tier != null && raw.service_tier !== "default")) return invalid();
  if (raw.status === "failed" && record(raw.error)) return { kind: "failure", code: failureCode(raw.error.code) };
  if (raw.status === "incomplete") {
    const reason = record(raw.incomplete_details) && raw.incomplete_details.reason;
    return { kind: "incomplete", reason: reason === "max_output_tokens" ? "length" : reason === "content_filter" ? "content-filter" : "unknown" };
  }
  if (raw.status !== "completed" || !Array.isArray(raw.output) || raw.output.length > 128 || raw.error != null) return invalid();
  const calls: Extract<ProviderModelOutcome, { kind: "tool-calls" }>["calls"][number][] = [];
  const ids = new Set<string>();
  let text = "", refused = false, commentary = false, finalText = false;
  for (const item of raw.output) {
    if (!record(item) || (item.status !== undefined && item.status !== "completed")) return invalid();
    if (item.type === "reasoning") {
      if (req.body.reasoning?.effort === "none") return invalid();
      continue;
    }
    if (item.type === "function_call") {
      const tool = typeof item.name === "string" && req.names.get(item.name);
      const id = ModelCallIdDto.safeParse(item.call_id);
      if (!tool || !id.success || ids.has(id.data) || calls.length >= guardrailLimits.proposals ||
          typeof item.arguments !== "string" || !fitsUtf8(item.arguments, guardrailLimits.argumentBytes)) return invalid();
      ids.add(id.data);
      const args = ToolArgumentsDto.safeParse(JSON.parse(item.arguments));
      if (!args.success) return invalid();
      calls.push({ id: id.data, tool, arguments: args.data });
      continue;
    }
    if (item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content) ||
        (item.phase != null && item.phase !== "commentary" && item.phase !== "final_answer")) return invalid();
    commentary ||= item.phase === "commentary";
    finalText ||= item.phase === "final_answer";
    for (const part of item.content) {
      if (!record(part)) return invalid();
      if (part.type === "refusal" && typeof part.refusal === "string") refused = true;
      else if (part.type === "output_text" && typeof part.text === "string" && text.length + part.text.length <= guardrailLimits.providerBytes) text += part.text;
      else return invalid();
    }
  }
  if (!fitsUtf8(text, guardrailLimits.providerBytes)) return invalid();
  if (refused) return text || calls.length ? invalid() : { kind: "refusal" };
  if (calls.length) return finalText ? invalid() : { kind: "tool-calls", calls, ...(text && { text }) };
  if (!text || commentary) return invalid();
  if (!req.output) return { kind: "text", text };
  const parsed: unknown = JSON.parse(text);
  if (req.output.wrapped && (!record(parsed) || Object.keys(parsed).length !== 1 || !("value" in parsed))) return invalid();
  const json = ModelJsonDto.safeParse(req.output.wrapped && record(parsed) ? parsed.value : parsed);
  return json.success ? { kind: "structured", value: json.data } : invalid();
}

export function normalise(raw: unknown, request: Request): ProviderModelAttempt {
  if (!record(raw)) return { outcome: invalid() };
  const reported = usageOf(raw.usage);
  // A mismatched model or tier has no price in this registry. Keep its observed token counts.
  const usage = reported && (raw.model !== modelId || (raw.service_tier != null && raw.service_tier !== "default"))
    ? { ...reported, costUsdMicros: undefined } : reported;
  try {
    return { usage, outcome: !usage && raw.usage != null ? invalid() : outcome(raw, request) };
  } catch {
    return { usage, outcome: invalid() };
  }
}

type FailureCode = Extract<ProviderModelOutcome, { kind: "failure" }>["code"];
export function failureCode(code: unknown, status?: number): FailureCode {
  if (status === 401 || status === 403) return "permanent_provider_failure";
  if (code === "insufficient_quota" || code === "billing_hard_limit_reached" || code === "usage_limit_reached") return "permanent_provider_failure";
  if (code === "model_not_found" || status === 404) return "provider_unavailable";
  if (code === "context_length_exceeded" || status === 400 || status === 422) return "invalid_request";
  if (code === "rate_limit_exceeded" || status === 429) return "rate_limited";
  if (code === "server_error" || (status !== undefined && status >= 500 && status < 600)) return "transient_provider_failure";
  if (status === 408) return "timeout";
  return "permanent_provider_failure";
}

export function retryHint(headers: Headers | undefined, now: number): number | undefined {
  if (!headers) return;
  const ms = headers.get("retry-after-ms"), seconds = headers.get("retry-after");
  let delay: number;
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms)) delay = Number(ms);
  else if (seconds && /^\d+(\.\d+)?$/.test(seconds)) delay = Number(seconds) * 1000;
  else if (seconds && /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(seconds)) delay = Date.parse(seconds) - now;
  else return;
  if (!Number.isNaN(delay)) return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Math.max(0, delay)));
}
