import { CitationParams } from "@agentcontext/contracts";

export type CitationLink = ReturnType<typeof CitationParams.parse>;

export function citationHref(source: { workspaceId: string; documentId: string; revisionId: string; chunkId: string }) {
  return "#/source?" + new URLSearchParams({ id: source.workspaceId, documentId: source.documentId,
    revisionId: source.revisionId, chunkId: source.chunkId });
}

export function readCitationLink(hash: string): CitationLink | undefined {
  if (!hash.startsWith("#/source?")) return undefined;
  const parsed = CitationParams.safeParse(Object.fromEntries(new URLSearchParams(hash.slice("#/source?".length))));
  return parsed.success ? parsed.data : undefined;
}
