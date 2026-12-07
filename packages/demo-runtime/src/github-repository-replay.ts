import { GitHubRepositoryDecision, GitHubRepositoryInvestigation, githubReadCatalogue, githubAgentReads } from "@agentcontext/contracts/github-reads";
import { ToolAttemptOutcomeDto } from "@agentcontext/contracts/execution";
import type { ModelMessage } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { ExecutionHandler, ToolGateway } from "@agentcontext/ports/execution";
import { githubFixtureDecision } from "./github-repository-tools";

/** Browser execution uses the same scripted decisions and governed tool attempts as the server fixture. */
export function githubRepositoryReplay(gateway: ToolGateway): ExecutionHandler {
  return { async execute(run) {
    const access = await run.graphAccess();
    const snapshot = run.execution.compositionSnapshot;
    const context = { access, signal: run.signal, retainLate: run.toolLedger.retainLateEvidence };
    if ((await run.persistCheckpoint({ id: "repository-0", graph: snapshot.graph, namespace: "",
      parentId: null, formatVersion: 1, state: { synthetic: true }, pendingWrites: [] })) !== "persisted") {
      return { status: "failed", code: "INVALID_GRAPH_STATE" };
    }
    const messages: ModelMessage[] = [];
    for (let ordinal = 0; ordinal < githubAgentReads.length; ordinal++) {
      const checkpointId = "repository-" + ordinal;
      const decision = githubFixtureDecision({ executionId: run.execution.id, modelCallId: "turn-" + (ordinal + 1),
        composition: snapshot, messages, tools: snapshot.tools.map(binding => binding.tool) });
      const call = decision?.kind === "tool-calls" ? decision.calls[0] : undefined;
      if (!call) return { status: "failed", code: "INVALID_GRAPH_STATE" };
      const resource = await gateway.selectResource(context, call.tool, call.arguments);
      if (!resource) return { status: "failed", code: "AUTHORIZATION_REVOKED" };
      const input = { checkpointId, tool: call.tool, arguments: call.arguments, resource,
        occurrence: { namespace: "", nodeId: "repository-read", occurrence: "interactive", ordinal } };
      const intent = await run.toolLedger.ensureIntent(input);
      if (!("record" in intent)) return { status: "failed", code: "INVALID_GRAPH_STATE" };
      const admitted = await run.toolLedger.admitAttempt(intent.record.invocationId, intent.record.revision);
      if (admitted.status !== "admitted") return { status: "failed", code: "INVALID_GRAPH_STATE" };
      const { receipt, revision, idempotencyKey } = admitted;
      try {
        const outcome = ToolAttemptOutcomeDto.parse(await gateway.dispatch(context, { ...input, receipt, idempotencyKey }));
        if (await run.toolLedger.recordOutcome(receipt, revision, outcome) !== "recorded" || outcome.effect !== "completed") {
          return { status: "failed", code: "INVALID_TOOL_RESPONSE" };
        }
        const value = await gateway.retrieve(context, receipt.invocationId, outcome.resultRef);
        const linked = await run.persistCheckpoint({ id: "repository-" + (ordinal + 1), parentId: checkpointId, graph: snapshot.graph,
          namespace: "", formatVersion: 1, state: { synthetic: true }, pendingWrites: [],
          invocationResults: [{ invocationId: receipt.invocationId, attemptId: receipt.attemptId }] });
        if (linked !== "persisted") return { status: "failed", code: "INVALID_GRAPH_STATE" };
        messages.push({ role: "tool", toolCallId: call.id, value });
      } catch (error) {
        if (error instanceof ToolGatewayError) {
          const status = await run.toolLedger.recordOutcome(receipt, revision, error.evidence);
          if (status !== "recorded" && status !== "unchanged") await run.toolLedger.retainLateEvidence(receipt, error.evidence);
        }
        return { status: "failed", code: "INVALID_TOOL_RESPONSE" };
      }
    }
    const decision = githubFixtureDecision({ executionId: run.execution.id, modelCallId: "turn-5",
      composition: snapshot, messages, tools: snapshot.tools.map(binding => binding.tool) });
    const file = messages.at(-1);
    const evidence = githubReadCatalogue["github.repository.file.read"].result.parse(file?.role === "tool" ? file.value : null);
    const { repositoryId, fullName, commitSha, path, observedAt } = evidence;
    if (decision?.kind !== "structured") return { status: "failed", code: "INVALID_GRAPH_STATE" };
    await access.stageResult(GitHubRepositoryInvestigation.parse({ kind: "github-repository-investigation",
      synthetic: true, executionId: run.execution.id, ...GitHubRepositoryDecision.parse(decision.value), repositoryId, fullName, commitSha, path, observedAt }));
    return { status: "succeeded", summary: "Protected synthetic repository investigation available." };
  } };
}
