import { createPublishedKnowledgeTool, type PublishedKnowledgeDependencies } from "@agentcontext/application/execution";
import { CitationPointerDto, ExactCitationResultDto, KnowledgeHitsDto, KnowledgeSearchDto, type CitationPointer } from "@agentcontext/contracts/knowledge-assistant";
import type { ExecutionRecord } from "@agentcontext/domain/execution";

function registration(id: string, version: number) {
  return {
    tool: { id, version }, inputSchema: { id: "schema-" + id + "-input", version },
    outputSchema: { id: "schema-" + id + "-output", version }
  };
}
export const knowledgeSearch = { ...registration("search-published", 3), input: KnowledgeSearchDto, output: KnowledgeHitsDto };
export const exactCitation = { ...registration("exact-citation", 2), input: CitationPointerDto, output: ExactCitationResultDto };
export const knowledgeRegistrations = [knowledgeSearch, exactCitation];
export function knowledgeTools(deps: PublishedKnowledgeDependencies, discovered: (e: ExecutionRecord, p: CitationPointer) => boolean) {
  return [createPublishedKnowledgeTool(deps, knowledgeSearch, {
    kind: "search", parameters: args => KnowledgeSearchDto.parse(args), citations: value => KnowledgeHitsDto.parse(value).hits.map(hit => hit.citation)
  }), createPublishedKnowledgeTool(deps, exactCitation, {
    kind: "exact", pointer: args => CitationPointerDto.parse(args), discovered, citations: value => [ExactCitationResultDto.parse(value).citation]
  })];
}
