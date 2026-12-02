import OpenAI from "openai";
import { DefaultModelGateway } from "@agentcontext/application";
import { ModelGatewayCodecs } from "@agentcontext/contracts/model-gateway";
import type { ProviderModelRequest, ProviderModelAttempt } from "@agentcontext/domain";
import type { Clock, CompositionDefinitions, ModelProviderAdapter, ModelScheduler, ModelSchemaRegistry } from "@agentcontext/ports";
import { capabilities, profile, quote } from "./catalog";
import { translate } from "./request";
import { record } from "./schema";
import { failureCode, invalid, normalise, retryHint, usageOf } from "./response";
export { capabilities, modelId, profile, quote } from "./catalog";

export type CredentialSource = () => string | undefined;
export const environmentCredential: CredentialSource = () => process.env.OPENAI_API_KEY;

interface Options {
  credential: CredentialSource;
  clock: Clock;
  schemas: ModelSchemaRegistry;
  /** Trusted transport seam for deterministic server conformance. */
  fetch?: typeof globalThis.fetch;
}

export function createOpenAIAdapter(options: Options): ModelProviderAdapter {
  let client: OpenAI;
  try {
    const apiKey = options.credential();
    if (!apiKey || !/^\S+$/.test(apiKey) || process.env.OPENAI_CUSTOM_HEADERS) throw new Error();
    client = new OpenAI({ apiKey, adminAPIKey: null, baseURL: "https://api.openai.com/v1", project: null,
      organization: null, webhookSecret: null, logLevel: "off", maxRetries: 0, timeout: 30_000,
      fetchOptions: { redirect: "error" }, ...(options.fetch && { fetch: options.fetch }) });
  } catch { throw new Error("Invalid trusted OpenAI server configuration"); }

  function validate(request: ProviderModelRequest) {
    if (request.maxOutputTokens < 16) return "budget_exhausted" as const;
    try { translate(request, options.schemas); return null; }
    catch { return "unsupported_model_configuration" as const; }
  }
  return {
    estimate: request => request.model.providerConfigurationVersion === profile.version ? quote(request.model.providerId, request.model.modelId) : null,
    validate,
    async invoke(request, control): Promise<ProviderModelAttempt> {
      if (control.signal.aborted) return { outcome: { kind: "failure", code: "cancelled" } };
      if (!(control.timeoutMs > 0)) return { outcome: { kind: "failure", code: "timeout" } };
      let translated: ReturnType<typeof translate>;
      try { translated = translate(request, options.schemas); }
      catch { return { outcome: { kind: "failure", code: "unsupported_model_configuration" } }; }
      const timeout = Math.min(control.timeoutMs, 30_000);
      const deadlineSignal = AbortSignal.timeout(Math.ceil(timeout));
      const signal = AbortSignal.any([control.signal, deadlineSignal]);
      try {
        const response = await client.responses.create(translated.body, {
          maxRetries: 0, signal, timeout
        }).asResponse();
        const raw: unknown = await response.json();
        if (deadlineSignal.aborted) return { outcome: { kind: "failure", code: "timeout" } };
        if (control.signal.aborted) return { outcome: { kind: "failure", code: "cancelled" } };
        return normalise(raw, translated);
      } catch (error) {
        if (error instanceof SyntaxError) return { outcome: invalid() };
        const code = control.signal.aborted ? "cancelled" : deadlineSignal.aborted ? "timeout" :
          error instanceof OpenAI.APIUserAbortError ? "cancelled" :
          error instanceof OpenAI.APIConnectionTimeoutError ? "timeout" : error instanceof OpenAI.APIError
            ? failureCode(error.code, error.status) : "permanent_provider_failure";
        const delay = error instanceof OpenAI.APIError && (code === "rate_limited" || code === "transient_provider_failure")
          ? retryHint(error.headers, options.clock.now().getTime()) : undefined;
        const usage = error instanceof OpenAI.APIError && record(error.error) ? usageOf(error.error.usage) : undefined;
        return { outcome: { kind: "failure", code, ...(delay !== undefined && { retryAfterMs: delay }) }, usage };
      }
    }
  };
}

/** Explicit server composition. The caller supplies its authorised tool catalogue and versioned schemas. */
export function createOpenAIGateway(options: Options & {
  scheduler: ModelScheduler;
  tools: Pick<CompositionDefinitions, "findTool">;
}) {
  const adapter = createOpenAIAdapter(options);
  return new DefaultModelGateway({ clock: options.clock, scheduler: options.scheduler, codecs: ModelGatewayCodecs,
    providers: new Map([["openai", adapter]]), schemas: options.schemas,
    catalog: { findModelCapabilities: async (p, m) => capabilities(p, m), findTool: ref => options.tools.findTool(ref) }
  });
}
