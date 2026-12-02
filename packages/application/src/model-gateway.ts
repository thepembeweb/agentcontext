import { safeTraceObserver } from "@agentcontext/ports/execution";
import { canonicalJson, modelOutputBlock, guardrailLimits, inspectJson, safeContent } from "@agentcontext/domain";
import type {
  ModelAttemptMetadata, ModelCapabilities, ModelExposure, ModelFailureCode, ModelJson, ModelJsonObject, ModelLimits,
  ModelOutcome, ModelRequest, ModelResult, ModelToolCall, ModelToolDefinition, ModelUsage, ProviderModelAttempt,
  ProviderModelRequest, ToolDefinition, VersionedReference
} from "@agentcontext/domain";
import type {
  Clock, CompositionDefinitions, ModelCallControls, ModelGateway, ModelProviderAdapter, ModelScheduler, ModelSchema, ModelSchemaRegistry
} from "@agentcontext/ports";
import { outputAllowance, sumUsage, type RemainingModelBudget } from "./model-budget";
import { ModelDeadline, ModelInterrupted } from "./model-deadline";

type Decoder<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
interface Dependencies {
  readonly clock: Clock;
  readonly scheduler: ModelScheduler;
  readonly catalog: Pick<CompositionDefinitions, "findModelCapabilities" | "findTool">;
  readonly providers: ReadonlyMap<string, ModelProviderAdapter>;
  readonly schemas: ModelSchemaRegistry;
  readonly codecs: {
    readonly request: Decoder<ModelRequest>;
    readonly result: Decoder<ModelResult>;
    readonly limits: Decoder<ModelLimits>;
    readonly capabilities: Decoder<ModelCapabilities>;
    readonly tool: Decoder<ToolDefinition>;
    readonly usage: Decoder<ModelUsage>;
    readonly providerAttempt: Decoder<ProviderModelAttempt>;
    readonly exposure: Decoder<ModelExposure>;
    readonly json: Decoder<ModelJson>;
    readonly jsonObject: Decoder<ModelJsonObject>;
  };
}

type Failure = Extract<ModelOutcome, { kind: "failure" }>;
const failure = (code: ModelFailureCode): Failure => ({ kind: "failure", code });
const MAX_BACKOFF_MS = 2_000;
const retryable = (code: ModelFailureCode) => code === "rate_limited" || code === "transient_provider_failure";

const sameVersion = (left: VersionedReference, right: VersionedReference) =>
  left.id === right.id && left.version === right.version;

interface PreparedCall {
  readonly providerRequest: ProviderModelRequest;
  readonly trustedText: readonly string[];
  readonly toolSchemas: ReadonlyMap<string, ModelSchema>;
  readonly outputSchema: ModelSchema | null;
  readonly historyIds: ReadonlySet<string>;
}

/** Internal reasoning service. Request provenance, authorisation and execution-wide reservations belong to its caller. */
export class DefaultModelGateway implements ModelGateway {
  constructor(private readonly deps: Dependencies) {}

