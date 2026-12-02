import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { citationHref } from "./citation-link";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];

export function SearchPanel({ client, workspace }: { client: AgentContextApiClient; workspace: Workspace | undefined }) {
  const [query, setQuery] = useState("");
  const [strategy, setStrategy] = useState<"lexical" | "vector" | "hybrid">("lexical");
  const [collectionIds, setCollectionIds] = useState<string[]>([]);
  const [tags, setTags] = useState("");
  const [rerank, setRerank] = useState(false);
  const collections = useQuery({
    queryKey: ["search", workspace?.id, "collections"],
    queryFn: () => client.listCollections(workspace!.id),
    enabled: !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources
  });
  const search = useMutation({
    mutationFn: () => client.searchKnowledge(workspace?.id ?? "", {
      query, strategy, topK: 10, collectionIds,
      tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean), rerank
    })
  });
  const citation = useMutation({
    mutationFn: (input: { documentId: string; revisionId: string; chunkId: string }) =>
      client.getCitation(workspace?.id ?? "", input.documentId, input.revisionId, input.chunkId)
  });
  if (!workspace || workspace.type !== "knowledge") return <section><h2>Search</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Search</h2><p>Resource access is required.</p></section>;
  const show = (value: number | null) => value === null ? null : value.toFixed(2);
  return <section><h2>Search published knowledge</h2>
    <p>Vector and hybrid use deterministic simulated embeddings. Optional reranking is a local lexical heuristic; no external model is contacted.</p>
    <form className="card stack" onSubmit={(event) => { event.preventDefault(); search.mutate(); }}>
      <label>Query<input required maxLength={10000} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>Strategy<select value={strategy} onChange={(event) => setStrategy(
        event.target.value === "vector" ? "vector" : event.target.value === "hybrid" ? "hybrid" : "lexical")}>
        <option value="lexical">lexical</option><option value="vector">vector (simulated)</option>
        <option value="hybrid">hybrid (simulated)</option>
      </select></label>
      <label>Collections
        <select multiple value={collectionIds} onChange={(event) => setCollectionIds(
          Array.from(event.currentTarget.selectedOptions, (option) => option.value))}>
          {collections.data?.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}
        </select>
      </label>
      <label>Tags, comma-separated<input maxLength={2600} value={tags} onChange={(event) => setTags(event.target.value)} /></label>
      <label><input type="checkbox" checked={rerank} onChange={(event) => setRerank(event.target.checked)} />
        Apply deterministic reranking</label>
      <button type="submit" disabled={search.isPending}>Search</button>
    </form>
    <ErrorMessage error={search.error} />
    <ErrorMessage error={collections.error} />
    <ErrorMessage error={citation.error} />
    {search.data && <p role="status">Evidence {search.data.evidenceAvailability.status}
      ({search.data.evidenceAvailability.supportingChunkCount} supporting chunks; availability does not assess whether
      the evidence answers the question).
      Authorized diagnostics: {search.data.diagnostics.authorizedDocumentCount} documents,{" "}
      {search.data.diagnostics.eligibleChunkCount} eligible chunks, {search.data.diagnostics.matchedChunkCount} matches.</p>}
    {search.data?.data.map((result) => <article className="card" key={result.chunkId}>
      <h3>{result.title}</h3>
      <p>Revision {result.revisionId} · chunk {result.chunkId}</p>
      <p>Scores:{result.lexicalScore !== null && ` lexical ${show(result.lexicalScore)}`}
        {result.vectorScore !== null && ` · vector ${show(result.vectorScore)}`}
        {result.fusionScore !== null && ` · fusion ${show(result.fusionScore)}`}
        {result.rerankScore !== null && ` · rerank ${show(result.rerankScore)}`}</p>
      {result.citation.headingPath.length > 0 && <p>Section: {result.citation.headingPath.join(" / ")}</p>}
      <pre>{result.excerpt}</pre>
      {result.citation.provenance.length > 0 && <p>Provenance: {result.citation.provenance.map((item) => `${item.type}:${item.referenceId}`).join(", ")}</p>}
      <button type="button" disabled={citation.isPending} onClick={() => citation.mutate({
        documentId: result.documentId, revisionId: result.revisionId, chunkId: result.chunkId
      })}>Resolve exact citation</button>
      {citation.data?.chunkId === result.chunkId && <p role="status">Citation revalidated for revision {citation.data.revisionId}.{" "}<a href={citationHref(citation.data)}>Open cited source revision</a></p>}
    </article>)}
  </section>;
}
