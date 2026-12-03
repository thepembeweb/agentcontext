import { eligibleToolPayload, canonicalJson, sha256, type ToolDefinition } from "@agentcontext/domain";
import {
  toolArgumentsHashAlgorithm, toolOperationKey, type ToolOccurrence, type ExecutionLease, type ExecutionRecord, type ToolAttemptOutcome, type ToolAttemptReceipt,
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

  const { invocationFor, prepare } = prepareExecutionInvocations(execution,deps.compositions,codecs);

  function receiptFromThisLease(receipt: ToolAttemptReceipt): ToolAttemptReceipt | null {
    const parsed = codecs.receipt.safeParse(receipt);
    if (!parsed.success) return null;
    const fence = parsed.data.fence;
    return fence.executionId === lease.executionId && fence.simulationGeneration === lease.simulationGeneration &&
      fence.leaseId === lease.leaseId && fence.workerId === lease.workerId && fence.fencingToken === lease.fencingToken ? parsed.data : null;
  }

  return {
    async invocationBudget() {
      return current() && !signal.aborted ? repository.invocationBudget(scope) : null;
    },
    async recordedIntent(occurrence) {
      if (!current() || signal.aborted) return null;
      return repository.findInvocation(scope, await invocationFor(occurrence));
    },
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

export function prepareExecutionInvocations(execution: ExecutionRecord,compositions: Pick<CompositionRepository,"findTool">,
  codecs: Pick<ToolLedgerCodecs,"intentInput" | "tool">) {
  function invocationFor({ namespace, nodeId, occurrence, ordinal }: ToolOccurrence) {
    const graph = execution.compositionSnapshot.graph;
    const scope = execution;
    return sha256(JSON.stringify(["agentcontext-invocation-v1", scope.organisationId, scope.workspaceId,
      scope.id, scope.simulationGeneration, graph.id, graph.version, namespace, nodeId, occurrence, ordinal]));
  }

  async function prepare(raw: unknown): Promise<ToolInvocationIntent | "invalid" | "unpinned_tool"> {
    const parsed = codecs.intentInput.safeParse(raw);
    if (!parsed.success) return "invalid";
    const input = parsed.data;
    if (!eligibleToolPayload(input.tool, input.arguments)) return "invalid";
    const canonicalArguments = canonicalJson(input.arguments);
    const snapshot = execution.compositionSnapshot;
    const binding = snapshot.tools.find(({ tool }) => tool.id === input.tool.id && tool.version === input.tool.version);
    if (!binding) return "unpinned_tool";
    const definition = codecs.tool.safeParse(await compositions.findTool(binding.tool));
    if (!definition.success || definition.data.id !== binding.tool.id || definition.data.version !== binding.tool.version) {
      return "unpinned_tool";
    }
    const connectorId = binding.connectorId ?? null;
    const connector = snapshot.connectorBindings.find((candidate) => candidate.connectorId === connectorId);
    const resource = input.resource;
    if ((connectorId && !connector) || (resource && [resource, ...(resource.members ?? [])].some(row =>
      !connector?.resourceIds.includes(row.id) || (row.region !== undefined && !connector.regions?.includes(row.region))))) return "invalid";
    const [invocationId, argumentsHash] = await Promise.all([invocationFor(input.occurrence), sha256(canonicalArguments)]);
    const idempotencyKey = await toolOperationKey(invocationId,binding.tool,connectorId,resource,argumentsHash);
    return {
      invocationId, idempotencyKey, occurrence: input.occurrence, checkpointId: input.checkpointId, tool: binding.tool,
      argumentsHash, argumentHashAlgorithm: toolArgumentsHashAlgorithm,
      proposal: input.proposal, resource, connectorId, effect: definition.data.sideEffect, maxAttempts: definition.data.maxAttempts
    };
  }
  return { invocationFor,prepare };
}
