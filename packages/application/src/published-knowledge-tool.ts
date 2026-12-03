import { guardrailLimits, safeContent } from "@agentcontext/domain";
import type { KnowledgeCitation, ModelJson, ModelJsonObject } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { AuthorisationService, AuthorisationWriteProof } from "@agentcontext/ports";
import type { ProtectedKnowledgeTool } from "@agentcontext/ports/execution";
import type { KnowledgeService } from "./knowledge";
import type { RetrievalService } from "./retrieval";

function selection(execution: ExecutionRecord, legacy: boolean) {
  const scopes = structuredClone(execution.compositionSnapshot.knowledgeScopes);
  const workspaces = [...new Set(scopes.map(scope => scope.workspaceId))].sort();
  if (!workspaces.length || (legacy ? workspaces.length !== 1 || scopes.some(s => s.type === "workspace") :
      workspaces.length > 4 || scopes.length > 16)) throw new ToolGatewayError("RESOURCE_SCOPE");
  const permits = (workspaceId: string, documentId: string, collectionId: string) => scopes.some(s =>
    s.workspaceId === workspaceId && (s.type === "workspace" || (s.type === "document" ? s.documentId === documentId : s.collectionId === collectionId)));
  return {
    workspaces, permits, actor: {
      organisationId: execution.organisationId, principalId: execution.principalId,
      requestId: execution.correlationId
    }
  };
}

export interface PublishedKnowledgeDependencies {
  knowledge: KnowledgeService; retrieval: Pick<RetrievalService,"search"|"getCitation">; iam: AuthorisationService;
  current(proof: AuthorisationWriteProof, time: number): boolean;
  sourceGuard(citation: KnowledgeCitation): () => boolean;
  retained(citation: KnowledgeCitation, mode: "published" | "searchable" | "historical"): boolean;
}

type Pointer = Pick<KnowledgeCitation, "workspaceId" | "collectionId" | "documentId" | "revisionId" | "chunkId">;
type Operation =
  | { kind: "lexical"; query(args: ModelJsonObject): string }
  | { kind: "search"; parameters(args: ModelJsonObject): { query: string; strategy: "lexical" | "vector" | "hybrid"; topK: number; rerank: boolean } }
  | { kind: "exact"; pointer(args: ModelJsonObject): Pointer; discovered(execution: ExecutionRecord, pointer: Pointer): boolean };
// Retrieval represents longer chunks with a 5,000-unit preview. The smaller source ceiling rejects every such preview.
function projectCitation(citation: KnowledgeCitation, length: 1200 | 2400, title?: string) {
  if (citation.excerpt.length > guardrailLimits.sourceExcerptUnits ||
      !safeContent(title === undefined ? citation : [title, citation], guardrailLimits.sourceCitationBytes)) return null;
  const projected = { ...citation, provenance: citation.provenance.map(entry => ({ ...entry })), excerpt: citation.excerpt.slice(0, length) };
  return safeContent(title === undefined ? projected : [title, projected], guardrailLimits.messageBytes) ? projected : null;
}

/** Exact historical publication read. Its proof remains required at every derived disclosure. */
export async function readScopedPublication(deps: PublishedKnowledgeDependencies, execution: ExecutionRecord, pointer: Pointer) {
  const { actor, permits } = selection(execution, false);
  if (!permits(pointer.workspaceId, pointer.documentId, pointer.collectionId)) throw new ToolGatewayError("RESOURCE_SCOPE");
  const proof = await deps.knowledge.citationReadProof(actor, pointer.workspaceId, pointer.documentId);
  const citation = await deps.retrieval.getCitation(actor, pointer.workspaceId, pointer.documentId, pointer.revisionId, pointer.chunkId);
  if (citation.collectionId !== pointer.collectionId) throw new ToolGatewayError("RESOURCE_SCOPE");
  const projected = projectCitation(citation, 2400);
  if (!projected) throw new ToolGatewayError("OUTPUT_WITHHELD");
  const source = deps.sourceGuard(citation);
  return { excerpt: projected.excerpt, current: (time: number) => source() && deps.current(proof, time) && deps.retained(citation, "historical") };
}

