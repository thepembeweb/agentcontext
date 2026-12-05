import type { CompositionCapability, ModelJson, ModelJsonObject, VersionedReference } from "@agentcontext/domain";
import type { ExecutionRecord, ToolAttemptReceipt, ToolInvocationInput, ToolResourceIdentity } from "@agentcontext/domain/execution";
import type { ModelSchema } from "./model-gateway";
import type { CompositionConnectorDirectory } from "./agent-composition";

export type ToolResource = NonNullable<ToolInvocationInput["resource"]>;
export interface VerifiedToolResource extends ToolResourceIdentity {
  readonly inventoryRevision?: number;
}

export interface ToolAdapterRequest {
  readonly arguments: ModelJsonObject;
  readonly resource: ToolResource;
  readonly connectorId: string;
  readonly capability: string;
  readonly attemptId: string;
  readonly operationKey: string;
  readonly observedAt: string;
  readonly inventory: readonly VerifiedToolResource[];
}
export interface ReadToolAdapter {
  readonly kind?: "read";
  readonly id: string;
  readonly capability: string;
  /** Preparation may await local work. Only the returned operation may issue the protected effect. */
  prepare(request: ToolAdapterRequest, signal: AbortSignal): Promise<(timeoutMs: number, signal: AbortSignal) => Promise<unknown>>;
  /** The isolated workload consumes the durable receipt and publishes the validated output. */
  executeAdmitted?(request: ToolAdapterRequest,receipt: ToolAttemptReceipt,timeoutMs: number,signal: AbortSignal): Promise<unknown>;
}
export interface ProviderWriteAdapter {
  readonly kind: "write";
  readonly guarantee: "provider-idempotent";
  readonly id: string;
  readonly capability: string;
  prepareWrite(binding: import("@agentcontext/domain").WriteOperationBinding, args: ModelJsonObject, signal: AbortSignal):
    Promise<(timeoutMs: number, signal: AbortSignal) => Promise<unknown>>;
  /** Read the exact operation. Missing or unavailable evidence is inconclusive. */
  reconcile(binding: import("@agentcontext/domain").WriteOperationBinding): import("@agentcontext/domain").WriteObservation;
  confirmsAbsence(binding: import("@agentcontext/domain").WriteOperationBinding): boolean;
  confirms(binding: import("@agentcontext/domain").WriteOperationBinding, effect: unknown): effect is import("@agentcontext/domain").JiraEffect;
}
export interface ExecutableTool {
  readonly tool: VersionedReference;
  readonly inputSchema: VersionedReference;
  readonly outputSchema: VersionedReference;
  readonly adapterId: string;
  readonly provider: string;
  readonly capability: string;
  readonly capabilities: readonly CompositionCapability[];
  readonly resource: ToolResourceIdentity | ((args: ModelJsonObject) =>
    { readonly kind: "single"; readonly target: ToolResourceIdentity } |
    { readonly kind: "inventory"; readonly region?: string | undefined });
  readonly accepts: (args: ModelJsonObject) => boolean;
  /** Canonical adapter envelope and an allowlisted model projection. */
  readonly rawOutput: ModelSchema;
  readonly project: (validated: unknown, request: ToolAdapterRequest) => unknown;
}
export interface CurrentToolConnectors extends CompositionConnectorDirectory {
  shareRevision?(workspaceId: string, connectorId: string): number | null;
  revision(): number;
  syntheticConnection(connectorId: string): boolean;
}
/** Internal knowledge reads derive their entire target from the execution's immutable scopes. */
export interface ProtectedKnowledgeTool {
  readonly tool: VersionedReference;
  readonly inputSchema: VersionedReference;
  readonly outputSchema: VersionedReference;
  readonly input: ModelSchema;
  readonly output: ModelSchema;
  approvalCitation?(args: ModelJsonObject): import("@agentcontext/domain").ApprovalCitation;
  approvalCitationGuard?(execution: ExecutionRecord, pointer: import("@agentcontext/domain").ApprovalCitation, reviewer: boolean): Promise<(time: number) => boolean>;
  read(execution: ExecutionRecord, args: ModelJsonObject, withheld?: () => void): Promise<unknown>;
  authorise(execution: ExecutionRecord, value?: ModelJson, historical?: boolean): Promise<(time: number) => boolean>;
}
export interface ProtectedToolResult {
  readonly approvalId?: string;
  readonly argumentHash: string;
  readonly tool: VersionedReference;
  readonly connectorId: string | null;
  readonly resource: ToolInvocationInput["resource"];
  readonly attemptId: string;
  readonly value: ModelJson;
}
export interface ToolResultStore {
  claim(execution: ExecutionRecord, receipt: ToolAttemptReceipt): boolean;
  put(execution: ExecutionRecord, invocationId: string, ref: string, result: ProtectedToolResult): void;
  get(execution: ExecutionRecord, invocationId: string, ref: string): ProtectedToolResult | null;
  depend(execution: ExecutionRecord, invocationId: string, ref: string, current: (time: number) => boolean,
    refresh?: () => Promise<(time: number) => boolean>): void;
  current(execution: ExecutionRecord, time: number): boolean;
}
