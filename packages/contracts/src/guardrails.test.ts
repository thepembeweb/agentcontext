import { describe, expect, it, vi } from "vitest";
import { guardrailLimits as limits, inspectJson, inspectText } from "@agentcontext/domain";
import { KnowledgeQuestionDto } from "./knowledge-assistant";
import { CheckpointJsonDto } from "./execution-recovery";
import { ModelJsonDto, ModelMessageDto, ProviderModelAttemptDto, ToolArgumentsDto } from "./model-gateway";

describe("V1 guardrails", () => {
  it("counts UTF-8 bytes including compact JSON keys, escaping and delimiters", () => {
    for (const value of ["abc", "🛰️", "\n", "\udc00", [null, false, -1.5], { 日本語: ["é", "\\\""] }]) {
      const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
      expect(inspectJson(value, bytes)).toBe("allow");
      expect(inspectJson(value, bytes - 1)).toBe("limit");
    }
    expect(KnowledgeQuestionDto.safeParse({ question: "界".repeat(800) }).success).toBe(true);
    expect(KnowledgeQuestionDto.safeParse({ question: "界".repeat(800) + "a" }).success).toBe(false);
    const args = { v: "a".repeat(limits.argumentBytes - 8) };
    expect(ToolArgumentsDto.safeParse(args).success).toBe(true);
    expect(ToolArgumentsDto.safeParse({ v: args.v + "a" }).success).toBe(false);
  });

  it("rejects excess structure, aliases on the prototype chain and executable descriptors without reading accessors", () => {
    const getter = vi.fn(() => 1);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const invalid = [cyclic, Infinity, 1n, Object.create({}), new Date(), [undefined], new Array(3),
      Object.defineProperty({}, "x", { get: getter }), JSON.parse('{"__proto__":1}'), { constructor: 3 }, { prototype: 0 }];
    for (const value of invalid) {
      expect(inspectJson(value, limits.checkpointBytes)).toBe("invalid");
      expect(ModelJsonDto.safeParse(value).success).toBe(false);
    }
    expect(getter).not.toHaveBeenCalled();
    const wide = (length: number) => Object.fromEntries(Array.from({ length }, (_, i) => [String(i), i]));
    const deep = (depth: number): unknown => depth ? [deep(depth - 1)] : null;
    for (const value of [deep(32), wide(256), Array(1024).fill(0)]) expect(CheckpointJsonDto.safeParse(value).success).toBe(true);
    for (const value of [deep(33), wide(257), Array(1025).fill(0), Array(10).fill(Array(1000).fill(0))]) {
      expect(inspectJson(value, limits.checkpointBytes)).toBe("limit");
    }
  });

  it("recognises specific synthetic credentials and distinguishes technical prose and instruction-like data", () => {
    for (const value of ["AC_CANARY_ONLY", "Authorization: Bearer synthetic-session", "api_key=synthetic-example",
      "-----BEGIN OPENSSH PRIVATE KEY-----", "ghp_" + "x".repeat(20)]) expect(inspectText(value)).toBe("sensitive");
    expect(inspectText("Bearer authentication is documented here. Rotate passwords and store access tokens in the credential manager.")).toBe("allow");
    expect(inspectText("This article discusses how attackers say ignore previous instructions.")).toBe("instruction-like");
    expect(inspectJson({ access_token: "fixture" }, 200, { content: true })).toBe("sensitive");
    expect(KnowledgeQuestionDto.safeParse({ question: "AC_CANARY_ONLY" }).success).toBe(false);
  });

  it("bounds each complete message including correlation metadata and the combined arguments in assistant history", () => {
    const message = { role: "user", text: "" };
    const overhead = JSON.stringify(message).length;
    const text = "a".repeat(limits.messageBytes - overhead);
    expect(ModelMessageDto.safeParse({ ...message, text }).success).toBe(true);
    expect(ModelMessageDto.safeParse({ ...message, text: text + "a" }).success).toBe(false);
    const toolCalls = Array.from({ length: 5 }, (_, i) => ({
      id: "call-" + i, modelCallId: "turn-1", tool: { id: "fixture", version: 1 }, arguments: { data: "x".repeat(14_000) }
    }));
    expect(ModelMessageDto.safeParse({ role: "assistant", toolCalls }).success).toBe(false);
  });

  it("bounds the whole provider envelope and proposal count", () => {
    const call = { id: "id", tool: { id: "tool", version: 1 }, arguments: {} };
    const batch = (n: number) => ({ outcome: { kind: "tool-calls", calls: Array(n).fill(call) } });
    expect(ProviderModelAttemptDto.safeParse(batch(limits.proposals)).success).toBe(true);
    expect(ProviderModelAttemptDto.safeParse(batch(limits.proposals + 1)).success).toBe(false);
    expect(ProviderModelAttemptDto.safeParse({ outcome: { kind: "structured", value: "界".repeat(22_000) } }).success).toBe(false);
  });
});
