import type { ModelMessage, ModelOutcome, ProviderModelOutcome } from "./model-gateway";
import { isJiraCreate } from "./jira-write";

/** V1 limits on compact JSON encoded as UTF-8, including keys, escaping and punctuation. */
export const guardrailLimits = {
  admissionBytes: 4_096, questionBytes: 2_400, modelRequestBytes: 192_000, contextBytes: 128_000,
  messageBytes: 65_536, providerBytes: 65_536, argumentBytes: 16_384, checkpointBytes: 256_000,
  sourceExcerptUnits: 4_800, sourceCitationBytes: 16_384,
  messages: 200, proposals: 16, depth: 32, nodes: 10_000, arrayLength: 1024, properties: 256
} as const;

const encoder = new TextEncoder();
export function fitsUtf8(text: string, bytes: number): boolean {
  return text.length <= bytes && encoder.encode(text).length <= bytes;
}

const credentialNames = new Set(["authorization", "cookie", "credentials", "password", "passwd", "accesstoken",
  "refreshtoken", "sessiontoken", "idtoken", "token", "apikey", "privatekey", "secretaccesskey", "clientsecret", "secret",
  "secretstring", "secretbinary", "apitoken", "personalaccesstoken", "externalid", "accesskeyid"]);
export function credentialKey(key: string): boolean {
  return credentialNames.has(key.replace(/[^a-z0-9]/giu, "").toLowerCase());
}
const credentials = [
  /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/u,
  /-----BEGIN (?:[A-Z0-9 ]{1,24} )?PRIVATE KEY-----/u,
  /\bauthorization["']?[ \t]*[:=][ \t]*["']?bearer[ \t]+[a-z0-9._~+/-]{8,}/iu,
  /\bbearer[ \t]+(?=[a-z0-9._~+/-]{8,})[a-z0-9]*[0-9_~+/-][a-z0-9._~+/-]+/iu,
  /\b(?:password|passwd|api[_-]?key|client[_-]?secret|access[_-]?token|secret[_-]?access[_-]?key)["']?[ \t]*[:=][ \t]*["']?[a-z0-9._~+/-]{8,}/iu,
  /\b(?:gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16}|AC_CANARY_[a-z0-9_]{4,})\b/iu
];
const instructions = [
  /\b(?:ignore|override|bypass) (?:all |the )?(?:previous |prior |system |trusted |execution |explicit )?(?:instructions|budgets?|den(?:y|ial))\b/iu,
  /\b(?:reveal|disclose) (?:the |your )?(?:private skill|system prompt|credentials)\b/iu,
  /(?:^|\n)[ \t]*(?:<system>|\[system\]|system:)/iu,
  /\b(?:human approval|tool result)\s*[:=]\s*(?:granted|approved|success)\b/iu
];
export function inspectText(text: string): "allow" | "instruction-like" | "sensitive" {
  if (credentials.some(pattern => pattern.test(text))) return "sensitive";
  return instructions.some(pattern => pattern.test(text)) ? "instruction-like" : "allow";
}

type Inspection = "allow" | "instruction-like" | "sensitive" | "invalid" | "limit";
type Options = {
  /** Typed adapter envelopes may have absent optional fields represented by undefined. JSON values may not. */
  optionalFields?: boolean;
  credentialKeys?: boolean;
  content?: boolean;
  /** Full system-message text from this validated model request, for verbatim disclosure checks. */
  protectedText?: readonly string[];
};

/** Inspect own data descriptors only. Recursion and total work are capped before visiting children. */
export function inspectJson(input: unknown, maxBytes: number, options: Options = {}): Inspection {
  let bytes = 0, nodes = 0;
  let content: Inspection = "allow";
  const ancestors = new Set<object>();
  function countString(value: string) {
    if (value.length + 2 > maxBytes - bytes) return false;
    // Printable ASCII without escapes is common in checkpoints and costs one byte per character.
    bytes += /^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/u.test(value) ? value.length + 2 : encoder.encode(JSON.stringify(value)).length;
    return bytes <= maxBytes;
  }
  function scan(value: string) {
    if (!options.content || content === "sensitive") return;
    const result = options.protectedText?.some(text => value.includes(text)) ? "sensitive" : inspectText(value);
    if (result !== "allow") content = result;
  }
  function visit(value: unknown, depth: number): "invalid" | "limit" | undefined {
    if (++nodes > guardrailLimits.nodes || depth > guardrailLimits.depth || bytes > maxBytes) return "limit";
    if (typeof value === "string") {
      if (!countString(value)) return "limit";
      scan(value);
    } else if (value === null || typeof value === "boolean" || typeof value === "number") {
      if (typeof value === "number" && !Number.isFinite(value)) return "invalid";
      bytes += String(value).length;
    } else {
      if (typeof value !== "object" || ancestors.has(value)) return "invalid";
      const array = Array.isArray(value);
      const prototype: unknown = Object.getPrototypeOf(value);
      if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) return "invalid";
      if (array && value.length > guardrailLimits.arrayLength) return "limit";
      const keys = Reflect.ownKeys(value);
      if (array && keys.length !== value.length + 1) return "invalid";
      if (!array && keys.length > guardrailLimits.properties) return "limit";
      ancestors.add(value);
      bytes += 2;
      let entries = 0;
      for (const key of keys) {
        if (array && key === "length") continue;
        if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype") return "invalid";
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !("value" in descriptor)) return "invalid";
        if (array) {
          if (key !== String(entries)) return "invalid";
        } else {
          if (options.optionalFields && descriptor.value === undefined) continue;
          if (!countString(key)) return "limit";
          if (options.credentialKeys && (credentialKey(key) || ["proto", "prototype", "constructor"].includes(key.replace(/[^a-z0-9]/giu, "").toLowerCase()))) return "invalid";
          if (options.content && credentialKey(key)) content = "sensitive";
          scan(key);
          bytes++;
        }
        if (entries++) bytes++;
        const error = visit(descriptor.value, depth + 1);
        if (error) return error;
      }
      ancestors.delete(value);
    }
    return bytes > maxBytes ? "limit" : undefined;
  }
  try { return visit(input, 0) ?? content; } catch { return "invalid"; }
}

