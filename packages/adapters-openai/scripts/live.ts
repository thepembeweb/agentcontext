import type { ModelMessage, ModelRequest, VersionedReference } from "@agentcontext/domain";
import { createDemoModelCatalog, demoModelScenario, modelFixtureSchemas } from "@agentcontext/demo-runtime/model-gateway";
import { createOpenAIGateway, environmentCredential, modelId, profile, quote } from "../src/index";
import { costMicros } from "../src/catalog";

function budget(key: string, maximum: number) {
  const value = Number(process.env[key]);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error("Invalid approved " + key);
  return value;
}

function requireOperatorSettings() {
  if (process.env.AGENTCONTEXT_OPENAI_LIVE !== "1") throw new Error("Explicit AGENTCONTEXT_OPENAI_LIVE=1 required");
  if (process.env.AGENTCONTEXT_OPENAI_MODEL !== modelId) throw new Error("Explicit allowlisted snapshot required");
  if (!environmentCredential()) throw new Error("Trusted OPENAI_API_KEY required");
}

async function main() {
  requireOperatorSettings();
  let tokens = budget("AGENTCONTEXT_OPENAI_TOKEN_BUDGET", 1_400_000);
  let micros = budget("AGENTCONTEXT_OPENAI_COST_MICROS", 300_000);
  const gateway = createOpenAIGateway({ clock: { now: () => new Date() }, credential: environmentCredential,
    tools: createDemoModelCatalog(), schemas: modelFixtureSchemas, scheduler: { schedule(ms, fn) {
      const timer = setTimeout(fn, ms); return () => clearTimeout(timer);
    } } });
  const exposure = quote("openai", modelId)!;
  const cap = 512, timeoutMs = 20_000;
  const base = demoModelScenario("single-tool", "openai-conformance", "probe").request;
  const model = { providerId: "openai", modelId, providerConfigurationVersion: profile.version, maxOutputTokens: cap };
  let started = 0;
  const user = (text: string): ModelMessage[] => [{ role: "user", text }];
  async function probe(name: string, messages: ModelMessage[], tools: readonly VersionedReference[] = [],
    structured = false, reasoning = false) {
    requireOperatorSettings();
    if (++started > 5 || tokens < exposure.maxInputTokens + cap ||
        micros < exposure.maxBaseCostUsdMicros! + cap * exposure.maxOutputTokenCostUsdMicros!) throw new Error("Insufficient approved probe budget");
    const request: ModelRequest = { ...base, modelCallId: name, messages, tools,
      composition: { ...base.composition, executionLimits: { ...base.composition.executionLimits,
        maxTotalTokens: tokens, maxCostUsdMicros: micros, maxDurationMs: timeoutMs, maxRetries: 0 },
        modelConfiguration: { ...model, ...(structured && { outputSchema: { id: "schema-investigation-findings", version: 1 } }),
          ...(reasoning && { reasoningEffort: "low" as const }) } } };
    const controls = { policy: { maxRetries: 0, timeoutMs }, remaining: { maxTotalTokens: tokens, maxCostUsdMicros: micros } };
    if (name === "text") {
      const stopped = await gateway.invoke(request, { ...controls, signal: AbortSignal.abort() });
      if (stopped.attempts.length || stopped.outcome.kind !== "failure" || stopped.outcome.code !== "cancelled") throw new Error("Cancellation preflight failed");
    }
    const result = await gateway.invoke(request, controls);
    const u = result.usage;
    const settled = result.usageComplete && u && u.costUsdMicros !== undefined && Number.isSafeInteger(u.costUsdMicros) &&
      result.attempts.length === 1 && u.inputTokens <= exposure.maxInputTokens && u.outputTokens <= cap &&
      u.costUsdMicros <= exposure.maxBaseCostUsdMicros! + u.outputTokens * exposure.maxOutputTokenCostUsdMicros! &&
      u.costUsdMicros === costMicros(modelId, u.inputTokens, u.outputTokens, u.cachedInputTokens ?? 0);
    if (settled) {
      tokens -= u.totalTokens;
      micros -= u.costUsdMicros!;
    }
    console.log(JSON.stringify({ probe: name, model: modelId, providerConfigurationVersion: profile.version,
      maxInputTokens: exposure.maxInputTokens, maxOutputTokens: cap, attempts: result.attempts.length, outcome: result.outcome.kind,
      failure: result.outcome.kind === "failure" ? result.outcome.code : undefined,
      input: u?.inputTokens ?? null, output: u?.outputTokens ?? null, cached: u?.cachedInputTokens ?? null,
      reasoning: u?.reasoningTokens ?? null, total: u?.totalTokens ?? null, estimatedUsdMicros: u?.costUsdMicros ?? null,
      remainingTokens: settled ? tokens : null, remainingUsdMicros: settled ? micros : null }));
    if (!settled) throw new Error("Unknown or inconsistent probe spend");
    if (tokens < 0 || micros < 0) throw new Error("Probe budget exceeded");
    return result.outcome;
  }
  if ((await probe("text", user("Say hello in one short sentence."))).kind !== "text") throw new Error("Text probe failed");
  if ((await probe("structured", user("Summarise synthetic p95 of 25 ms using the requested format."), [], true)).kind !== "structured") throw new Error("Structured probe failed");
  const history = user("Use the available function once to read checkout for 15 minutes. After the result, state the synthetic p95.");
  const proposals = await probe("proposal", history, base.tools);
  if (proposals.kind !== "tool-calls" || proposals.calls.length !== 1) throw new Error("Proposal probe failed");
  history.push({ role: "assistant", toolCalls: proposals.calls, text: proposals.text },
    { role: "tool", toolCallId: proposals.calls[0]!.id, value: { p95Ms: 25, synthetic: true, minutes: 15 } });
  if ((await probe("continuation", history)).kind !== "text") throw new Error("Continuation probe failed");
  if ((await probe("reasoning", user("What is seven plus nine? Answer with one number."), [], false, true)).kind !== "text") throw new Error("Reasoning probe failed");
}
main().catch(error => {
  // Only our fixed probe messages may leave this process.
  const safe = error instanceof Error && /^(Explicit |Invalid approved AGENTCONTEXT_|Trusted OPENAI_API_KEY|Insufficient approved|Cancellation preflight|Unknown or inconsistent probe|Probe budget exceeded|(?:Text|Structured|Proposal|Continuation|Reasoning) probe failed)/.test(error.message);
  console.error(safe ? error.message : "OpenAI conformance failed");
  process.exitCode = 1;
});
