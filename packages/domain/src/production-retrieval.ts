import type { DocumentRevision, KnowledgeDocument } from "./knowledge";
import type { KnowledgeChunk, Publication } from "./knowledge-resources";

export const chunkingV1 = Object.freeze({
  version: "markdown-v1", tokenizer: "utf8-byte-upper-bound-v1", target: 1536, maximum: 2048,
  overlap: 128, minimum: 1, maxChunks: 512, normalization: "verbatim",
  headings: "atx-path", code: "prefer-fenced-block", tables: "prefer-block"
});
export type ChunkingProfile = Readonly<typeof chunkingV1> | (Omit<typeof chunkingV1,"version"|"target"|"maximum"|"overlap"|"maxChunks"> &
  { version: string; target: number; maximum: number; overlap: number; maxChunks: number });
export const embeddingV1 = Object.freeze({
  version: "openai-small-1536-v1", provider: "openai", model: "text-embedding-3-small", dimensions: 1536,
  normalization: "provider", maxInput: 8191, batchSize: 8, pricing: "openai-embedding-usd-2026-12-03-v1",billingUnit: "input-token", microUsdPerMillion: 20000
});
export const embeddingProfiles = Object.freeze({
  native: embeddingV1,
  compact: Object.freeze({ ...embeddingV1,version: "openai-small-1024-v1",dimensions: 1024 } as const)
});
export type EmbeddingConfiguration = (typeof embeddingProfiles)[keyof typeof embeddingProfiles];
export const voyageV1 = Object.freeze({ version: "voyage-lite-v1", model: "rerank-2.5-lite",pricing: "voyage-rerank-usd-2026-12-03-v1",billingUnit: "processed-token", microUsdPerMillion: 20000 });
export const retrievalProfiles = Object.freeze({
  fast: Object.freeze({ version: "fast-v1", lexical: 16, vector: 16, rerank: 0, topK: 10, latencyMs: 4000, microUsd: 200 }),
  balanced: Object.freeze({ version: "balanced-v1", lexical: 32, vector: 32, rerank: 12, topK: 10, latencyMs: 12000, microUsd: 2500 }),
  deep: Object.freeze({ version: "deep-v1", lexical: 64, vector: 64, rerank: 32, topK: 20, latencyMs: 25000, microUsd: 6500 })
});
export type RetrievalTier = keyof typeof retrievalProfiles;
export const retrievalLimits = Object.freeze({ queryBytes: 2048, documentBytes: 2048, generations: 128,
  members: 4096, rrfK: 60, annMultiplier: 20, timeoutMs: 10000, maxIndexMs: 120000, maxIndexMicroUsd: 30000 });
const encoder = new TextEncoder();
export const tokenBound = (value: string) => encoder.encode(value).length;
export const estimateMicroUsd = (tokens: number, rate: number = embeddingV1.microUsdPerMillion) => Math.ceil(tokens * rate / 1_000_000);
export async function retrievalDigest(text: string) {
  const hash = await crypto.subtle.digest("SHA-256",encoder.encode(text));
  return Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,"0")).join("");
}

