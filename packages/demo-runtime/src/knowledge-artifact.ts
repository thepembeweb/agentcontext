import { assessKnowledge } from "@agentcontext/domain/knowledge-assistant";
import { canonicalJson, type ModelJson } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { KnowledgeQuestionDto, KnowledgeAnswerDto, KnowledgeHitsDto, ExactCitationResultDto } from "@agentcontext/contracts/knowledge-assistant";
import type { ProtectedToolResult } from "@agentcontext/ports/execution";

export function validKnowledgeArtifact(value: ModelJson, execution: ExecutionRecord, input: unknown, consumed: readonly { invocationId: string; ref: string; result: ProtectedToolResult }[],
  linked: (id: string, attempt: string, hash: string) => boolean, browserReplay: boolean) {
  const answer = KnowledgeAnswerDto.safeParse(value), question = KnowledgeQuestionDto.safeParse(input);
  if (!answer.success || !question.success || answer.data.executionId !== execution.id ||
    answer.data.question !== question.data.question || (answer.data.mode === "browser-replay") !== browserReplay) return false;
  const { evidence, claims, facets, status, clarification, evidenceGaps } = answer.data;
  if (browserReplay && evidence.length) return false;
  const assessment = assessKnowledge(question.data.question, evidence);
  if (canonicalJson({ claims, facets, status, clarification }) !== canonicalJson({
    claims: assessment.claims, facets: assessment.facets, status: assessment.status, clarification: assessment.clarification
  }) || (!browserReplay && canonicalJson(evidenceGaps) !== canonicalJson(assessment.evidenceGaps))) return false;
  const expected = new Map(evidence.map(entry => [entry.id, entry]));
  let searches = 0, exactReads = 0;
  for (const { invocationId, ref, result } of consumed) {
    const search = result.tool.id === "search-published" && result.tool.version === 3;
    if (!search && (result.tool.id !== "exact-citation" || result.tool.version !== 2)) return false;
    if (search) searches++;
    else exactReads++;
    const citations = search ? KnowledgeHitsDto.parse(result.value).hits.map(hit => hit.citation) : [ExactCitationResultDto.parse(result.value).citation];
    for (const [ordinal, citation] of citations.entries()) {
      const id = execution.id + ":" + result.attemptId + ":" + ordinal;
      const entry = expected.get(id);
      if (!entry || entry.invocationId !== invocationId || entry.resultRef !== ref || entry.attemptId !== result.attemptId ||
          entry.tool.id !== result.tool.id || entry.tool.version !== result.tool.version || !linked(invocationId, result.attemptId, entry.argumentsHash) ||
          canonicalJson(citation) !== canonicalJson(entry.citation)) return false;
      expected.delete(id);
    }
  }
  return !expected.size && searches === answer.data.retrieval.searches && exactReads === answer.data.retrieval.exactReads;
}