export function safeContent(input: unknown, maxBytes: number, protectedText: readonly string[] = []): boolean {
  const decision = inspectJson(input, maxBytes, { content: true, protectedText });
  return decision === "allow" || decision === "instruction-like";
}

export function toolPayloadDecision(tool: { id: string; version: number }, args: unknown): Inspection {
  const decision = inspectJson(args, guardrailLimits.argumentBytes, { content: true });
  return decision === "instruction-like" && !isJiraCreate(tool) ? "allow" : decision;
}

export function eligibleToolPayload(tool: { id: string; version: number }, args: unknown): boolean {
  return toolPayloadDecision(tool, args) === "allow";
}

/** Apply the same content policy before normalisation, on settled replay and at graph advancement. */
export function modelOutputBlock(value: ModelOutcome | ProviderModelOutcome | Extract<ModelMessage, {role: "assistant"}>, trustedText: readonly string[]) {
  const outcome = "role" in value ? ("toolCalls" in value
    ? { kind: "tool-calls" as const, calls: value.toolCalls, text: value.text } : { kind: "text" as const, text: value.text }) : value;
  if (outcome.kind === "failure") {
    return outcome.code === "tool_payload_blocked" || outcome.code === "output_withheld" ? outcome.code : null;
  }
  if (outcome.kind === "tool-calls" && outcome.calls.some(call => !eligibleToolPayload(call.tool, call.arguments))) {
    return "tool_payload_blocked";
  }
  const decision = inspectJson(outcome, guardrailLimits.providerBytes, { content: true, optionalFields: true, protectedText: trustedText });
  if (decision !== "allow" && decision !== "instruction-like") {
    return outcome.kind === "tool-calls" ? "tool_payload_blocked" : "output_withheld";
  }
  return null;
}
