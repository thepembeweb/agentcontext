import { TimestampDto } from "./timestamp";
import { z } from "zod";
import { fitsUtf8, guardrailLimits, inspectJson, ModelFailureCodes, ModelUsageSources, ProviderAttemptFailureCodes } from "@agentcontext/domain";
import type { ModelExposure, ModelJson, ModelJsonObject, ModelLimits, ModelResult, ProviderModelAttempt } from "@agentcontext/domain";
import { CompositionSnapshotDto, ModelCapabilitiesDto, ToolDefinitionDto, VersionedReferenceDto } from "./agent-composition";

// The provider projection authorizes this specific normalization; the gateway still validates its result.
export const trimModelSearchQuery = (query: string) => query.trim();
export const ModelSearchQueryDto = z.string().overwrite(trimModelSearchQuery).min(1).max(240);

const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const ModelCallIdDto = id;
const text = z.string().min(1).max(guardrailLimits.messageBytes).refine(s => fitsUtf8(s, guardrailLimits.messageBytes));
const uint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const timestamp = TimestampDto;
const failureCode = z.enum(ModelFailureCodes);

const isJson = (value: unknown): value is ModelJson => inspectJson(value, guardrailLimits.checkpointBytes) === "allow";
const envelope = (bytes: number) => z.unknown().refine(value =>
  inspectJson(value, bytes, { optionalFields: true }) === "allow", "Invalid or excessive payload");