  async invoke(input: ModelRequest, controls: ModelCallControls): Promise<ModelResult> {
    const startedAt = this.now();
    const parsed = this.deps.codecs.request.safeParse(input);
    if (!parsed.success) return { outcome: failure("invalid_request"), attempts: [], usageComplete: false };
    const system = parsed.data.messages.flatMap(message => message.role === "system" ? [message.text] : []);
    const trusted = controls.trustedSystemMessages ?? [];
    if (trusted.length !== system.length || system.some((text, index) => text !== trusted[index])) {
      return { outcome: failure("invalid_request"), attempts: [], usageComplete: false };
    }
    const trustedText = [...trusted];
    const request = structuredClone(parsed.data);
    const policy = this.deps.codecs.limits.safeParse(controls.policy);
    const remaining = this.deps.codecs.limits.safeParse(controls.remaining);
    const attempts: ModelAttemptMetadata[] = [];
    const finish = (outcome: ModelOutcome) => this.finish(request, startedAt, attempts, outcome);
    if (!policy.success || !remaining.success) return finish(failure("invalid_request"));
    if (controls.signal?.aborted) return finish(failure("cancelled"));
    if (controls.executionDeadlineMs !== undefined && !Number.isSafeInteger(controls.executionDeadlineMs)) {
      return finish(failure("invalid_request"));
    }

    const { modelConfiguration: model, executionLimits: pinned } = request.composition;
    const minimum = (field: keyof ModelLimits, ceiling = Infinity) =>
      Math.min(ceiling, request.limits?.[field] ?? Infinity, policy.data[field] ?? Infinity, remaining.data[field] ?? Infinity);
    const budget = { tokens: minimum("maxTotalTokens", pinned.maxTotalTokens), cost: minimum("maxCostUsdMicros", pinned.maxCostUsdMicros) };
    const ceiling = minimum("maxOutputTokens", model.maxOutputTokens);
    const maxRetries = minimum("maxRetries", pinned.maxRetries);
    const duration = minimum("timeoutMs", pinned.maxDurationMs);
    if (duration === 0 || budget.tokens === 0 || budget.cost === 0 || ceiling === 0) return finish(failure("budget_exhausted"));

    const provider = this.deps.providers.get(model.providerId);
    if (!provider) return finish(failure("provider_unavailable"));
    const expiresAt = Math.min(startedAt + duration, controls.executionDeadlineMs ?? Infinity);
    const deadline = new ModelDeadline(this.deps.clock, this.deps.scheduler, expiresAt, controls.signal);
    try {
      const prepared = await deadline.run(() => this.prepare(request, ceiling, trustedText));
      if ("kind" in prepared) return finish(prepared);
      const configurationError = provider.validate?.(structuredClone(prepared.providerRequest));
      if (configurationError) return finish(failure(configurationError));
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        deadline.check();
        const permitted = this.permitAttempt(prepared.providerRequest, provider, budget);
        if ("kind" in permitted) return finish(permitted);
        const incompatible = permitted.request.maxOutputTokens === prepared.providerRequest.maxOutputTokens ? null : provider.validate?.(structuredClone(permitted.request));
        if (incompatible) return finish(failure(incompatible));
        deadline.check();
        const result = await this.dispatch(provider, permitted, prepared, deadline, attempt, budget, controls.dispatchGuard, safeTraceObserver(controls.traceModel, controls.traceModelLost));
        attempts.push(result.metadata);
        deadline.check();
        const { outcome, retryAfterMs } = result;
        if (outcome.kind !== "failure" || !retryable(outcome.code) || attempt > maxRetries ||
            (retryAfterMs ?? 0) > MAX_BACKOFF_MS) return finish(outcome);

        if (budget.tokens <= 0 || budget.cost <= 0 ||
            (permitted.exposure && (outputAllowance(ceiling, budget, permitted.exposure) ?? 0) < 1)) {
          return finish(failure("budget_exhausted"));
        }
        const delay = Math.max(Math.min(MAX_BACKOFF_MS, 100 * 2 ** (attempt - 1)), retryAfterMs ?? 0);
        if (delay >= deadline.remainingMs()) return finish(failure("timeout"));
        await deadline.wait(delay);
      }
      return finish(failure("permanent_provider_failure"));
    } catch (error) {
      return finish(failure(error instanceof ModelInterrupted ? error.code : "permanent_provider_failure"));
    } finally {
      deadline.dispose();
    }
  }

  private async prepare(request: ModelRequest, ceiling: number, trustedText: readonly string[]): Promise<PreparedCall | Failure> {
    const { composition, messages } = request;
    const model = composition.modelConfiguration;
    const capability = this.deps.codecs.capabilities.safeParse(
      await this.deps.catalog.findModelCapabilities(model.providerId, model.modelId));
    if (!capability.success) return failure("unsupported_model_configuration");
    const supported = capability.data;
    if (model.maxOutputTokens > supported.maxOutputTokens ||
        (model.reasoningEffort !== undefined && !supported.reasoningEfforts.includes(model.reasoningEffort)) ||
        (["temperature", "topP"] as const).some((name) =>
          model.generation?.[name] !== undefined && !supported.generationParameters.includes(name)) ||
        (model.outputSchema !== undefined && !supported.structuredOutput) ||
        ((request.tools.length > 0 || messages.some((message) => message.role === "tool")) && supported.toolCalling !== true)) {
      return failure("unsupported_model_configuration");
    }

    const outputSchema = model.outputSchema === undefined ? null : this.deps.schemas.resolve(model.outputSchema);
    if (model.outputSchema !== undefined && !outputSchema) return failure("unsupported_model_configuration");
    const tools: ModelToolDefinition[] = [];
    const toolSchemas = new Map<string, ModelSchema>();
    for (const reference of request.tools) {
      const result = this.deps.codecs.tool.safeParse(await this.deps.catalog.findTool(reference));
      if (!result.success || result.data.status !== "active" || !sameVersion(reference, result.data)) return failure("invalid_request");
      const { name, description, inputSchema } = result.data;
      const schema = this.deps.schemas.resolve(inputSchema);
      if (!schema) return failure("unsupported_model_configuration");
      tools.push({ tool: reference, name, description, inputSchema });
      toolSchemas.set(reference.id, schema);
    }
    const effectiveContext = inspectJson({ messages, tools }, guardrailLimits.contextBytes, { optionalFields: true, content: true });
    if (effectiveContext !== "allow" && effectiveContext !== "instruction-like") return failure("invalid_request");
    const historyIds = new Set(messages.flatMap((message) => message.role === "assistant" && "toolCalls" in message
      ? message.toolCalls.map((call) => call.id) : []));
    return {
      outputSchema, toolSchemas, historyIds, trustedText,
      providerRequest: {
        identity: { modelCallId: request.modelCallId, executionId: request.executionId,
          organisationId: composition.organisationId, workspaceId: composition.workspaceId },
        model, messages, tools, maxOutputTokens: ceiling
      }
    };
  }

  private permitAttempt(request: ProviderModelRequest, provider: ModelProviderAdapter, budget: RemainingModelBudget): Failure |
    { request: ProviderModelRequest; exposure?: ModelExposure } {
    if (budget.tokens <= 0 || budget.cost <= 0) return failure("budget_exhausted");
    if (budget.tokens === Infinity && budget.cost === Infinity) return { request };
    const estimate = this.deps.codecs.exposure.safeParse(provider.estimate(structuredClone(request)));
    if (!estimate.success) return failure("usage_unavailable");
    const allowance = outputAllowance(request.maxOutputTokens, budget, estimate.data);
    if (allowance === null) return failure("usage_unavailable");
    if (allowance < 1) return failure("budget_exhausted");
    return { request: { ...request, maxOutputTokens: allowance }, exposure: estimate.data };
  }

  private async dispatch(
    provider: ModelProviderAdapter, permitted: { request: ProviderModelRequest; exposure?: ModelExposure },
    prepared: PreparedCall, deadline: ModelDeadline, attempt: number, budget: RemainingModelBudget,
    dispatchGuard?: ModelCallControls["dispatchGuard"], trace?: ModelCallControls["traceModel"]
  ): Promise<{ outcome: ModelOutcome; metadata: ModelAttemptMetadata; retryAfterMs?: number | undefined }> {
    const startedAt = this.now();
    let entered = false;
    let responded = false;
    const { modelCallId } = permitted.request.identity;
    let outcome: ModelOutcome;
    let usage: ModelUsage | undefined;
    let retryAfterMs: number | undefined;
    try {
      const raw = await deadline.run(async () => {
        const request = structuredClone(permitted.request);
        const guard = dispatchGuard && await dispatchGuard();
        const executionRemainingMs = guard?.();
        const timeoutMs = deadline.check(executionRemainingMs ?? Infinity);
        try { return provider.invoke(request, { attempt, timeoutMs, signal: deadline.signal }); }
        finally {
          entered = true;
          trace?.("provider-action", { kind: "model-entry", modelCallId, ordinal: attempt });
        }
      });
      responded = true;
      // Decode bounded usage independently. Rejected output must still settle observed spend.
      const field = raw && typeof raw === "object" ? Object.getOwnPropertyDescriptor(raw, "usage") : undefined;
      const rawUsage: unknown = field && "value" in field ? field.value : undefined;
      const decodedUsage = inspectJson(rawUsage, 1024, { optionalFields: true }) === "allow"
        ? this.deps.codecs.usage.safeParse(rawUsage) : { success: false as const };
      usage = decodedUsage.success ? decodedUsage.data : undefined;
      const violation = this.reconcile(usage, permitted, budget);
      const parsed = this.deps.codecs.providerAttempt.safeParse(raw);
      if (!parsed.success) outcome = violation?.code === "budget_exhausted" ? violation : failure("invalid_provider_response");
      else if (violation) outcome = violation;
      else {
        outcome = this.normalise(parsed.data.outcome, prepared);
        const original = parsed.data.outcome;
        if (original.kind === "tool-calls") {
          for (const [ordinal, call] of original.calls.entries()) {
            const pinned = prepared.providerRequest.tools.find(t => sameVersion(t.tool, call.tool));
            trace?.("diagnostic", { kind: "proposal", modelCallId, ordinal, tool: pinned?.tool ?? null,
              outcome: !pinned ? "unpinned" : outcome.kind === "tool-calls" ? "accepted" :
                outcome.kind === "failure" && outcome.code === "tool_payload_blocked" ? "blocked" : "invalid" });
          }
        }
        if (outcome.kind === "failure" && (outcome.code === "tool_payload_blocked" || outcome.code === "output_withheld")) {
          trace?.("diagnostic", { kind: "guardrail", modelCallId, ruleVersion: 1, reason: outcome.code, replay: false });
        }
        if (original.kind === "failure" && retryable(original.code)) retryAfterMs = original.retryAfterMs;
      }
    } catch (error) {
      outcome = failure(error instanceof ModelInterrupted ? error.code : "permanent_provider_failure");
    }
    const completedAt = this.now();
    const metadata: ModelAttemptMetadata = {
      attempt, startedAt: new Date(startedAt).toISOString(), completedAt: new Date(completedAt).toISOString(),
      latencyMs: Math.max(0, completedAt - startedAt), finishReason: outcome.kind,
      ...(outcome.kind === "failure" ? { errorCode: outcome.code } : {}), ...(usage && { usage })
    };
    if (entered) trace?.(responded ? "provider-response" : "diagnostic", { kind: "model-attempt", modelCallId, result: metadata }, metadata.completedAt);
    return { outcome, retryAfterMs, metadata };
  }

  private reconcile(usage: ModelUsage | undefined, permitted: { request: ProviderModelRequest; exposure?: ModelExposure },
    budget: RemainingModelBudget): Failure | null {
    if (!usage) return budget.tokens !== Infinity || budget.cost !== Infinity ? failure("usage_unavailable") : null;
    if (usage.totalTokens > budget.tokens || (usage.costUsdMicros ?? 0) > budget.cost ||
        usage.outputTokens > permitted.request.maxOutputTokens) return failure("budget_exhausted");
    if (budget.cost !== Infinity && usage.costUsdMicros === undefined) return failure("usage_unavailable");
    budget.tokens -= usage.totalTokens;
    budget.cost -= usage.costUsdMicros ?? 0;
    const estimate = permitted.exposure;
    if (estimate && usage.inputTokens > estimate.maxInputTokens) return failure("invalid_provider_response");
    if (estimate?.maxBaseCostUsdMicros !== undefined && estimate.maxOutputTokenCostUsdMicros !== undefined &&
        usage.costUsdMicros !== undefined &&
        usage.costUsdMicros > estimate.maxBaseCostUsdMicros + usage.outputTokens * estimate.maxOutputTokenCostUsdMicros) {
      return failure("invalid_provider_response");
    }
    return null;
  }

  private normalise(outcome: ProviderModelAttempt["outcome"], prepared: PreparedCall): ModelOutcome {
    const { providerRequest, outputSchema } = prepared;
    if (outcome.kind === "failure") return failure(outcome.code);
    const blocked = modelOutputBlock(outcome, prepared.trustedText);
    if (blocked) return failure(blocked);
    if (outcome.kind === "text" && outputSchema) return failure("invalid_structured_output");
    if (outcome.kind === "structured") {
      const reference = providerRequest.model.outputSchema;
      const parsed = outputSchema?.safeParse(outcome.value);
      if (!reference || !parsed?.success) return failure("invalid_structured_output");
      const data = this.deps.codecs.json.safeParse(parsed.data);
      if (!data.success) return failure("invalid_structured_output");
      if (!safeContent(data.data, guardrailLimits.providerBytes, prepared.trustedText)) return failure("output_withheld");
      return { kind: "structured", schema: reference, value: data.data };
    }
    if (outcome.kind !== "tool-calls") return outcome;

    const usedIds = new Set(prepared.historyIds);
    const calls: ModelToolCall[] = [];
    for (const call of outcome.calls) {
      const tool = providerRequest.tools.find((tool) => sameVersion(tool.tool, call.tool));
      if (!tool || usedIds.has(call.id)) return failure("invalid_provider_response");
      const parsed = prepared.toolSchemas.get(tool.tool.id)?.safeParse(call.arguments);
      if (!parsed?.success) return failure("invalid_provider_response");
      const args = this.deps.codecs.jsonObject.safeParse(parsed.data);
      if (!args.success || canonicalJson(args.data) !== canonicalJson(call.arguments)) return failure("invalid_provider_response");
      usedIds.add(call.id);
      calls.push({ id: call.id, tool: tool.tool, arguments: args.data, modelCallId: providerRequest.identity.modelCallId });
    }
    return { kind: "tool-calls", calls, text: outcome.text };
  }

  private finish(request: ModelRequest, startedAt: number, attempts: readonly ModelAttemptMetadata[], outcome: ModelOutcome): ModelResult {
    const { organisationId, workspaceId, agentProfileId, agentProfileVersionId, agentProfileVersion, modelConfiguration } = request.composition;
    const completedAt = this.now();
    const observed = attempts.flatMap((attempt) => attempt.usage ? [attempt.usage] : []);
    const allAttemptsReportedUsage = attempts.length > 0 && observed.length === attempts.length;
    const aggregate = sumUsage(observed, allAttemptsReportedUsage);
    const metadata = { modelCallId: request.modelCallId, executionId: request.executionId, organisationId, workspaceId,
      agentProfileId, agentProfileVersionId, agentProfileVersion, providerId: modelConfiguration.providerId,
      ...(modelConfiguration.providerConfigurationVersion !== undefined && { providerConfigurationVersion: modelConfiguration.providerConfigurationVersion }),
      modelId: modelConfiguration.modelId, startedAt: new Date(startedAt).toISOString(), completedAt: new Date(completedAt).toISOString(),
      latencyMs: Math.max(0, completedAt - startedAt) };
    const resolvedOutcome = aggregate.kind === "overflow" ? failure("usage_overflow") : outcome;
    const result = this.deps.codecs.result.safeParse({
      outcome: resolvedOutcome, metadata, attempts,
      ...(aggregate.kind === "ok" && aggregate.usage !== undefined ? { usage: aggregate.usage } : {}),
      usageComplete: aggregate.kind === "ok" && allAttemptsReportedUsage
    });
    if (result.success) return structuredClone(result.data);
    return structuredClone({ outcome: resolvedOutcome.kind === "failure" ? resolvedOutcome : failure("invalid_provider_response"),
      metadata, attempts, usageComplete: false });
  }

  private now(): number { return this.deps.clock.now().getTime(); }
}