// A byte-level tokenizer cannot emit more ordinary tokens than UTF-8 bytes. Track
// offsets in the original string so every window preserves exact citation text.
export async function productionChunks(document: KnowledgeDocument, revision: DocumentRevision, publication: Publication,
  config: ChunkingProfile = chunkingV1): Promise<KnowledgeChunk[]> {
  const { markdown } = revision;
  if (document.workspaceId !== revision.workspaceId || publication.workspaceId !== document.workspaceId ||
      publication.documentId !== document.id || revision.documentId !== document.id || publication.revisionId !== revision.id ||
      !markdown.trim() || /[\uD800-\uDFFF]/u.test(markdown) || ![config.overlap,config.target,config.maximum,config.maxChunks].every(Number.isSafeInteger) ||
      config.overlap < 0 || config.overlap + 4 > config.target || config.maximum < config.target || config.maximum > embeddingV1.maxInput ||
      config.maxChunks < 1 || config.maxChunks > 1000) throw new Error("Unsupported retrieval revision or chunk configuration");
  const boundaries = new Set<number>();
  const headings: { at: number; path: string[] }[] = [];
  let fence = "", offset = 0;
  let path: string[] = [];
  for (const line of markdown.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
    const mark = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) { fence = ""; boundaries.add(offset+line.length); }
    } else if (mark) { fence = mark; boundaries.add(offset); }
    else {
      const h = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/u.exec(line);
      if (h) {
        path = path.slice(0,h[1]!.length-1);
        path[h[1]!.length-1] = Array.from(h[2]!.trim()).join("").slice(0,200);
        headings.push({ at: offset,path: path.filter(Boolean) });
        boundaries.add(offset);
      }
      if (!line.trim()) boundaries.add(offset+line.length);
    }
    offset += line.length;
  }
  const chunks: KnowledgeChunk[] = [];
  let start = 0, covered = 0, heading = 0;
  while (covered < markdown.length) {
    let end = start, bytes = 0, preferred = 0, lineEnd = 0;
    const positions: { at: number; bytes: number }[] = [{ at: start,bytes: 0 }];
    while (end < markdown.length) {
      const point = String.fromCodePoint(markdown.codePointAt(end)!);
      const size = tokenBound(point);
      if (bytes + size > config.maximum) break;
      bytes += size;
      end += point.length;
      positions.push({ at: end,bytes });
      if (end > covered && boundaries.has(end)) { preferred = end; if (bytes >= config.target) break; }
      if (end > covered && point === "\n") lineEnd = end;
    }
    if (end < markdown.length) end = preferred || lineEnd || end;
    if (end <= covered || chunks.length >= config.maxChunks) throw new Error("Revision exceeds chunk budget");
    while (heading+1 < headings.length && headings[heading+1]!.at <= covered) heading++;
    const content = markdown.slice(start,end), contentHash = await retrievalDigest(content);
    const ordinal = chunks.length;
    const id = await retrievalDigest(JSON.stringify([document.organisationId,document.workspaceId,document.id,revision.id,
      publication.id,config,ordinal,contentHash]));
    chunks.push({ id, workspaceId: document.workspaceId, collectionId: document.collectionId, documentId: document.id,
      revisionId: revision.id, publicationId: publication.id, content, contentHash, ordinal,
      headingPath: headings[heading] && headings[heading]!.at <= covered ? [...headings[heading]!.path] : [],
      metadata: { title: document.title, start: String(start), end: String(end) }, provenance: structuredClone(revision.provenance),
      embeddingReference: null, indexVersion: config.version });
    covered = end;
    const endBytes = positions.find(p => p.at === end)!.bytes;
    start = positions.find(p => p.bytes >= endBytes-config.overlap)!.at;
  }
  return chunks;
}

export interface SearchHit { chunkId: string; generationId: string; score: number }
export function fuseRanks(lexical: readonly SearchHit[], vector: readonly SearchHit[]) {
  const ranks = new Map<string,{ chunkId: string; generationId: string; lexical: number | null; vector: number | null; fusion: number }>();
  for (const [stage,hits] of [["lexical",lexical],["vector",vector]] as const) {
    const seen = new Set<string>();
    for (const hit of hits) {
      if (seen.has(hit.chunkId)) continue;
      seen.add(hit.chunkId);
      const row = ranks.get(hit.chunkId) ?? { chunkId: hit.chunkId,generationId: hit.generationId,lexical: null,vector: null,fusion: 0 };
      if (row.generationId !== hit.generationId || !Number.isFinite(hit.score)) throw new Error("Invalid search identity");
      row[stage] = hit.score;
      row.fusion += 1/(retrievalLimits.rrfK+seen.size);
      ranks.set(hit.chunkId,row);
    }
  }
  return [...ranks.values()].sort((a,b) => b.fusion-a.fusion || (a.chunkId < b.chunkId ? -1 : 1));
}

export function validVector(vector: unknown, dimensions: number): vector is number[] {
  return Array.isArray(vector) && vector.length === dimensions && vector.every(n => typeof n === "number" && Number.isFinite(n)) &&
    vector.some(n => n !== 0);
}
