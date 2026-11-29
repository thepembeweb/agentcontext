import type { ModelGateway } from "@agentcontext/ports";
import { eligibleToolPayload, guardrailLimits, inspectJson, canonicalJson, sha256, type ModelRequest, type VersionedReference } from "@agentcontext/domain";
import { GraphExecutionError } from "@agentcontext/domain/execution";
import { CheckpointJsonDto } from "@agentcontext/contracts/execution";
import { ModelRequestDto, ModelResultDto } from "@agentcontext/contracts/model-gateway";
import type { RuntimeGraphState } from "@agentcontext/contracts/graph-runtime";
import type { GraphRun, GraphBarrier } from "./checkpoint-saver";

async function requestFingerprint(request: ModelRequest): Promise<string> {
  const bounded = CheckpointJsonDto.safeParse(JSON.parse(JSON.stringify(request)));
  if (!bounded.success) throw new GraphExecutionError("INVALID_GRAPH_STATE");
  return sha256(canonicalJson(bounded.data));
}

export async function runModelNode(run: GraphRun, model: ModelGateway, state: RuntimeGraphState,
  tools: readonly VersionedReference[], trustedSystemMessages: readonly string[], barrier?: GraphBarrier) {
  const { execution } = run;
  const turn = state.turn + 1;
  const modelCallId = "turn-" + turn;
  const request = ModelRequestDto.safeParse({
    modelCallId, executionId: execution.id, composition: execution.compositionSnapshot, messages: state.messages,
    tools, limits: { maxRetries: 0 }
  });
  if (!request.success) throw new GraphExecutionError("INVALID_GRAPH_STATE");
  const fingerprint = await requestFingerprint(request.data);
  const access = await run.graphAccess();
  let result = access.modelOutcome(modelCallId, fingerprint);
  if (!result) {
    const available = access.budget();
    // Trusted per-call ceilings. M3.2 checks the provider exposure estimate against the grant.
    const allowance = {
      maxTotalTokens: Math.min(available.tokens.available ?? Infinity, 4096),
      maxCostUsdMicros: Math.min(available.costUsdMicros.available ?? Infinity, 10000)
    };
    if (allowance.maxTotalTokens < 1 || allowance.maxCostUsdMicros < 1) throw new GraphExecutionError("MODEL_BUDGET_EXHAUSTED");
    await barrier?.("before-reservation");
    const reservation = await run.budget.reserve(modelCallId, allowance);
    if (reservation !== "reserved") throw new GraphExecutionError(
      reservation === "authorisation_denied" || reservation === "stale_authorisation" ? "AUTHORIZATION_REVOKED" :
      reservation === "stale_lease" ? "EXECUTION_LEASE_LOST" : reservation === "insufficient" ? "MODEL_BUDGET_EXHAUSTED" :
        "MODEL_OUTCOME_UNAVAILABLE");
    await barrier?.("after-reservation");
    const { deadlineMs, remainingMs } = (await run.graphAccess()).timeAllowance();
    let dispatchError: unknown;
    result = await model.invoke(request.data, {
      trustedSystemMessages, policy: { maxRetries: 0 }, remaining: { ...allowance, timeoutMs: remainingMs },
      executionDeadlineMs: deadlineMs, signal: run.signal,
      dispatchGuard: async () => {
        try {
          await barrier?.("before-provider-issue");
          const current = await run.graphAccess();
          return () => {
            try { return current.timeAllowance().remainingMs; } catch (error) { dispatchError = error; throw error; }
          };
        } catch (error) { dispatchError = error; throw error; }
      }
    });
    try {
      await barrier?.("after-model-response");
      if (dispatchError) throw dispatchError;
      const decoded = ModelResultDto.safeParse(result);
      if (!decoded.success) throw new GraphExecutionError("MODEL_FAILURE");
      // The gateway may include optional undefined fields. Store its validated JSON representation.
      const serialised: unknown = JSON.parse(JSON.stringify(decoded.data));
      if (!CheckpointJsonDto.safeParse(serialised).success) throw new GraphExecutionError("INVALID_GRAPH_STATE");
      const persisted = ModelResultDto.parse(serialised);
      (await run.graphAccess()).completeModel(modelCallId, fingerprint, persisted);
      result = persisted;
    } catch (error) {
      // Accounting evidence already incurred can settle even if protected outcome persistence is denied.
      await run.budget.reconcile(modelCallId, result);
      throw error;
    }
    await barrier?.("after-model-commit");
  }
  const outcome = ModelResultDto.parse(result).outcome;
  if (outcome.kind === "failure" && outcome.code === "output_withheld") throw new GraphExecutionError("OUTPUT_WITHHELD");
  if (outcome.kind === "failure" && outcome.code === "tool_payload_blocked") throw new GraphExecutionError("TOOL_PAYLOAD_BLOCKED");
  if (outcome.kind === "tool-calls" && outcome.calls.some(call => !eligibleToolPayload(call.tool, call.arguments))) {
    throw new GraphExecutionError("TOOL_PAYLOAD_BLOCKED");
  }
  if (inspectJson(outcome, guardrailLimits.checkpointBytes, { content: true, optionalFields: true }) === "sensitive") {
    throw new GraphExecutionError("OUTPUT_WITHHELD");
  }
  const messages = [...state.messages];
  if (outcome.kind === "tool-calls") messages.push({ role: "assistant", toolCalls: outcome.calls,
    ...(outcome.text ? { text: outcome.text } : {}) });
  else if (outcome.kind === "text") messages.push({ role: "assistant", text: outcome.text });
  return { ...state, turn, messages, outcome, edge: null };
}
