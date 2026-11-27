import { describe, expect, it } from "vitest";
import { ModelJsonDto, ModelLimitsDto, ModelRequestDto, ModelResultDto, ModelUsageDto } from "./model-gateway";

const tool = { id: "metrics", version: 1 };
const request = {
  modelCallId: "next-call", executionId: "execution",
  composition: {
    schemaVersion: 1, organisationId: "org", workspaceId: "workspace", agentProfileId: "agent",
    agentProfileVersionId: "agent-v1", agentProfileVersion: 1, graph: { id: "graph", version: 1 },
    archetype: { id: "investigator", version: 1 }, skills: [], tools: [{ tool }],
    modelConfiguration: { providerId: "scripted", modelId: "model", maxOutputTokens: 20 },
    knowledgeScopes: [], connectorBindings: [], policyReferences: [],
    executionLimits: { maxSteps: 3, maxToolInvocations: 2, maxDurationMs: 1000, maxRetries: 1 }
  },
  messages: [{ role: "system", text: "Synthetic instruction" }, { role: "user", text: "Synthetic prompt" }],
  tools: [tool]
};
const call = { id: "proposal", modelCallId: "prior-call", tool, arguments: { minutes: 15 } };
const assistant = { role: "assistant", toolCalls: [call] };
const toolResult = { role: "tool", toolCallId: call.id, value: { p95Ms: 620 } };

describe("canonical model gateway data", () => {
  it("round-trips an ordered conversation with a correlated tool result", () => {
    const value = { ...request, messages: [...request.messages, assistant, toolResult] };
    expect(ModelRequestDto.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
  });

  it.each([
    [toolResult],
    [assistant],
    [assistant, { ...toolResult, toolCallId: "unknown" }],
    [assistant, { role: "user", text: "interrupts tools" }, toolResult],
    [assistant, toolResult, toolResult],
    [{ ...assistant, toolCalls: [call, call] }, toolResult],
    [{ ...assistant, toolCalls: [{ ...call, id: "" }] }, toolResult],
    [{ ...assistant, toolCalls: [{ ...call, modelCallId: request.modelCallId }] }, toolResult]
  ])("rejects malformed or unordered conversation entries %#", (...messages) => {
    expect(ModelRequestDto.safeParse({ ...request, messages: [...request.messages, ...messages] }).success).toBe(false);
  });

  it("rejects late system instructions, changed tool versions and invalid structured schema references", () => {
    expect(ModelRequestDto.safeParse({ ...request, messages: [...request.messages].reverse() }).success).toBe(false);
    expect(ModelRequestDto.safeParse({ ...request, tools: [tool, tool] }).success).toBe(false);
    expect(ModelRequestDto.safeParse({ ...request, tools: [{ ...tool, version: 2 }] }).success).toBe(false);
    const modelConfiguration = { ...request.composition.modelConfiguration, outputSchema: { id: "schema", version: 0 } };
    expect(ModelRequestDto.safeParse({ ...request, composition: { ...request.composition, modelConfiguration } }).success).toBe(false);
  });

  it("rejects credentials, endpoints and runtime controls in the serialized request", () => {
    for (const extension of [{ connectorCredential: "value" }, { signal: new AbortController().signal }]) {
      expect(ModelRequestDto.safeParse({ ...request, ...extension }).success).toBe(false);
    }
    for (const extension of [{ apiKey: "value" }, { endpoint: "https://example.invalid" }]) {
      const modelConfiguration = { ...request.composition.modelConfiguration, ...extension };
      expect(ModelRequestDto.safeParse({ ...request, composition: { ...request.composition, modelConfiguration } }).success).toBe(false);
    }
  });

  it("rejects unsafe usage and distinguishes explicit zero from absent limits", () => {
    const usage = { inputTokens: 6, outputTokens: 4, totalTokens: 10, costUsdMicros: 0, provenance: "scripted" };
    expect(ModelUsageDto.parse({ ...usage, cachedInputTokens: 3, reasoningTokens: 2 }).costUsdMicros).toBe(0);
    for (const patch of [{ inputTokens: -1 }, { outputTokens: 1.5 }, { totalTokens: 11 }, { costUsdMicros: Infinity },
      { costUsdMicros: Number.MAX_SAFE_INTEGER + 1 }, { cachedInputTokens: 7 }, { reasoningTokens: 5 }]) {
      expect(ModelUsageDto.safeParse({ ...usage, ...patch }).success).toBe(false);
    }
    expect(ModelLimitsDto.parse({ maxCostUsdMicros: 0 })).toEqual({ maxCostUsdMicros: 0 });
    expect(ModelLimitsDto.parse({})).toEqual({});
    expect(ModelLimitsDto.safeParse({ maxRetries: -1 }).success).toBe(false);
  });

  it("rejects non-JSON values and enforces exact tool-call correlation in results", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const value of [circular, [undefined], { invalid: NaN }, new Date(), () => "text", BigInt(1)]) {
      expect(ModelJsonDto.safeParse(value).success).toBe(false);
    }
    const timestamp = "2026-01-01T00:00:00.000Z";
    const metadata = { modelCallId: "prior-call", executionId: "execution", organisationId: "org", workspaceId: "workspace",
      agentProfileId: "agent", agentProfileVersionId: "agent-v1", agentProfileVersion: 1,
      providerId: "scripted", modelId: "model", startedAt: timestamp, completedAt: timestamp, latencyMs: 0 };
    const result = { outcome: { kind: "tool-calls", calls: [call] }, metadata, attempts: [], usageComplete: false };
    expect(ModelResultDto.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(ModelResultDto.safeParse({ ...result, outcome: { ...result.outcome, calls: [call, call] } }).success).toBe(false);
    expect(ModelResultDto.safeParse({ ...result, metadata: { ...metadata, modelCallId: "wrong" } }).success).toBe(false);
  });
});
