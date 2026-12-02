import type { ModelCapabilities, ModelExposure } from "@agentcontext/domain";

export const modelId = "gpt-5.4-nano-2026-03-17";
export const profile = Object.freeze({
  providerId: "openai", modelId, version: 1, contextTokens: 400_000, maxInputTokens: 272_000,
  pricingVersion: "openai-standard-2026-12-02-v1", currency: "USD", verified: "2026-12-02",
  source: "https://developers.openai.com/api/docs/models/gpt-5.4-nano",
  // Nano-USD per token. Rates apply to Standard processing at the global endpoint.
  input: 200, cached: 20, output: 1250
});
export function capabilities(provider: string, model: string): ModelCapabilities | null {
  return provider === profile.providerId && model === modelId ? {
    maxOutputTokens: 128_000, reasoningEfforts: ["low", "medium", "high"],
    generationParameters: ["temperature", "topP"], structuredOutput: true, toolCalling: true
  } : null;
}

export function costMicros(model: string, input: number, output: number, cached: number): number | undefined {
  if (model !== modelId || ![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return;
  const nanos = BigInt(input - cached) * BigInt(profile.input) + BigInt(cached) * BigInt(profile.cached) +
    BigInt(output) * BigInt(profile.output);
  const micros = (nanos + 999n) / 1000n;
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : undefined;
}
export function quote(provider: string, model: string): ModelExposure | null {
  if (!capabilities(provider, model)) return null;
  return { maxInputTokens: profile.maxInputTokens, maxBaseCostUsdMicros: costMicros(model, profile.maxInputTokens, 0, 0),
    maxOutputTokenCostUsdMicros: Math.ceil(profile.output / 1000) };
}
