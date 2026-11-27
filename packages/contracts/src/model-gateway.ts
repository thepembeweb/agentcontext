import { z } from "zod";
import { ModelFailureCodes, ModelUsageSources, ProviderFailureCodes } from "@agentcontext/domain";
import type { ModelExposure, ModelJson, ModelJsonObject, ModelLimits, ModelRequest, ModelResult, ProviderModelAttempt } from "@agentcontext/domain";
import { CompositionSnapshotDto, ModelCapabilitiesDto, ToolDefinitionDto, VersionedReferenceDto } from "./agent-composition";

const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const ModelCallIdDto = id;
const text = z.string().min(1).max(128_000);
const uint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().datetime();
const failureCode = z.enum(ModelFailureCodes);

function isJson(value: unknown): value is ModelJson {
  let remaining = 10_000;
  const visit = (item: unknown, depth: number): boolean => {
    if (--remaining < 0 || depth > 32) return false;
    if (item === null || typeof item === "boolean" || typeof item === "string") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (typeof item !== "object") return false;
    const keys = Reflect.ownKeys(item);
    if (keys.length > remaining) return false;
    if (Array.isArray(item)) {
      if (keys.length !== item.length + 1) return false;
      for (let index = 0; index < item.length; index++) {
        const property = Object.getOwnPropertyDescriptor(item, String(index));
        if (!property || !("value" in property) || !visit(property.value, depth + 1)) return false;
      }
      return true;
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) return false;
    return keys.every((key) => {
      if (typeof key !== "string" || key === "__proto__") return false;
      const property = Object.getOwnPropertyDescriptor(item, key);
      return !!property?.enumerable && "value" in property && visit(property.value, depth + 1);
    });
  };
  return visit(value, 0);
}

export const ModelJsonDto = z.custom<ModelJson>(isJson, "Expected serialisable JSON");
export const ModelJsonObjectDto = z.custom<ModelJsonObject>((value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && isJson(value),
"Expected a serialisable JSON object");

const proposal = z.object({
  id, tool: VersionedReferenceDto, arguments: ModelJsonObjectDto
}).strict();
export const ModelToolCallDto = proposal.extend({ modelCallId: id }).strict();
export const ModelMessageDto = z.union([
  z.object({ role: z.enum(["system", "user"]), text }).strict(),
  z.object({ role: z.literal("assistant"), text }).strict(),
  z.object({ role: z.literal("assistant"), text: text.optional(), toolCalls: z.array(ModelToolCallDto).min(1).max(100) }).strict(),
  z.object({ role: z.literal("tool"), toolCallId: id, value: ModelJsonDto }).strict()
]);

export const ModelLimitsDto = z.object({
  maxOutputTokens: uint.optional(), maxTotalTokens: uint.optional(), maxCostUsdMicros: uint.optional(),
  maxRetries: uint.optional(), timeoutMs: uint.optional()
}).strict() satisfies z.ZodType<ModelLimits>;

export const ModelRequestDto = z.object({
  modelCallId: id,
  executionId: id,
  composition: CompositionSnapshotDto,
  messages: z.array(ModelMessageDto).min(1).max(200),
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
}) satisfies z.ZodType<ModelRequest>;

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
const toolCalls = z.object({ kind: z.literal("tool-calls"), calls: z.array(proposal).min(1).max(100), text: text.optional() }).strict();
const providerOutcome = z.discriminatedUnion("kind", [
  textOutcome, refusal, incomplete, structured, toolCalls,
  z.object({ kind: z.literal("failure"), code: z.enum(ProviderFailureCodes), retryAfterMs: uint.optional() }).strict()
]);
export const ProviderModelAttemptDto = z.object({ outcome: providerOutcome, usage: ModelUsageDto.optional() }).strict() satisfies z.ZodType<ProviderModelAttempt>;

const attemptMetadata = z.object({
  attempt: z.number().int().min(1).max(11),
  startedAt: timestamp, completedAt: timestamp, latencyMs: uint, usage: ModelUsageDto.optional(),
  finishReason: z.enum(["text", "structured", "tool-calls", "refusal", "incomplete", "failure"]), errorCode: failureCode.optional()
}).strict();
const callMetadata = z.object({
  modelCallId: id, executionId: id, organisationId: id, workspaceId: id,
  agentProfileId: id, agentProfileVersionId: id, agentProfileVersion: VersionedReferenceDto.shape.version,
  providerId: id, modelId: z.string().min(1).max(256),
  startedAt: timestamp, completedAt: timestamp, latencyMs: uint
}).strict();
export const ModelResultDto = z.object({
  outcome: z.discriminatedUnion("kind", [
    textOutcome, refusal, incomplete,
    structured.extend({ schema: VersionedReferenceDto }).strict(),
    toolCalls.extend({ calls: z.array(ModelToolCallDto).min(1).max(100) }).strict(),
    z.object({ kind: z.literal("failure"), code: failureCode }).strict()
  ]),
  metadata: callMetadata.optional(),
  attempts: z.array(attemptMetadata).max(11),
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
