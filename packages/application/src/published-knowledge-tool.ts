import type { KnowledgeCitation, KnowledgeScope, ModelJson, ModelJsonObject } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { AuthorisationService, AuthorisationWriteProof } from "@agentcontext/ports";
import type { ProtectedKnowledgeTool } from "@agentcontext/ports/execution";
import type { KnowledgeService } from "./knowledge";
import type { RetrievalService } from "./retrieval";

function selection(execution: ExecutionRecord) {
  const scopes = execution.compositionSnapshot.knowledgeScopes;
  const workspaceId = scopes[0]?.workspaceId;
  if (!workspaceId || scopes.some(s => s.workspaceId !== workspaceId || s.type === "workspace")) throw new ToolGatewayError("RESOURCE_SCOPE");
  const permits = (documentId: string, collectionId: string) => scopes.some((s: KnowledgeScope) =>
    s.type === "document" ? s.documentId === documentId : s.type === "collection" && s.collectionId === collectionId);
  return {
    workspaceId, permits, actor: {
      organisationId: execution.organisationId, principalId: execution.principalId,
      requestId: execution.correlationId
    }
  };
}

export interface PublishedKnowledgeDependencies {
  knowledge: KnowledgeService; retrieval: RetrievalService; iam: AuthorisationService;
  current(proof: AuthorisationWriteProof, time: number): boolean;
  sourceGuard(citation: KnowledgeCitation): () => boolean;
  retained(citation: KnowledgeCitation, historical: boolean): boolean;
}

export function createPublishedKnowledgeTool(deps: PublishedKnowledgeDependencies,
  registration: Omit<ProtectedKnowledgeTool, "read" | "authorise">, decode: {
    query(args: ModelJsonObject): string;
    citations(value: ModelJson): KnowledgeCitation[];
  }): ProtectedKnowledgeTool {
  return {
    ...registration,
    async read(execution, args) {
      const { workspaceId, permits, actor } = selection(execution);
      const query = decode.query(args);
      const results = await deps.retrieval.search(actor, workspaceId, {
        query, strategy: "lexical", topK: 3, rerank: true,
        documentScope: doc => permits(doc.id, doc.collectionId)
      });
      return { citations: results.map(({ citation }) => ({ ...citation, excerpt: citation.excerpt.slice(0, 1200) })) };
    },
    async authorise(execution, value, historical = false) {
      try {
        const { workspaceId, permits, actor } = selection(execution);
        const proofs = [await deps.iam.requireForWrite({ ...actor, workspaceId, action: "knowledge:read" })];
        const citations = value === undefined ? [] : decode.citations(value);
        const sources = citations.map(c => deps.sourceGuard(c));
        for (const c of citations) {
          if (c.workspaceId !== workspaceId || !permits(c.documentId, c.collectionId)) throw new ToolGatewayError("RESOURCE_SCOPE");
          const exact = await deps.retrieval.getCitation(actor, workspaceId, c.documentId, c.revisionId, c.chunkId);
          if (JSON.stringify({ ...exact, excerpt: exact.excerpt.slice(0, 1200) }) !== JSON.stringify(c)) throw new ToolGatewayError("RESULT_ACCESS");
          proofs.push(await deps.knowledge.citationReadProof(actor, workspaceId, c.documentId));
        }
        return time => sources.every(current => current()) && proofs.every(p => deps.current(p, time)) && citations.every(c => deps.retained(c, historical));
      } catch { throw new ToolGatewayError("RESULT_ACCESS"); }
    }
  };
}
