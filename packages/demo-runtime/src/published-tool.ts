import { PublishedSearchInputDto, PublishedSearchOutputDto } from "@agentcontext/contracts/investigation";
import { createPublishedKnowledgeTool, type PublishedKnowledgeDependencies } from "@agentcontext/application/execution";

export const publishedTool = { id: "search-published", version: 2 } as const;
export const publishedInput = { id: "schema-search-published-input", version: 2 } as const;
export const publishedOutput = { id: "schema-search-published-output", version: 2 } as const;

export function publishedKnowledgeTool(deps: PublishedKnowledgeDependencies) {
  return createPublishedKnowledgeTool(deps, {
    tool: publishedTool, inputSchema: publishedInput, outputSchema: publishedOutput,
    input: PublishedSearchInputDto, output: PublishedSearchOutputDto
  }, {
    kind: "lexical", query: args => PublishedSearchInputDto.parse(args).query, citations: value => PublishedSearchOutputDto.parse(value).citations
  });
}
