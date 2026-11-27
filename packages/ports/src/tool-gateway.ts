import type { CompositionCapability, ModelJson, ModelJsonObject, VersionedReference } from "@agentcontext/domain";
import type { ExecutionRecord, ToolAttemptReceipt, ToolInvocationInput } from "@agentcontext/domain/execution";
import type { ModelSchema } from "./model-gateway";
import type { CompositionConnectorDirectory } from "./agent-composition";

export type ToolResource = NonNullable<ToolInvocationInput["resource"]>;
export interface ToolAdapterRequest {
  readonly arguments: ModelJsonObject;
  readonly resource: ToolResource;
  readonly connectorId: string;
  readonly capability: string;
  readonly attemptId: string;
  readonly operationKey: string;
}
export interface ReadToolAdapter {
  readonly id: string;
  readonly capability: string;
  /** Preparation may await local work. Only the returned operation may issue the protected effect. */
  prepare(request: ToolAdapterRequest, signal: AbortSignal): Promise<(timeoutMs: number, signal: AbortSignal) => Promise<unknown>>;
}
export interface ExecutableTool {
  readonly tool: VersionedReference;
  readonly inputSchema: VersionedReference;
  readonly outputSchema: VersionedReference;
  readonly adapterId: string;
  readonly provider: string;
  readonly capability: string;
  readonly capabilities: readonly CompositionCapability[];
  readonly resource: ToolResource;
  readonly accepts: (args: ModelJsonObject) => boolean;
  /** Canonical adapter envelope and an allowlisted model projection. */
  readonly rawOutput: ModelSchema;
  readonly project: (validated: unknown) => unknown;
}
export interface CurrentToolConnectors extends CompositionConnectorDirectory {
  revision(): number;
  syntheticConnection(connectorId: string): boolean;
}
export interface ProtectedToolResult {
  readonly tool: VersionedReference;
  readonly connectorId: string;
  readonly resource: ToolResource;
  readonly attemptId: string;
  readonly value: ModelJson;
}
export interface ToolResultStore {
  claim(execution: ExecutionRecord, receipt: ToolAttemptReceipt): boolean;
  put(execution: ExecutionRecord, invocationId: string, ref: string, result: ProtectedToolResult): void;
  get(execution: ExecutionRecord, invocationId: string, ref: string): ProtectedToolResult | null;
  depend(execution: ExecutionRecord, ref: string, current: (time: number) => boolean): void;
  current(execution: ExecutionRecord, time: number): boolean;
}
