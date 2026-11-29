import { knowledgeMessages } from "@agentcontext/domain";
import { KnowledgeAnswerDto, KnowledgeHitsDto, ExactCitationResultDto, KnowledgeQuestionDto, type KnowledgeAnswer } from "@agentcontext/contracts/knowledge-assistant";
import { canonicalJson } from "@agentcontext/domain";
import { GraphExecutionError } from "@agentcontext/domain/execution";
import type { RuntimeGraphState } from "@agentcontext/contracts/graph-runtime";
import type { ToolGateway } from "@agentcontext/ports/execution";
import type { GraphRun } from "./checkpoint-saver";
import { verifiedToolEvidence } from "./verified-evidence";
import { citationPointer, knowledgeContext } from "./knowledge-plan";
import { assessKnowledge } from "@agentcontext/domain/knowledge-assistant";

export async function buildKnowledgeAnswer(run: GraphRun, gateway: ToolGateway, state: RuntimeGraphState) {
  const input = KnowledgeQuestionDto.parse((await run.graphAccess()).protectedInput());
  const expected = knowledgeMessages(input, run.execution.effectiveLimits);
  const actual = state.messages.filter(m => m.role === "user" || m.role === "system").slice(-2);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new GraphExecutionError("INVALID_GRAPH_STATE");
  const context = knowledgeContext(state.messages);
  const evidence: KnowledgeAnswer["evidence"] = [];
  const discovered = new Set<string>();
  for await (const { base, value, call, intent } of verifiedToolEvidence(run, gateway, state.messages)) {
    const search = call.tool.id === "search-published" && call.tool.version === 3;
    const citations = search ? KnowledgeHitsDto.parse(value).hits.map(hit => hit.citation) : [ExactCitationResultDto.parse(value).citation];
    for (const [ordinal, citation] of citations.entries()) {
      const pointer = canonicalJson(citationPointer(citation));
      if (!search && (!discovered.has(pointer) || pointer !== canonicalJson(call.arguments))) throw new GraphExecutionError("INVALID_GRAPH_STATE");
      discovered.add(pointer);
      evidence.push({ ...base, argumentsHash: intent.argumentsHash, id: run.execution.id + ":" + base.attemptId + ":" + ordinal, citation });
    }
  }
  const incomplete = context.assessment.facets.some(f => f.state === "missing");
  const completion = !context.searches.size ? "no-search" : !incomplete ? "assessed" : context.searches.size >= 3 ? "retrieval-limit" :
    context.ids.size >= context.maxTools ? "tool-limit" : state.steps + 2 > context.maxSteps ? "step-limit" : "assessed";
  const retrieval = { searches: context.searches.size, exactReads: context.exact.size, completion };
  return KnowledgeAnswerDto.parse({
    kind: "knowledge-answer", version: 1, mode: "simulated-graph", synthetic: true,
    id: run.execution.id + ":answer", executionId: run.execution.id, question: input.question, evidence, retrieval, ...assessKnowledge(input.question, evidence)
  });
}
