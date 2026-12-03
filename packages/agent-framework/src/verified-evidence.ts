import { canonicalJson, sha256, type ModelMessage } from "@agentcontext/domain";
import { GraphExecutionError } from "@agentcontext/domain/execution";
import type { ToolGateway } from "@agentcontext/ports/execution";
import type { GraphRun } from "./checkpoint-saver";
import { toolContext } from "./tool-node";

const invalid = (): never => { throw new GraphExecutionError("INVALID_GRAPH_STATE"); };
/** Rebuild provenance from the successful ledger attempt, linked checkpoint and current protected result. */
export async function* verifiedToolEvidence(run: GraphRun, gateway: ToolGateway, messages: readonly ModelMessage[]) {
  const seen = new Set<string>();
  const checkpoints = await (run.persistence ?? await run.graphAccess()).checkpoints();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !("toolCalls" in msg)) continue;
    for (const [ordinal, call] of msg.toolCalls.entries()) {
      const occurrence = { namespace: "", nodeId: "tools", occurrence: call.modelCallId, ordinal };
      const intent = await run.toolLedger.recordedIntent(occurrence);

      const attempt = intent?.attempts.at(-1);
      if (!intent || intent.occurrence.namespace !== occurrence.namespace || intent.occurrence.nodeId !== occurrence.nodeId ||
        intent.occurrence.occurrence !== occurrence.occurrence || intent.occurrence.ordinal !== ordinal ||
        intent.proposal?.modelCallId !== call.modelCallId || intent.status !== "succeeded" || intent.proposal?.proposalId !== call.id ||
        intent.tool.id !== call.tool.id || intent.tool.version !== call.tool.version || seen.has(call.id) ||
        attempt?.evidence?.effect !== "completed") return invalid();
      const linked = checkpoints.some(cp => cp.parentId === intent.checkpointId &&
        cp.invocationResults?.some(link => link.invocationId === intent.invocationId && link.attemptId === attempt.attemptId));
      if (!linked || attempt.invocationId !== intent.invocationId || intent.organisationId !== run.execution.organisationId ||
        intent.workspaceId !== run.execution.workspaceId || intent.principalId !== run.execution.principalId ||
        intent.graph.id !== run.execution.compositionSnapshot.graph.id || intent.graph.version !== run.execution.compositionSnapshot.graph.version ||
        !run.execution.compositionSnapshot.tools.some(b => b.tool.id === call.tool.id && b.tool.version === call.tool.version) ||
        await sha256(canonicalJson(call.arguments)) !== intent.argumentsHash || intent.executionId !== run.execution.id ||
        intent.simulationGeneration !== run.execution.simulationGeneration) return invalid();
      const resultRef = "tool:" + attempt.attemptId;
      const value = await gateway.retrieve(await toolContext(run), intent.invocationId, resultRef);
      const message = messages.find(m => m.role === "tool" && m.toolCallId === call.id);
      if (message?.role !== "tool" || canonicalJson(message.value) !== canonicalJson(value)) return invalid();
      const base = { tool: intent.tool, invocationId: intent.invocationId, attemptId: attempt.attemptId, resultRef };
      seen.add(call.id);
      yield { base, value, call, intent };
    }
  }
  if (messages.filter(m => m.role === "tool").length !== seen.size) return invalid();
}
