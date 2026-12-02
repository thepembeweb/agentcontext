import type {
  ModelExposure, ModelLimits, ModelRequest, ModelResult, ProviderModelRequest, VersionedReference
} from "@agentcontext/domain";

export type ModelTraceObserver = (evidence: import("@agentcontext/domain/execution").TraceEvidence,
  detail: Extract<import("@agentcontext/domain/execution").TraceDetail, { kind: "model-budget" | "model-entry" | "model-attempt" | "proposal" | "guardrail" }>, at?: string) => void;
export interface ModelCallControls {
  readonly traceModelLost?: (() => void) | undefined;
  readonly traceModel?: ModelTraceObserver | undefined;
  /** Worker-owned system prefix reconstructed from authorised pins and the registered graph. */
  readonly trustedSystemMessages?: readonly string[];
  /** Trusted absolute ceiling from the running execution, independent of relative per-call limits. */
  readonly executionDeadlineMs?: number;
  /** Check current authority at issue. A numeric return further caps the provider timeout in milliseconds. */
  readonly dispatchGuard?: () => Promise<() => number | void>;
  readonly policy: ModelLimits;
  readonly remaining: ModelLimits;
  readonly signal?: AbortSignal;
}

export interface ModelGateway {
  invoke(request: ModelRequest, controls: ModelCallControls): Promise<ModelResult>;
}

export interface ModelProviderAdapter {
  /** Local compatibility check on the final, budget-limited request, before issuing an attempt. */
  validate?(request: ProviderModelRequest): "unsupported_model_configuration" | "budget_exhausted" | null;
  /** Trusted, synchronous exposure estimate for one dispatch. Null means the estimate is unavailable. */
  estimate(request: ProviderModelRequest): ModelExposure | null;
  /** Translate the request and return the normalised provider attempt. The gateway validates this boundary. */
  invoke(request: ProviderModelRequest, control: {
    readonly attempt: number;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  }): Promise<unknown>;
}

export interface ModelSchema {
  safeParse(value: unknown): { success: true; data: unknown } | { success: false };
}

export interface ModelSchemaRegistry {
  resolve(reference: VersionedReference): ModelSchema | null;
}

export interface ModelScheduler {
  /** Schedule a deferred callback and return its cancellation function. */
  schedule(delayMs: number, callback: () => void): () => void;
}
