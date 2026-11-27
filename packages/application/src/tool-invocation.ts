import type { ModelJson, ToolDefinition } from "@agentcontext/domain";
import {
  toolArgumentsHashAlgorithm, type ExecutionLease, type ExecutionRecord, type ToolAttemptOutcome, type ToolAttemptReceipt,
  type ToolInvocationInput, type ToolInvocationIntent, type ToolOutcomeEvidence
} from "@agentcontext/domain/execution";
import type { AuthorisationWriteProof, CompositionRepository } from "@agentcontext/ports";
import type { ExecutionToolLedger, ToolInvocationAuthority, ToolInvocationRepository } from "@agentcontext/ports/execution";
import type { ExecutionDecoder } from "./execution-service";

export interface ToolLedgerCodecs {
  readonly intentInput: ExecutionDecoder<ToolInvocationInput>;
  readonly invocationId: ExecutionDecoder<string>;
  readonly tool: ExecutionDecoder<ToolDefinition>;
  readonly receipt: ExecutionDecoder<ToolAttemptReceipt>;
  readonly outcome: ExecutionDecoder<ToolAttemptOutcome>;
  readonly evidence: ExecutionDecoder<ToolOutcomeEvidence>;
}

function canonicalJson(value: ModelJson): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : Number(a !== b))
    .map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item)).join(",") + "}";
}

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validRevision(revision: number): boolean {
  return Number.isSafeInteger(revision) && revision >= 1;
}

export function executionToolLedger(deps: {
  readonly execution: ExecutionRecord;
  readonly lease: ExecutionLease;
  readonly signal: AbortSignal;
  readonly repository: ToolInvocationRepository;
  readonly compositions: Pick<CompositionRepository, "findTool">;
  readonly codecs: ToolLedgerCodecs;
  readonly current: (generation: number) => boolean;
  readonly proof: () => Promise<AuthorisationWriteProof | "authorisation_denied" | "stale_authorisation">;
  readonly proofCurrent: (proof: AuthorisationWriteProof, commitTime?: number) => boolean;
}): ExecutionToolLedger {
  const { execution, lease, signal, repository, codecs } = deps;
  const scope = {
    executionId: execution.id, simulationGeneration: execution.simulationGeneration,
    organisationId: execution.organisationId, workspaceId: execution.workspaceId
  };
  const current = () => deps.current(scope.simulationGeneration);

  async function authority(): Promise<ToolInvocationAuthority | "unavailable" | "authorisation_denied" | "stale_authorisation"> {
    if (!current() || signal.aborted) return "unavailable";
    const proof = await deps.proof();
    if (typeof proof === "string") return proof;
    return {
      scope, fence: lease,
      authorise: (time) => current() && !signal.aborted && deps.proofCurrent(proof, time)
    };
  }

  async function prepare(raw: unknown): Promise<ToolInvocationIntent | "invalid" | "unpinned_tool"> {
    const parsed = codecs.intentInput.safeParse(raw);
    if (!parsed.success) return "invalid";
    const input = parsed.data;
    const canonicalArguments = canonicalJson(input.arguments);
    const snapshot = execution.compositionSnapshot;
    const binding = snapshot.tools.find(({ tool }) => tool.id === input.tool.id && tool.version === input.tool.version);
    if (!binding) return "unpinned_tool";
    const definition = codecs.tool.safeParse(await deps.compositions.findTool(binding.tool));
    if (!definition.success || definition.data.id !== binding.tool.id || definition.data.version !== binding.tool.version) {
      return "unpinned_tool";
    }
    const connectorId = binding.connectorId ?? null;
    const connector = snapshot.connectorBindings.find((candidate) => candidate.connectorId === connectorId);
    const resource = input.resource;
    if ((connectorId && !connector) || (resource && (!connector?.resourceIds.includes(resource.id) ||
        (resource.region !== undefined && !connector.regions?.includes(resource.region))))) return "invalid";
    const { namespace, nodeId, occurrence, ordinal } = input.occurrence;
    const [invocationId, argumentsHash] = await Promise.all([
      sha256(JSON.stringify(["agentcontext-invocation-v1", scope.organisationId, scope.workspaceId,
        scope.executionId, scope.simulationGeneration, snapshot.graph.id, snapshot.graph.version, namespace, nodeId, occurrence, ordinal])),
      sha256(canonicalArguments)
    ]);
    const idempotencyKey = await sha256(JSON.stringify(["agentcontext-operation-v1", invocationId,
      binding.tool.id, binding.tool.version, connectorId, resource?.id, resource?.region, argumentsHash]));
    return {
      invocationId, idempotencyKey, occurrence: input.occurrence, checkpointId: input.checkpointId, tool: binding.tool,
      argumentsHash, argumentHashAlgorithm: toolArgumentsHashAlgorithm,
      proposal: input.proposal, resource, connectorId, effect: definition.data.sideEffect, maxAttempts: definition.data.maxAttempts
    };
  }

  function receiptFromThisLease(receipt: ToolAttemptReceipt): ToolAttemptReceipt | null {
    const parsed = codecs.receipt.safeParse(receipt);
    if (!parsed.success) return null;
    const fence = parsed.data.fence;
    return fence.executionId === lease.executionId && fence.simulationGeneration === lease.simulationGeneration &&
      fence.leaseId === lease.leaseId && fence.workerId === lease.workerId && fence.fencingToken === lease.fencingToken ? parsed.data : null;
  }

  return {
    async ensureIntent(input) {
      const intent = await prepare(input);
      if (typeof intent === "string") return { status: intent };
      const proof = await authority();
      return typeof proof === "string" ? { status: proof } : repository.ensureIntent(proof, intent);
    },
    async admitAttempt(id, revision) {
      if (!validRevision(revision) || !codecs.invocationId.safeParse(id).success) return { status: "invalid" };
      const proof = await authority();
      return typeof proof === "string" ? { status: proof } : repository.admitAttempt(proof, id, revision);
    },
    async recordOutcome(receipt, revision, value) {
      const trusted = receiptFromThisLease(receipt);
      const outcome = codecs.outcome.safeParse(value);
      if (!trusted || !outcome.success || !validRevision(revision)) return "invalid";
      const proof = await authority();
      return typeof proof === "string" ? proof : repository.recordOutcome(proof, trusted, revision, outcome.data);
    },
    async recover(input, revision) {
      if (!validRevision(revision)) return { status: "invalid" };
      const intent = await prepare(input);
      if (typeof intent === "string") return { status: intent };
      const proof = await authority();
      return typeof proof === "string" ? { status: proof } : repository.recoverInvocation(proof, intent, revision);
    },
    async retainLateEvidence(receipt, value) {
      const trusted = receiptFromThisLease(receipt);
      const evidence = codecs.evidence.safeParse(value);
      if (!trusted || !evidence.success) return "invalid";
      return current() ? repository.retainLateEvidence(scope, trusted, evidence.data) : "unavailable";
    }
  };
}
