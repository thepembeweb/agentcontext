import { ModelSearchQueryDto } from "./model-gateway";
import { GuardedQuestionDto } from "./execution-input";
import { z } from "zod";
import { KnowledgeCitationDto, RetrievalInput, RetrievalResultFields } from "./knowledge-resources";
import { VersionedReferenceDto } from "./agent-composition";
import { ToolInvocationResultLinkDto } from "./execution-recovery";

export const KnowledgeQuestionDto = z.object({ question: GuardedQuestionDto }).strict();
export const KnowledgeDecisionDto = z.object({ action: z.literal("answer") }).strict();
export const KnowledgeSearchDto = z.object({
  query: ModelSearchQueryDto, strategy: RetrievalInput.shape.strategy.removeDefault(),
  topK: z.number().int().min(1).max(3), rerank: z.boolean()
}).strict();
export const BoundedCitationDto = KnowledgeCitationDto.extend({ excerpt: z.string().min(1).max(1200) });
export const CitationPointerDto = KnowledgeCitationDto.pick({
  workspaceId: true, collectionId: true, documentId: true, revisionId: true, chunkId: true
});
export const KnowledgeHitDto = RetrievalResultFields.pick({
  title: true, rank: true, lexicalScore: true, vectorScore: true, fusionScore: true, rerankScore: true
}).extend({ citation: BoundedCitationDto });
export const KnowledgeHitsDto = z.object({ hits: z.array(KnowledgeHitDto).max(3) }).strict();
const ExactCitationDto = BoundedCitationDto.extend({ excerpt: z.string().min(1).max(2400) });
export const ExactCitationResultDto = z.object({ citation: ExactCitationDto }).strict();

const label = z.string().min(1).max(240);
const reference = z.string().min(1).max(320);
const status = z.enum(["answered", "partial", "conflicting", "clarification", "insufficient"]);
export const FacetAssessmentDto = z.object({
  facet: label, state: z.enum(["supported", "missing", "conflicting"]), evidence: z.array(reference).max(12)
}).strict();
export const KnowledgeAnswerDto = z.object({
  kind: z.literal("knowledge-answer"), version: z.literal(1), synthetic: z.literal(true),
  mode: z.enum(["simulated-graph", "browser-replay"]), executionId: reference, id: reference,
  question: KnowledgeQuestionDto.shape.question, status, clarification: label.nullable(),
  retrieval: z.object({
    searches: z.number().int().min(0).max(3), exactReads: z.number().int().min(0).max(4),
    completion: z.enum(["assessed", "no-search", "retrieval-limit", "tool-limit", "step-limit", "browser-replay"])
  }).strict(),
  facets: z.array(FacetAssessmentDto).min(1).max(6), evidenceGaps: z.array(label).max(6),
  claims: z.array(z.object({
    facet: label, text: z.string().min(1).max(1200),
    attribution: z.enum(["published", "source", "interview", "inferred", "mixed"]), evidence: reference
  }).strict()).max(48),
  evidence: z.array(ToolInvocationResultLinkDto.extend({
    id: reference, tool: VersionedReferenceDto,
    argumentsHash: z.string().regex(/^[a-f0-9]{64}$/u), resultRef: reference, citation: ExactCitationDto
  })).max(12)
}).strict().superRefine((a, ctx) => {
  const evidence = new Map(a.evidence.map(e => [e.id, e]));
  const labels = new Set(a.facets.map(f => f.facet));
  const supported = a.facets.filter(f => f.state === "supported");
  const conflicting = a.facets.some(f => f.state === "conflicting");
  const expected = a.clarification ? "clarification" : conflicting ? "conflicting" : !supported.length ? "insufficient" :
    supported.length === a.facets.length ? "answered" : "partial";
  const invalid = evidence.size !== a.evidence.length || labels.size !== a.facets.length || expected !== a.status ||
    (a.clarification && a.claims.length > 0) || a.id !== a.executionId + ":answer" ||
    (a.retrieval.searches + a.retrieval.exactReads > 4) ||
    (a.mode === "browser-replay" && (a.evidence.length > 0 || a.retrieval.completion !== "browser-replay" || a.retrieval.searches + a.retrieval.exactReads !== 0)) ||
    a.evidence.some(e => !e.id.startsWith(a.executionId + ":") || e.resultRef !== "tool:" + e.attemptId) ||
    a.claims.some(c => !labels.has(c.facet) || !evidence.get(c.evidence)?.citation.excerpt.includes(c.text)) ||
    a.facets.some(f => {
      const claims = a.claims.filter(c => c.facet === f.facet);
      const refs = new Set(claims.map(c => c.evidence));
      return new Set(f.evidence).size !== f.evidence.length || f.evidence.some(id => !refs.has(id)) || refs.size !== f.evidence.length ||
        (f.state === "missing") !== (refs.size === 0) || (f.state === "conflicting" && new Set(claims.map(c => c.text)).size < 2);
    });
  if (invalid) ctx.addIssue({ code: "custom", message: "Inconsistent knowledge evidence" });
});
export type KnowledgeAnswer = z.infer<typeof KnowledgeAnswerDto>;
export type KnowledgeSearch = z.infer<typeof KnowledgeSearchDto>;
export type CitationPointer = z.infer<typeof CitationPointerDto>;