export async function readKnowledgeTool(retrieval: PublishedKnowledgeDependencies["retrieval"],decode: Operation,
  execution: ExecutionRecord,args: ModelJsonObject,withheld?: () => void): Promise<ModelJsonObject> {
  const project = (...input: Parameters<typeof projectCitation>) => {
    const result = projectCitation(...input);
    if (!result) withheld?.();
    return result;
  };
  const { workspaces, permits, actor } = selection(execution, decode.kind === "lexical");
  if (decode.kind === "exact") {
    const p = decode.pointer(args);
    if (!permits(p.workspaceId,p.documentId,p.collectionId) || !decode.discovered(execution,p)) throw new ToolGatewayError("RESOURCE_SCOPE");
    const citation = await retrieval.getCitation(actor,p.workspaceId,p.documentId,p.revisionId,p.chunkId);
    if (citation.collectionId !== p.collectionId) throw new ToolGatewayError("RESOURCE_SCOPE");
    const excerpt = project(citation, 2400);
    if (!excerpt) throw new ToolGatewayError("OUTPUT_WITHHELD");
    return { citation: excerpt };
  }
  const parameters = decode.kind === "search" ? decode.parameters(args) :
    { query: decode.query(args), strategy: "lexical" as const, topK: 3, rerank: true };
  const lists = await Promise.all(workspaces.map(workspaceId => retrieval.search(actor, workspaceId, {
    ...parameters, documentScope: doc => permits(workspaceId,doc.id,doc.collectionId)
  })));
  if (decode.kind === "lexical") return { citations: lists[0]!.flatMap(hit => project(hit.citation, 1200, hit.title) ?? []) };
  // Interleave workspace-local ranks. Scores retain their original M2 meaning.
  const hits = [];
  for (let i = 0; i < parameters.topK; i++) for (const list of lists) {
    const hit = list[i];
    if (hit && hits.length < parameters.topK) {
      const { title, rank, lexicalScore, vectorScore, fusionScore, rerankScore } = hit;
      const citation = project(hit.citation, 1200, title);
      if (!citation) continue;
      hits.push({ title, rank, lexicalScore, vectorScore, fusionScore, rerankScore, citation });
    }
  }
  return { hits };
}

export function createPublishedKnowledgeTool(deps: PublishedKnowledgeDependencies,
  registration: Omit<ProtectedKnowledgeTool, "read" | "authorise">, decode: Operation & {
    citations(value: ModelJson): KnowledgeCitation[];
  }): ProtectedKnowledgeTool {
  return {
    ...registration,
    ...(decode.kind === "exact" && {
      approvalCitation: decode.pointer,
      async approvalCitationGuard(e: ExecutionRecord, pointer: Pointer, reviewer: boolean) {
        if (!reviewer && !decode.discovered(e, pointer)) throw new ToolGatewayError("RESOURCE_SCOPE");
        return (await readScopedPublication(deps, e, pointer)).current;
      }
    }),
    read: (execution,args,withheld) => readKnowledgeTool(deps.retrieval,decode,execution,args,withheld),
    async authorise(execution, value, historical = false) {
      try {
        const { workspaces, permits, actor } = selection(execution, decode.kind === "lexical");
        const proofs = await Promise.all(workspaces.map(workspaceId => deps.iam.requireForWrite({ ...actor, workspaceId, action: "knowledge:read" })));
        const citations = value === undefined ? [] : decode.citations(value);
        const sources = citations.map(c => deps.sourceGuard(c));
        for (const c of citations) {
          const { workspaceId } = c;
          if (!permits(workspaceId, c.documentId, c.collectionId)) throw new ToolGatewayError("RESOURCE_SCOPE");
          const exact = await deps.retrieval.getCitation(actor, workspaceId, c.documentId, c.revisionId, c.chunkId);
          if (JSON.stringify(projectCitation(exact, decode.kind === "exact" ? 2400 : 1200)) !== JSON.stringify(c)) throw new ToolGatewayError("RESULT_ACCESS");
          proofs.push(await deps.knowledge.citationReadProof(actor, workspaceId, c.documentId));
        }
        const retention = historical || decode.kind === "exact" ? "historical" : decode.kind === "search" ? "searchable" : "published";
        return time => sources.every(current => current()) && proofs.every(p => deps.current(p, time)) && citations.every(c => deps.retained(c, retention));
      } catch (cause) { throw new ToolGatewayError("RESULT_ACCESS", undefined, { cause }); }
    }
  };
}
