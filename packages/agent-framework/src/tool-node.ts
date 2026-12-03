import { interrupt } from "@langchain/langgraph";
import type { RuntimeApprovals } from "@agentcontext/ports";
import { GraphExecutionError, type ToolInvocationInput, type ToolInvocationResultLink } from "@agentcontext/domain/execution";
import { CheckpointJsonDto, ToolAttemptOutcomeDto } from "@agentcontext/contracts/execution";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { RuntimeGraphState } from "@agentcontext/contracts/graph-runtime";
import type { ToolGateway, ToolGatewayContext } from "@agentcontext/ports/execution";
import type { GraphRun, GraphBarrier } from "./checkpoint-saver";

function rejected(code: string): never {
  throw new GraphExecutionError(
    code === "stale_authorisation" || code === "authorisation_denied" ? "AUTHORIZATION_REVOKED" :
    code === "stale_lease" ? "EXECUTION_LEASE_LOST" : code === "budget_exhausted" ? "TOOL_BUDGET_EXHAUSTED" :
    code === "retry_exhausted" ? "TOOL_RETRY_EXHAUSTED" :
    ["in_flight", "blocked_unknown", "reconciliation_required", "provider_guarantee_required"].includes(code) ? "TOOL_OUTCOME_UNKNOWN" :
      "INVALID_TOOL_RESPONSE");
}

export async function toolContext(run: GraphRun): Promise<ToolGatewayContext> {
  const access = await run.graphAccess();
  return { access, ...(run.toolEffects && { effects: run.toolEffects }), signal: run.signal, retainLate: run.toolLedger.retainLateEvidence };
}

