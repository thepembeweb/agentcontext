import type { KnowledgeChunk, RetrievalResult } from "@agentcontext/domain";
import type { PublicationDirectory, RetrievalDirectory } from "@agentcontext/ports";
import type { KnowledgeService } from "./knowledge";
import type { RequestActor } from "./workspaces";

export class RetrievalService {
  constructor(private readonly deps: {
    chunks: RetrievalDirectory;
    publications: PublicationDirectory;
    knowledge: KnowledgeService;
  }) {}

  async search(actor: RequestActor, workspaceId: string, input: { query: string; strategy: "lexical" | "vector" | "hybrid"; topK: number }): Promise<RetrievalResult[]> {
    const publications = new Set((await this.deps.publications.listAllPublications(workspaceId)).filter((item) => item.status === "published").map((item) => item.id));
    const terms = input.query.toLowerCase().split(/[^a-z0-9]+/u).filter((term) => term.length > 1);
    const chunks = await this.deps.chunks.listChunks(workspaceId);
    const ranked: { chunk: KnowledgeChunk; score: number }[] = [];
    for (const chunk of chunks) {
      if (!publications.has(chunk.publicationId)) continue;
      let document;
      try {
        document = await this.deps.knowledge.getDocument(actor, workspaceId, chunk.documentId);
      } catch {
        continue;
      }
      if (document.status !== "published" || document.publishedRevisionId !== chunk.revisionId) continue;
      const text = `${chunk.content}\n${chunk.metadata.title ?? ""}`.toLowerCase();
      const score = terms.reduce((total, term) => total + (text.includes(term) ? 1 : 0), 0);
      if (score > 0) ranked.push({ chunk, score });
    }
    return ranked.sort((left, right) => right.score - left.score || left.chunk.ordinal - right.chunk.ordinal)
      .slice(0, input.topK).map(({ chunk, score }, index) => {
        const lexicalScore = input.strategy === "vector" ? null : score / Math.max(terms.length, 1);
        const excerpt = chunk.content.length > 5000 ? `${chunk.content.slice(0, 4997)}...` : chunk.content;
        return {
          chunkId: chunk.id, documentId: chunk.documentId, revisionId: chunk.revisionId,
          title: chunk.metadata.title ?? "Published document", excerpt,
          lexicalScore, vectorScore: input.strategy === "lexical" ? null : null,
          fusionScore: null, rerankScore: null, rank: index + 1,
          citation: { workspaceId: chunk.workspaceId, collectionId: chunk.collectionId,
            documentId: chunk.documentId, revisionId: chunk.revisionId, chunkId: chunk.id,
            headingPath: [...chunk.headingPath], excerpt, provenance: chunk.provenance.map((entry) => ({ ...entry })) }
        };
      });
  }
}
