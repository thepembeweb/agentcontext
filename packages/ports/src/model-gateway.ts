import type {
  ModelExposure, ModelLimits, ModelRequest, ModelResult, ProviderModelRequest, VersionedReference
} from "@agentcontext/domain";

export interface ModelCallControls {
  /** Obtain current authority after async preparation, then check synchronously at provider issue. */
  readonly dispatchGuard?: () => Promise<() => void>;
  readonly policy: ModelLimits;
  readonly remaining: ModelLimits;
  readonly signal?: AbortSignal;
}

export interface ModelGateway {
  invoke(request: ModelRequest, controls: ModelCallControls): Promise<ModelResult>;
}

export interface ModelProviderAdapter {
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
