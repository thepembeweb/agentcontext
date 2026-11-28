import { canonicalJson, type KnowledgeCitation, type ModelMessage, type ModelToolCall, type RequestedExecutionLimits, type VersionedReference } from "@agentcontext/domain";
import { GraphExecutionError } from "@agentcontext/domain/execution";
import { CitationPointerDto, ExactCitationResultDto, KnowledgeHitsDto, KnowledgeQuestionDto, KnowledgeSearchDto, type CitationPointer } from "@agentcontext/contracts/knowledge-assistant";
import { assessKnowledge, topics, words, type ExcerptEvidence } from "@agentcontext/domain/knowledge-assistant";

const reject = (): never => { throw new GraphExecutionError("INVALID_GRAPH_STATE"); };
export function citationPointer(c: KnowledgeCitation): CitationPointer {
  const { workspaceId, collectionId, documentId, revisionId, chunkId } = c;
  return { workspaceId, collectionId, documentId, revisionId, chunkId };
}
export function knowledgeMessages(input: { question: string }, limits: RequestedExecutionLimits) {
  return [{ role: "system" as const, text: JSON.stringify({ maxSteps: limits.maxSteps, maxTools: limits.maxToolInvocations }) },
  { role: "user" as const, text: input.question }];
}
export function knowledgeContext(messages: readonly ModelMessage[]) {
  const user = messages.find(m => m.role === "user");
  const frame = messages.filter(m => m.role === "system").at(-1);
  if (user?.role !== "user" || frame?.role !== "system") return reject();
  const { question } = KnowledgeQuestionDto.parse({ question: user.text });
  const { maxSteps, maxTools } = JSON.parse(frame.text) as { maxSteps: number; maxTools: number };
  const searches = new Set<string>(), exact = new Set<string>(), ids = new Set<string>();
  const evidence: ExcerptEvidence[] = [];
  const pending = new Map<string, ModelToolCall>();
  for (const msg of messages) {
    if (msg.role === "assistant" && "toolCalls" in msg) for (const call of msg.toolCalls) {
      if (ids.has(call.id)) return reject();
      ids.add(call.id);
      pending.set(call.id, call);
      if (call.tool.id === "search-published" && call.tool.version === 3) searches.add(logicalKnowledgeQuery(KnowledgeSearchDto.parse(call.arguments).query));
      else if (call.tool.id === "exact-citation" && call.tool.version === 2) exact.add(canonicalJson(CitationPointerDto.parse(call.arguments)));
      else return reject();
    }
    if (msg.role !== "tool") continue;
    const call = pending.get(msg.toolCallId);
    if (!call) return reject();
    pending.delete(msg.toolCallId);
    if (call.tool.id === "exact-citation") {
      const { citation } = ExactCitationResultDto.parse(msg.value);
      if (canonicalJson(citationPointer(citation)) !== canonicalJson(call.arguments)) return reject();
      evidence.push({ id: String(evidence.length), citation });
    } else {
      for (const hit of KnowledgeHitsDto.parse(msg.value).hits) evidence.push({ id: String(evidence.length), citation: hit.citation });
    }
  }
  if (pending.size) return reject();
  return { question, maxTools, maxSteps, searches, exact, ids, evidence, assessment: assessKnowledge(question, evidence) };
}
export const logicalKnowledgeQuery = (query: string) => [...new Set(words(query.normalize("NFKC")).filter(word => !["a", "an", "the", "of", "is", "are", "what", "which", "please", "does", "in"].includes(word)))].sort().join(" ");
export function validateKnowledgeCalls(c: ReturnType<typeof knowledgeContext>, calls: readonly ModelToolCall[], declared: readonly VersionedReference[], steps: number) {
  if (steps + 3 > c.maxSteps) throw new GraphExecutionError("GRAPH_STEP_LIMIT");
  if (!calls.length || calls.length + c.ids.size > Math.min(4, c.maxTools) || c.assessment.clarification) return reject();
  const ids = new Set(c.ids), queries = new Set(c.searches), exact = new Set(c.exact);
  for (const call of calls) {
    if (ids.has(call.id) || !declared.some(t => t.id === call.tool.id && t.version === call.tool.version)) return reject();
    ids.add(call.id);
    if (call.tool.id === "search-published" && call.tool.version === 3) {
      const q = KnowledgeSearchDto.parse(call.arguments).query;
      const key = logicalKnowledgeQuery(q);
      const subjects = topics(c.question);
      const permitted = subjects.length ? subjects : [...c.assessment.facets.flatMap(f => words(f.facet)),
      ...words(c.question).filter(t => ["order", "architecture", "operational", "processing", "asynchronous"].includes(t))];
      if (c.searches.size && c.assessment.status === "answered" && !/compare|conflict|disagree/iu.test(c.question)) return reject();
      if (!key || queries.has(key) || queries.size >= 3 || !words(q).some(t => permitted.includes(t))) return reject();
      queries.add(key);
    } else if (call.tool.id === "exact-citation" && call.tool.version === 2) {
      const p = canonicalJson(CitationPointerDto.parse(call.arguments));
      if (exact.has(p) || !c.evidence.some(e => canonicalJson(citationPointer(e.citation)) === p)) return reject();
      exact.add(p);
    } else return reject();
  }
}
