import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];

export function SearchPanel({ client, workspace }: { client: AgentContextApiClient; workspace: Workspace | undefined }) {
  const [query, setQuery] = useState("");
  const search = useMutation({
    mutationFn: () => client.searchKnowledge(workspace?.id ?? "", { query, strategy: "lexical", topK: 10 })
  });
  if (!workspace || workspace.type !== "knowledge") return <section><h2>Search</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Search</h2><p>Resource access is required.</p></section>;
  return <section><h2>Search published knowledge</h2>
    <form className="card stack" onSubmit={(event) => { event.preventDefault(); search.mutate(); }}>
      <label>Query<input required maxLength={10000} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <button type="submit" disabled={search.isPending}>Search</button>
    </form>
    <ErrorMessage error={search.error} />
    {search.data?.map((result) => <article className="card" key={result.chunkId}>
      <h3>{result.title}</h3>
      <p>Revision {result.revisionId} · chunk {result.chunkId}</p>
      {result.citation.headingPath.length > 0 && <p>Section: {result.citation.headingPath.join(" / ")}</p>}
      <pre>{result.excerpt}</pre>
      {result.citation.provenance.length > 0 && <p>Provenance: {result.citation.provenance.map((item) => `${item.type}:${item.referenceId}`).join(", ")}</p>}
    </article>)}
  </section>;
}
