import { citationPointer, knowledgeContext, logicalKnowledgeQuery } from "@agentcontext/agent-framework";
import type { ModelRequest, ModelJsonObject, ProviderModelOutcome } from "@agentcontext/domain";

import { interpretKnowledge, topics, words, type KnowledgeFacet } from "@agentcontext/domain/knowledge-assistant";

const searchVocabulary: Partial<Record<KnowledgeFacet["kind"], readonly string[]>> = {
  retry: ["retry configuration backoff", "redelivery maximum attempts"],
  visibility: ["queue visibility timeout", "message invisibility interval seconds"],
  timeout: ["execution timeout configuration", "function duration limit seconds"],
  queue: ["queue selection", "messaging technology routing"],
  rationale: ["selection rationale", "decision constraints alternatives"],
  processing: ["processing service", "handler responsibility"],
  ownership: ["service ownership", "responsible team"],
  responsibility: ["service responsibilities", "owned operations"],
  components: ["architecture components"], architecture: ["architecture flow"],
  procedure: ["operational procedure", "runbook steps"]
};

function refinement(c: ReturnType<typeof knowledgeContext>, missing: KnowledgeFacet[]) {
  // Try each unresolved clause before spending the last search on another formulation of one clause.
  for (const variant of [0, 1]) for (const facet of missing) {
    const vocabulary = searchVocabulary[facet.kind]?.[variant];
    if (!vocabulary) continue;
    const subject = facet.terms.length ? facet.terms : words(facet.clause).filter(t => ["order", "processing", "asynchronous", "lambda"].includes(t));
    if (!subject.length) continue;
    const clauseTerms = topics(facet.clause);
    const terms = [...subject, ...clauseTerms, ...words(vocabulary)];
    // Reuse an observed queue name only when its supporting quotation names the same subject.
    if (facet.kind === "retry" && variant === 1) {
      const queue = c.assessment.claims.find(claim => claim.facet === "Queue" && subject.every(t => words(claim.text).includes(t)));
      const technology = queue?.text.match(/\b(?:SQS|Kafka|RabbitMQ)\b/iu)?.[0];
      if (technology) terms.push(technology.toLowerCase());
    }
    const query = [...new Set(terms)].join(" ").slice(0,240);
    if (!c.searches.has(logicalKnowledgeQuery(query))) return query;
  }
  return undefined;
}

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
  const missing = interpretKnowledge(c.question).facets.filter(f => c.assessment.facets.some(row => row.facet === f.label && row.state === "missing"));
  const truncated = c.evidence.find(e => e.citation.excerpt.length === 1200);
  if (truncated && missing.length && !c.exact.size) return propose("exact-citation", 2, citationPointer(truncated.citation));
  const query = !c.searches.size ? c.question.slice(0,240) : c.searches.size < 3 ? refinement(c,missing) : undefined;
  if (query) return propose("search-published", 3, { query, strategy: c.searches.size ? "lexical" : "hybrid", topK: 3, rerank: true });
  const support = c.assessment.claims[0];
  const cited = support && c.evidence.find(e => e.id === support.evidence);
  if (cited && !c.exact.size) return propose("exact-citation", 2, citationPointer(cited.citation));
  return finish;
}
