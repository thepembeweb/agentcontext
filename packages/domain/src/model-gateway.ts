import type { CompositionSnapshot, ModelConfiguration, VersionedReference } from "./agent-composition";

export type ModelJson = null | boolean | number | string | readonly ModelJson[] | ModelJsonObject;
export interface ModelJsonObject { readonly [key: string]: ModelJson }

export function canonicalJson(value: ModelJson): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : Number(a !== b))
    .map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item)).join(",") + "}";
}

export async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface ModelToolCall {
  readonly id: string;
  readonly tool: VersionedReference;
  readonly arguments: ModelJsonObject;
  readonly modelCallId: string;
}

export type ModelMessage =
  | { readonly role: "system" | "user"; readonly text: string }
  | { readonly role: "assistant"; readonly text: string }
  | { readonly role: "assistant"; readonly toolCalls: readonly ModelToolCall[]; readonly text?: string | undefined }
  | { readonly role: "tool"; readonly toolCallId: string; readonly value: ModelJson };

export interface ModelLimits {
  readonly maxOutputTokens?: number | undefined;
  readonly maxTotalTokens?: number | undefined;
  readonly maxCostUsdMicros?: number | undefined;
  /** Additional attempts after the initial attempt. */
  readonly maxRetries?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ModelRequest {
  readonly modelCallId: string;
  readonly executionId: string;
  readonly composition: CompositionSnapshot;
  readonly messages: readonly ModelMessage[];
  /** Exact versions made available to this call from the pinned snapshot. */
  readonly tools: readonly VersionedReference[];
  readonly limits?: ModelLimits | undefined;
}

export interface ModelCallIdentity {
  readonly modelCallId: string;
  readonly executionId: string;
  readonly organisationId: string;
  readonly workspaceId: string;
}

export interface ModelToolDefinition {
  readonly tool: VersionedReference;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: VersionedReference;
}

export interface ProviderModelRequest {
  readonly identity: ModelCallIdentity;
  readonly model: ModelConfiguration;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelToolDefinition[];
  readonly maxOutputTokens: number;
}

export interface ModelExposure {
  /** Conservative input token bound, including any provider framing. */
  readonly maxInputTokens: number;
  /** Integer USD microdollar ceilings for input and fixed charges, and for one output token. */
  readonly maxBaseCostUsdMicros?: number | undefined;
  readonly maxOutputTokenCostUsdMicros?: number | undefined;
}

export const ModelUsageSources = ["scripted", "provider-reported", "estimated"] as const;
export interface ModelUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly costUsdMicros?: number | undefined;
  readonly provenance: (typeof ModelUsageSources)[number];
}
export type ModelUsageTotal = Omit<ModelUsage, "provenance"> & { readonly provenance: ModelUsage["provenance"] | "mixed" };

export const ProviderFailureCodes = ["rate_limited", "transient_provider_failure", "permanent_provider_failure", "provider_unavailable"] as const;
export const ModelFailureCodes = [
  ...ProviderFailureCodes, "invalid_request", "unsupported_model_configuration", "invalid_provider_response",
  "invalid_structured_output", "output_withheld", "tool_payload_blocked", "timeout", "cancelled", "budget_exhausted", "usage_unavailable", "usage_overflow"
] as const;
export type ModelFailureCode = (typeof ModelFailureCodes)[number];

type ModelFinish =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "refusal" }
  | { readonly kind: "incomplete"; readonly reason: "length" | "content-filter" | "unknown" };

/** A provider can classify these existing gateway failures without returning raw error details. */
export const ProviderAttemptFailureCodes = [...ProviderFailureCodes, "invalid_request", "unsupported_model_configuration",
  "invalid_provider_response", "invalid_structured_output", "timeout", "cancelled"] as const;

export type ProviderModelOutcome = ModelFinish
  | { readonly kind: "structured"; readonly value: ModelJson }
  | { readonly kind: "tool-calls"; readonly calls: readonly Omit<ModelToolCall, "modelCallId">[]; readonly text?: string | undefined }
  | { readonly kind: "failure"; readonly code: (typeof ProviderAttemptFailureCodes)[number]; readonly retryAfterMs?: number | undefined };

export interface ProviderModelAttempt {
  readonly outcome: ProviderModelOutcome;
  readonly usage?: ModelUsage | undefined;
}

export type ModelOutcome = ModelFinish
  | { readonly kind: "structured"; readonly schema: VersionedReference; readonly value: ModelJson }
  | { readonly kind: "tool-calls"; readonly calls: readonly ModelToolCall[]; readonly text?: string | undefined }
  | { readonly kind: "failure"; readonly code: ModelFailureCode };

export interface ModelAttemptMetadata {
  readonly attempt: number;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly latencyMs: number;
  readonly finishReason: ModelOutcome["kind"];
  readonly errorCode?: ModelFailureCode | undefined;
  readonly usage?: ModelUsage | undefined;
}

export interface ModelCallMetadata extends ModelCallIdentity {
  readonly providerConfigurationVersion?: number | undefined;
  readonly agentProfileId: string;
  readonly agentProfileVersionId: string;
  readonly agentProfileVersion: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly latencyMs: number;
}

export interface ModelResult {
  readonly outcome: ModelOutcome;
  readonly metadata?: ModelCallMetadata | undefined;
  readonly attempts: readonly ModelAttemptMetadata[];
  readonly usage?: ModelUsageTotal | undefined;
  /** True when every started attempt reported valid token usage and aggregation succeeded. */
  readonly usageComplete: boolean;
}