export async function executeLedgerTool(run: GraphRun, gateway: ToolGateway, input: ToolInvocationInput, barrier?: GraphBarrier, approvals?: RuntimeApprovals) {
  const intent = await run.toolLedger.ensureIntent(input);
  if (!("record" in intent)) return rejected(intent.status);
  await barrier?.("after-intent");
  const approval = approvals && await approvals.assess((await toolContext(run)).access, intent.record.invocationId, input.arguments);
  if (approval) {
    if (approval.status === "denied") throw new GraphExecutionError("APPROVAL_DENIED");
    if (approval.status === "expired") throw new GraphExecutionError("APPROVAL_EXPIRED");
    if (approval.status === "invalidated") throw new GraphExecutionError("APPROVAL_INVALIDATED");
    await barrier?.("before-approval-interrupt");
    // Re-enter every governed ordinal in the original order, including successful ledger replays.
    const signal = interrupt({ approvalId: approval.id, invocationId: intent.record.invocationId, checkpointId: input.checkpointId });
    if (signal !== approval.id || approval.status === "pending") throw new GraphExecutionError("APPROVAL_INVALIDATED");
  }
  let revision = intent.record.revision;
  // Only the ledger can allocate an additional attempt. The graph itself has no automatic node retry.
  for (;;) {
    const recovery = await run.toolLedger.recover(input, revision);
    if (recovery.status === "replay") {
      const attempt = recovery.record.attempts.at(-1);
      if (!attempt || attempt.evidence?.effect !== "completed") return rejected("invalid");
      const value = await gateway.retrieve(await toolContext(run), recovery.record.invocationId, recovery.resultRef);
      if (!CheckpointJsonDto.safeParse(value).success) return rejected("invalid");
      return { value, link: { invocationId: recovery.record.invocationId, attemptId: attempt.attemptId } };
    }
    if (recovery.status !== "decision") return rejected(recovery.status);
    const lastEvidence = recovery.record.attempts.at(-1)?.evidence;
    if (lastEvidence?.effect === "unknown" && lastEvidence.code === "output-withheld") throw new GraphExecutionError("OUTPUT_WITHHELD");
    if (approval?.status === "consumed" && recovery.record.effect !== "read-only" &&
        ["reconciliation_required","provider_guarantee_required"].includes(recovery.decision)) {
      if (!await gateway.reconcile?.(await toolContext(run), recovery.record.invocationId, recovery.record.revision)) return rejected("blocked_unknown");
      revision = recovery.record.revision + 1;
      continue;
    }
    if (recovery.decision === "known_failure" && recovery.record.effect !== "read-only" &&
        recovery.record.attempts.at(-1)?.evidence?.effect === "not-executed" &&
        recovery.record.attempts.at(-1)?.evidence?.externalRef === recovery.record.idempotencyKey) throw new GraphExecutionError("WRITE_CONFIRMED_ABSENT");
    if (recovery.decision !== "pending" && recovery.decision !== "retryable") return rejected(recovery.decision);
    if (approval?.status === "consumed") throw new GraphExecutionError("TOOL_OUTCOME_UNKNOWN");
    const admitted = await run.toolLedger.admitAttempt(recovery.record.invocationId, recovery.record.revision);
    if (admitted.status !== "admitted") return rejected(admitted.status);
    const { receipt } = admitted;
    await barrier?.("after-admission");
    const current = await toolContext(run);
    current.access.check();
    let outcome;
    try {
      const raw = await gateway.dispatch(current, { ...input, resource: input.resource, receipt, idempotencyKey: admitted.idempotencyKey, ...(approval && { approvalId: approval.id }) });
      const parsed = ToolAttemptOutcomeDto.safeParse(raw);
      outcome = parsed.success ? parsed.data : { effect: "unknown", code: "unobserved" } as const;
      if (!parsed.success) {
        await run.toolLedger.recordOutcome(receipt, admitted.revision, outcome);
        return rejected("invalid");
      }
    } catch (error) {
      if (error instanceof ToolGatewayError) {
        const result = await run.toolLedger.recordOutcome(receipt, admitted.revision, error.evidence);
        // The protected write gateway retains confirmed observations independently of worker advancement.
        if (result !== "recorded" && result !== "unchanged" && recovery.record.effect === "read-only") {
          await run.toolLedger.retainLateEvidence(receipt, error.evidence);
        }
        // The provider may have committed. Observation can retain that fact, but a withheld output cannot advance this graph.
        if (error.reason === "OUTPUT_WITHHELD") throw error;
        if (result === "recorded" && error.evidence.effect === "unknown" && recovery.record.effect !== "read-only") {
          if (await gateway.reconcile?.(await toolContext(run),receipt.invocationId,admitted.revision + 1)) {
            revision = admitted.revision + 2;
            continue;
          }
          return rejected("blocked_unknown");
        }
      }
      if (error instanceof GraphExecutionError) throw error;
      outcome = { effect: "unknown", code: "unobserved" } as const;
    }
    await barrier?.("after-tool-effect");
    const stored = await run.toolLedger.recordOutcome(receipt, admitted.revision, outcome);
    if (stored !== "recorded" && stored !== "unchanged") {
      const evidence = outcome.effect === "completed" ? { effect: "completed",
        ...(recovery.record.effect !== "read-only" && { externalRef: outcome.externalRef }) } : outcome;
      const retained = run.toolLedger.retainLateEvidence(receipt, evidence);
      if (recovery.record.effect === "read-only") await retained;
      else await retained.catch(() => {});
      return rejected(stored);
    }
    await barrier?.("after-tool-outcome");
    revision = admitted.revision + 1;
  }
}

export async function runToolNode(run: GraphRun, gateway: ToolGateway, state: RuntimeGraphState, parentId: unknown, barrier?: GraphBarrier, approvals?: RuntimeApprovals) {
  if (state.outcome?.kind !== "tool-calls" || typeof parentId !== "string" ||
      (await (run.persistence ?? await run.graphAccess()).checkpoint())?.id !== parentId) throw new GraphExecutionError("INCOMPATIBLE_CHECKPOINT");
  await barrier?.("after-proposal-checkpoint");
  const messages = [...state.messages];
  const links: ToolInvocationResultLink[] = [];
  for (const [ordinal, call] of state.outcome.calls.entries()) {
    const occurrence = { namespace: "", nodeId: "tools", occurrence: "turn-" + state.turn, ordinal };
    const context = await toolContext(run);
    context.access.check();
    const recorded = await run.toolLedger.recordedIntent(occurrence);
    const resource = recorded ? recorded.resource : await gateway.selectResource(context, call.tool, call.arguments);
    if (!resource && run.execution.compositionSnapshot.tools.some(b => b.tool.id === call.tool.id && b.connectorId)) return rejected("invalid");
    const input = { occurrence,
      checkpointId: parentId, tool: call.tool, arguments: call.arguments, resource,
      proposal: { modelCallId: call.modelCallId, proposalId: call.id } };
    const { value, link } = await executeLedgerTool(run, gateway, input, barrier, approvals);
    messages.push({ role: "tool", toolCallId: call.id, value });
    links.push(link);
  }
  return { ...state, outcome: null, messages, edge: { parentId, links } };
}
