import {
  fingerprint, IamState, MongoExecutionStore, MongoGraphState, PersistenceError,
  type Attribution, type ExecutionAuthority, type MongoInfrastructure
} from "@agentcontext/adapters-mongodb";
import { ApprovalSummaryDto, atlassianJiraTaskPage, type AtlassianManagementCommand } from "@agentcontext/contracts";
import { ExecutionCheckpointInputDto, ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import {
  IndependentJiraTaskCreationPreparationDto, IndependentJiraTaskMutationDto, IndependentJiraTaskPreparationDto,
  IndependentJiraTaskProposalDto, JiraCreateInputDto, type IndependentJiraTaskOutcome
} from "@agentcontext/contracts/jira-write";
import { canonicalJson, independentJiraTaskCreation, jiraProjectId, sha256, type HumanApproval } from "@agentcontext/domain";
import { executionBudgetSnapshot, maxExecutionLeaseMs, toolOperationKey, type ExecutionRecord } from "@agentcontext/domain/execution";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import { buildJiraTaskOperation } from "./jira-task";
import type { composeAtlassianOperations } from "./operations";

type Operations = Awaited<ReturnType<typeof composeAtlassianOperations>>;
type Settlement = ReturnType<typeof atlassianJiraTaskPage.parse>["executionSettlement"];
type Command = Extract<AtlassianManagementCommand, { executionId: string } | { operation: "prepare-jira-task" }>;
const { tool, capability, effect } = independentJiraTaskCreation;
const denied = (): never => { throw new PersistenceError("not_found"); };
const stale = (): never => { throw new PersistenceError("conflict"); };
const limits = { maxSteps: 5, maxDurationMs: 60_000, maxToolInvocations: 1, maxRetries: 0, maxTotalTokens: 128, maxCostUsdMicros: 100 };

export function createForegroundJiraTasks(runtime: MongoInfrastructure, clock: Clock, ids: IdGenerator,
  authority: ExecutionAuthority, operations: Operations) {
  type Draft = { actor: Attribution; proposal: ReturnType<typeof IndependentJiraTaskProposalDto.parse>; expires: number };
  const drafts = new Map<string, Draft>();
  let preparing = 0;

  async function execute(actor: Attribution, input: Command, cancellation?: AbortSignal) {
    cancellation?.throwIfAborted();
    const mode = await runtime.transaction("foreground-jira-workspace", tx => new IamState(tx, actor.organisationId)
      .one("workspace_modes", { workspaceId: actor.workspaceId, mode: "independent", status: "active" }));
    if (!mode) return denied();
    const service = operations.authenticate(actor);
    const store = new MongoExecutionStore(runtime, actor, mode.generation, authority, clock, ids);
    const now = clock.now().getTime();

    if (input.operation === "prepare-jira-task") {
      const { target, projectKey } = await operations.taskTarget(actor, input.id);
      if (target.binding.setupRevision !== input.setupRevision || target.binding.accessRevision !== input.accessRevision) return stale();
      const args = JiraCreateInputDto.parse({ ...input.request, projectKey });
      return prepare(store, target, args, input.operationId, cancellation);
    }

    const executionId = input.executionId, draft = drafts.get(executionId);
    const sameDraftOwner = !!draft && fingerprint(draft.actor) === fingerprint(actor);
    const liveDraft = sameDraftOwner && draft.expires > now;
    if (input.operation === "request-jira-task-approval" && liveDraft) {
      const approval = await service.requestIndependentJiraTaskApproval(draft.proposal);
      return page(draft.proposal, approval, "requester");
    }

    // Durable lookup binds the review to its execution and current enrollment under the canonical store fence.
    const current = await runtime.transaction("foreground-jira-identity", tx => new IamState(tx, actor.organisationId)
      .one("exec_records", { workspaceId: actor.workspaceId, executionId, simulationGeneration: mode.generation, foreground: true }));
    if (!current) return denied();
    const requester = current.principalId === actor.principalId;
    const saved = await store.withExecution(executionId, requester ? "result" : "review", async u => {
      const state = new IamState(u.tx, actor.organisationId);
      return (await state.one("exec_approvals", { ...u.scope, "value.binding.preview.operation": "jira-create-issue@2" }))?.value;
    });
    if (!saved) {
      if (!requester || current.sessionId !== actor.sessionId) return denied();
      const connectorId = current.value.compositionSnapshot.tools.find(entry => entry.tool.id === tool.id)?.connectorId;
      if (!connectorId) return denied();
      await operations.taskTarget(actor, connectorId);
      if (input.operation === "inspect-jira-task" && liveDraft && !current.value.completedAt) {
        return page(draft.proposal, null, "requester");
      }
      await store.abandonForegroundJiraTask(executionId, sameDraftOwner && !liveDraft ? { fence: draft.proposal.fence } : undefined);
      if (sameDraftOwner && !liveDraft) drafts.delete(executionId);
      return stale();
    }
    const preview = saved.binding.preview;
    if (preview.operation !== "jira-create-issue@2" || !preview.creation || !saved.binding.connectorId) return denied();
    const owner = { ...actor, principalId: current.principalId, sessionId: current.sessionId };
    const admitted = await operations.taskTarget(owner, saved.binding.connectorId);
    const target = IndependentJiraTaskCreationPreparationDto.shape.target.parse({ ...admitted.target, creation: preview.creation });
    if (fingerprint(target) !== preview.authorityHash) return denied();
    const presentation = { target, args: preview.parameters };
    const review = { target, executionId, simulationGeneration: mode.generation, approvalId: saved.id, deadline: Date.parse(saved.expiresAt) };

    if (!requester) {
      if (input.operation === "resolve-jira-task-approval") {
        return page(presentation, await service.resolveIndependentJiraTaskApproval(review, input.resolution), "reviewer");
      }
      if (input.operation !== "inspect-jira-task") return denied();
      const visible = (await service.listIndependentJiraTaskApprovals(review)).items.find(item => item.id === saved.id);
      if (!visible) return denied();
      return page(presentation, visible, "reviewer");
    }

    if (input.operation === "resolve-jira-task-approval") return denied();
    const mutation = (receipt: unknown) => IndependentJiraTaskMutationDto.parse({
      ...presentation, receipt, approvalId: saved.id, deadline: Date.parse(saved.expiresAt)
    });
    if (saved.consumption) {
      const result = await recover(service, mutation(saved.consumption.receipt));
      if (result.executionSettlement === "settled") drafts.delete(executionId);
      return page(presentation, saved, "requester", result.outcome, false, result.executionSettlement);
    }

    let settlement: Settlement = current.value.completedAt ? "settled" : "open";
    if (!liveDraft && current.sessionId === actor.sessionId && settlement === "open") {
      settlement = await store.abandonForegroundJiraTask(executionId, sameDraftOwner ? { fence: draft.proposal.fence } : undefined);
      if (sameDraftOwner) drafts.delete(executionId);
    }
    if (input.operation === "request-jira-task-approval") return stale();
    if (input.operation === "dispatch-jira-task") {
      if (!liveDraft || settlement !== "open" || saved.status !== "approved") return stale();
      const receipt = await service.admitIndependentJiraTask(draft.proposal, saved.id);
      const request = mutation(receipt);
      const result = await service.createIndependentJiraTask(request, cancellation).then(
        () => recover(service, request),
        (failure: unknown) => recover(service, request).catch(() => { throw failure; })
      );
      if (result.executionSettlement === "settled") drafts.delete(executionId);
      return page(presentation, { ...saved, status: "consumed" }, "requester", result.outcome, false, result.executionSettlement);
    }
    return page(presentation, saved, "requester", null, liveDraft && settlement === "open", settlement);
  }

  async function recover(service: ReturnType<Operations["authenticate"]>, request: ReturnType<typeof IndependentJiraTaskMutationDto.parse>) {
    try { return await service.reconcileIndependentJiraTask(request); }
    catch (failure) {
      const outcome = await service.recoverIndependentJiraTask(request).catch(() => { throw failure; });
      return { outcome, executionSettlement: "recovery-required" as const };
    }
  }

  async function prepare(store: MongoExecutionStore, target: ReturnType<typeof IndependentJiraTaskPreparationDto.shape.target.parse>,
    args: ReturnType<typeof JiraCreateInputDto.parse>, key: string, cancellation?: AbortSignal) {
    const { actor, generation } = store, { organisationId, workspaceId, principalId } = actor;
    const selected = { connectorId: target.binding.id, projectId: target.projectId, args };
    const keyHash = await sha256(canonicalJson(["foreground-jira-task", key]));
    const prior = await store.findStart(keyHash, selected, "foreground");
    if (prior) {
      if (prior === "input_conflict") return stale();
      const previous = drafts.get(prior.existing.id);
      const sameOwner = previous && fingerprint(previous.actor) === fingerprint(actor);
      if (!sameOwner || previous.expires <= clock.now().getTime()) {
        await store.abandonForegroundJiraTask(prior.existing.id, sameOwner ? { fence: previous.proposal.fence } : undefined);
        if (sameOwner) drafts.delete(prior.existing.id);
        return stale();
      }
      return page(previous.proposal, null, "requester");
    }
    for (const [id, draft] of drafts) {
      if (draft.expires <= clock.now().getTime()) drafts.delete(id);
    }
    if (drafts.size + preparing >= 128) return stale();
    const timestamp = clock.now().toISOString(), executionId = ids.next("jira-task"), graph = { id: "graph-atlassian-jira-task", version: 1 };
    const agentProfileId = "foreground-atlassian-jira", agentProfileVersionId = "foreground-atlassian-jira-v1";
    const record: ExecutionRecord = { id: executionId, organisationId, workspaceId, principalId, agentProfileId,
      compositionSnapshot: { schemaVersion: 1, organisationId, workspaceId, agentProfileId, agentProfileVersionId, agentProfileVersion: 1,
        graph, archetype: { id: "workflow", version: 1 }, tools: [{ tool, connectorId: target.binding.id }], skills: [],
        connectorBindings: [{ connectorId: target.binding.id, mode: "independent", resourceIds: [target.projectId], requiredCapabilities: [capability] }],
        knowledgeScopes: [], policyReferences: [], executionLimits: limits,
        modelConfiguration: { providerId: "controlled", modelId: "foreground-jira-task", maxOutputTokens: 1 } },
      effectiveLimits: limits, budget: executionBudgetSnapshot(limits, [], 0), status: "queued", createdAt: timestamp,
      queuedAt: timestamp, updatedAt: timestamp, startedAt: null, completedAt: null, cancellationRequestedAt: null,
      simulationGeneration: generation, workerAttempts: 0, revision: 1, terminalOutcome: null, correlationId: ids.next("correlation") };
    const preparation: NonNullable<Parameters<MongoExecutionStore["abandonForegroundJiraTask"]>[1]> = {};
    preparing++;
    try {
      if (await store.create(record, keyHash, selected, "foreground") !== "created") return stale();
      preparation.admitted = true;
      const claim = await store.acquireForegroundLease(executionId, "foreground-jira-task", maxExecutionLeaseMs);
      if (claim.status !== "acquired") return stale();
      const { lease } = claim;
      preparation.fence = lease;
      if ((await store.transition(lease, 1, "running", null)).status !== "updated") return stale();

      const checkpointId = "jira-task-proposal", occurrence = { namespace: "", nodeId: "tools", occurrence: "turn-1", ordinal: 0 };
      const checkpoint = ExecutionCheckpointInputDto.parse({ id: checkpointId, parentId: null, namespace: "", graph,
        formatVersion: 1, pendingWrites: [], state: { format: 1,
          checkpoint: { v: 4, id: checkpointId, ts: timestamp, channel_versions: {}, versions_seen: {}, channel_values: { data: {
            format: 1, graph, executionId, steps: 2, turn: 1, messages: [], edge: null, finished: false,
            outcome: { kind: "tool-calls", calls: [{ id: "proposal", modelCallId: "turn-1", tool, arguments: args }] }
          } } }, metadata: { source: "loop", step: 2, parents: {} }, newVersions: {} } });
      if (await new MongoGraphState(store, lease).persistCheckpoint(checkpoint) !== "persisted") return stale();
      const invocationId = await sha256(JSON.stringify(["agentcontext-invocation-v1", organisationId, workspaceId,
        executionId, generation, graph.id, graph.version, "", occurrence.nodeId, occurrence.occurrence, occurrence.ordinal]));
      const argumentsHash = await sha256(canonicalJson(args)), resource = { id: jiraProjectId(args.projectKey) };
      const idempotencyKey = await toolOperationKey(invocationId, tool, target.binding.id, resource, argumentsHash);
      const command = IndependentJiraTaskProposalDto.parse({ target, args, deadline: Date.parse(lease.expiresAt),
        fence: ToolAttemptReceiptDto.shape.fence.strip().parse(lease), intent: {
          tool, connectorId: target.binding.id, resource, invocationId, idempotencyKey, argumentsHash,
          argumentHashAlgorithm: "sha256-json-v1", checkpointId, occurrence, effect, maxAttempts: 1
        } });
      const prepared = await operations.authenticate(actor).prepareIndependentJiraTaskCreation(command, cancellation);
      cancellation?.throwIfAborted();
      if (prepared.validUntil <= clock.now().getTime()) return stale();
      const proposal = IndependentJiraTaskProposalDto.parse({ ...command, target: prepared.target, deadline: prepared.validUntil });
      drafts.set(executionId, { actor, proposal, expires: prepared.validUntil });
      return page(proposal, null, "requester");
    } catch (error) {
      if (preparation.admitted && await store.abandonForegroundJiraTask(executionId, preparation) !== "settled") return stale();
      throw error;
    } finally { preparing--; }
  }

  function page(input: Pick<ReturnType<typeof IndependentJiraTaskProposalDto.parse>, "target" | "args"> & { fence?: { executionId: string } },
    record: HumanApproval | null, relationship: "requester" | "reviewer",
    outcome: IndependentJiraTaskOutcome | null = null, liveDraft = false, executionSettlement?: Settlement) {
    const executionId = record?.binding.executionId ?? input.fence?.executionId;
    const target = IndependentJiraTaskCreationPreparationDto.shape.target.parse(input.target);
    const approval = record && ApprovalSummaryDto.parse({
      id: record.id, revision: record.revision, status: record.status, createdAt: record.createdAt, expiresAt: record.expiresAt
    });
    return atlassianJiraTaskPage.parse({ executionId, preview: buildJiraTaskOperation({ ...input, target }), approval, outcome, executionSettlement,
      mayReview: relationship === "reviewer" && record?.status === "pending",
      mayDispatch: relationship === "requester" && liveDraft && record?.status === "approved",
      mayRequestApproval: relationship === "requester" && !record });
  }

  return execute;
}