export const ModelJsonDto = z.custom<ModelJson>(isJson, "Expected serialisable JSON");
export const ModelJsonObjectDto = z.custom<ModelJsonObject>((value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && isJson(value),
"Expected a serialisable JSON object");

export const ToolArgumentsDto = z.custom<ModelJsonObject>(value =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  inspectJson(value, guardrailLimits.argumentBytes, { credentialKeys: true }) === "allow", "Invalid tool arguments");

const proposal = z.object({
  id, tool: VersionedReferenceDto, arguments: ToolArgumentsDto
}).strict();
export const ModelToolCallDto = proposal.extend({ modelCallId: id }).strict();
export const ModelMessageDto = z.union([
  z.object({ role: z.enum(["system", "user"]), text }).strict(),
  z.object({ role: z.literal("assistant"), text }).strict(),
  z.object({ role: z.literal("assistant"), text: text.optional(), toolCalls: z.array(ModelToolCallDto).min(1).max(guardrailLimits.proposals) }).strict(),
  z.object({ role: z.literal("tool"), toolCallId: id, value: ModelJsonDto }).strict()
]).refine(message => inspectJson(message, guardrailLimits.messageBytes, { optionalFields: true }) === "allow", "Message exceeds its limit");

export const ModelLimitsDto = z.object({
  maxOutputTokens: uint.optional(), maxTotalTokens: uint.optional(), maxCostUsdMicros: uint.optional(),
  maxRetries: uint.optional(), timeoutMs: uint.optional()
}).strict() satisfies z.ZodType<ModelLimits>;

const requestSchema = z.object({
  modelCallId: id,
  executionId: id,
  composition: CompositionSnapshotDto,
  messages: z.array(ModelMessageDto).min(1).max(guardrailLimits.messages).refine(messages =>
    inspectJson(messages, guardrailLimits.contextBytes, { optionalFields: true }) === "allow"),
  tools: z.array(VersionedReferenceDto).max(100),
  limits: ModelLimitsDto.optional()
}).strict().superRefine((request, ctx) => {
  const tools = new Set<string>();
  request.tools.forEach((tool, index) => {
    if (tools.has(tool.id) || !request.composition.tools.some((binding) =>
      binding.tool.id === tool.id && binding.tool.version === tool.version)) {
      ctx.addIssue({ code: "custom", path: ["tools", index], message: "Expected a unique exact tool version from the pinned composition" });
    }
    tools.add(tool.id);
  });
  const callIds = new Set<string>();
  const pending = new Set<string>();
  const priorModelCalls = new Set<string>();
  let sawTurn = false;
  request.messages.forEach((message, index) => {
    const path = ["messages", index];
    const issue = (message: string) => ctx.addIssue({ code: "custom", path, message });
    if (message.role === "system" && sawTurn) issue("System messages must precede turns");
    if (message.role !== "system") sawTurn = true;
    if (message.role === "tool") {
      if (!pending.delete(message.toolCallId)) issue("Unknown or already resolved tool call");
      return;
    }
    if (pending.size) issue("Outstanding tool calls require tool results before the next turn");
    if (message.role === "assistant" && "toolCalls" in message) {
      const modelCallId = message.toolCalls[0]?.modelCallId;
      if (modelCallId === undefined || modelCallId === request.modelCallId || priorModelCalls.has(modelCallId)) {
        issue("Expected a distinct prior model call for this batch");
      } else {
        priorModelCalls.add(modelCallId);
      }
      for (const call of message.toolCalls) {
        if (callIds.has(call.id) || call.modelCallId !== modelCallId) issue("Duplicate tool call or inconsistent model-call correlation");
        if (!request.composition.tools.some(({ tool }) => tool.id === call.tool.id && tool.version === call.tool.version)) {
          issue("Expected an exact tool version from the pinned composition in assistant history");
        }
        callIds.add(call.id);
        pending.add(call.id);
      }
    }
  });
  if (pending.size) {
    ctx.addIssue({ code: "custom", path: ["messages"], message: "Tool-call history must supply all pending results" });
  }
});

export const ModelRequestDto = envelope(guardrailLimits.modelRequestBytes).pipe(requestSchema);

export const ModelExposureDto = z.object({
  maxInputTokens: uint, maxBaseCostUsdMicros: uint.optional(), maxOutputTokenCostUsdMicros: uint.optional()
}).strict() satisfies z.ZodType<ModelExposure>;

const usageFields = z.object({
  inputTokens: uint, outputTokens: uint, totalTokens: uint,
  cachedInputTokens: uint.optional(), reasoningTokens: uint.optional(), costUsdMicros: uint.optional()
}).strict();
function validateUsageFields(value: z.infer<typeof usageFields>, ctx: z.RefinementCtx): void {
  const invalid = (path: string) => ctx.addIssue({ code: "custom", path: [path], message: "Inconsistent token counts" });
  if (value.inputTokens + value.outputTokens !== value.totalTokens) invalid("totalTokens");
  if (value.cachedInputTokens !== undefined && value.cachedInputTokens > value.inputTokens) invalid("cachedInputTokens");
  if (value.reasoningTokens !== undefined && value.reasoningTokens > value.outputTokens) invalid("reasoningTokens");
}
export const ModelUsageDto = usageFields.extend({ provenance: z.enum(ModelUsageSources) }).strict().superRefine(validateUsageFields);

const textOutcome = z.object({ kind: z.literal("text"), text }).strict();
const refusal = z.object({ kind: z.literal("refusal") }).strict();
const incomplete = z.object({ kind: z.literal("incomplete"), reason: z.enum(["length", "content-filter", "unknown"]) }).strict();
const structured = z.object({ kind: z.literal("structured"), value: ModelJsonDto }).strict();
const toolCalls = z.object({ kind: z.literal("tool-calls"), calls: z.array(proposal).min(1).max(guardrailLimits.proposals), text: text.optional() }).strict();
const providerOutcome = z.discriminatedUnion("kind", [
  textOutcome, refusal, incomplete, structured, toolCalls,
  z.object({ kind: z.literal("failure"), code: z.enum(ProviderAttemptFailureCodes), retryAfterMs: uint.optional() }).strict()
]);
export const ProviderModelAttemptDto = envelope(guardrailLimits.providerBytes).pipe(z.object({ outcome: providerOutcome, usage: ModelUsageDto.optional() }).strict() satisfies z.ZodType<ProviderModelAttempt>);

export const ModelAttemptMetadataDto = z.object({
  attempt: z.number().int().min(1).max(11),
  startedAt: timestamp, completedAt: timestamp, latencyMs: uint, usage: ModelUsageDto.optional(),
  finishReason: z.enum(["text", "structured", "tool-calls", "refusal", "incomplete", "failure"]), errorCode: failureCode.optional()
}).strict();
const callMetadata = z.object({
  modelCallId: id, executionId: id, organisationId: id, workspaceId: id,
  agentProfileId: id, agentProfileVersionId: id, agentProfileVersion: VersionedReferenceDto.shape.version,
  providerId: id, modelId: z.string().min(1).max(256), providerConfigurationVersion: VersionedReferenceDto.shape.version.optional(),
  startedAt: timestamp, completedAt: timestamp, latencyMs: uint
}).strict();
export const ModelResultDto = z.object({
  outcome: z.discriminatedUnion("kind", [
    textOutcome, refusal, incomplete,
    structured.extend({ schema: VersionedReferenceDto }).strict(),
    toolCalls.extend({ calls: z.array(ModelToolCallDto).min(1).max(guardrailLimits.proposals) }).strict(),
    z.object({ kind: z.literal("failure"), code: failureCode }).strict()
  ]),
  metadata: callMetadata.optional(),
  attempts: z.array(ModelAttemptMetadataDto).max(11),
  usage: usageFields.extend({ provenance: z.enum([...ModelUsageSources, "mixed"]) }).strict().superRefine(validateUsageFields).optional(),
  usageComplete: z.boolean()
}).strict().superRefine((result, ctx) => {
  if (result.outcome.kind !== "tool-calls") return;
  const ids = new Set<string>();
  result.outcome.calls.forEach((call, index) => {
    if (ids.has(call.id) || call.modelCallId !== result.metadata?.modelCallId) {
      ctx.addIssue({ code: "custom", path: ["outcome", "calls", index], message: "Duplicate call or mismatched logical model call" });
    }
    ids.add(call.id);
  });
}) satisfies z.ZodType<ModelResult>;

export const ModelGatewayCodecs = {
  request: ModelRequestDto, result: ModelResultDto, limits: ModelLimitsDto,
  capabilities: ModelCapabilitiesDto, tool: ToolDefinitionDto, usage: ModelUsageDto,
  providerAttempt: ProviderModelAttemptDto, exposure: ModelExposureDto,
  json: ModelJsonDto, jsonObject: ModelJsonObjectDto
};
