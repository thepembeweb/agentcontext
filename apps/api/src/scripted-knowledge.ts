import { citationPointer, knowledgeContext, logicalKnowledgeQuery } from "@agentcontext/agent-framework";
import type { ModelRequest, ModelJsonObject, ProviderModelOutcome } from "@agentcontext/domain";

/** Simulated provider strategy. Each refinement selects an uncovered facet of the observed excerpts. */
export function knowledgeDecision(request: Pick<ModelRequest, "messages" | "tools" | "modelCallId">, canFundNextTurn = true): ProviderModelOutcome {
  const c = knowledgeContext(request.messages);
  const finish = { kind: "structured", value: { action: "answer" } } as const;
  const turn = Number(request.modelCallId.slice(5));
  if (!canFundNextTurn || c.ids.size >= c.maxTools || turn * 2 + 3 > c.maxSteps || c.assessment.clarification) return finish;
  function propose(id: string, version: number, args: ModelJsonObject): ProviderModelOutcome {
    const tool = request.tools.find(t => t.id === id && t.version === version);
    return tool ? { kind: "tool-calls", calls: [{ id: "request-" + turn, tool, arguments: args }] } : finish;
  }
  const missing = c.assessment.facets.filter(f => f.state === "missing");
  const truncated = c.evidence.find(e => e.citation.excerpt.length === 1200);
  if (truncated && missing.length && !c.exact.size) return propose("exact-citation", 2, citationPointer(truncated.citation));
  if (!c.searches.size || (missing.length && c.searches.size <= Math.min(missing.length, 2))) {
    const facet = missing[(c.searches.size - 1) % missing.length]?.facet ?? "";
    const query = !c.searches.size ? c.question.slice(0, 240) : (facet + " " +
      c.question.split(/[,?]/u)[0]).slice(0, 240);
    if (!c.searches.has(logicalKnowledgeQuery(query))) return propose("search-published", 3, { query, strategy: c.searches.size ? "lexical" : "hybrid", topK: 3, rerank: true });
  }
  const support = c.assessment.claims[0];
  const cited = support && c.evidence.find(e => e.id === support.evidence);
  if (cited && !c.exact.size) return propose("exact-citation", 2, citationPointer(cited.citation));
  return finish;
}
