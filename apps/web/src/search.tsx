import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];

export function SearchPanel({ client, workspace }: { client: AgentContextApiClient; workspace: Workspace | undefined }) {
  const [query, setQuery] = useState("");
  const [strategy, setStrategy] = useState<"lexical" | "vector" | "hybrid">("lexical");
  const search = useMutation({
    mutationFn: () => client.searchKnowledge(workspace?.id ?? "", { query, strategy, topK: 10 })
  });
  if (!workspace || workspace.type !== "knowledge") return <section><h2>Search</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Search</h2><p>Resource access is required.</p></section>;
  const show = (value: number | null) => value === null ? null : value.toFixed(2);
  return <section><h2>Search published knowledge</h2>
    <p>Vector and hybrid strategies use a deterministic simulated embedding; no external model is contacted.</p>
    <form className="card stack" onSubmit={(event) => { event.preventDefault(); search.mutate(); }}>
      <label>Query<input required maxLength={10000} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>Strategy<select value={strategy} onChange={(event) => setStrategy(
        event.target.value === "vector" ? "vector" : event.target.value === "hybrid" ? "hybrid" : "lexical")}>
        <option value="lexical">lexical</option><option value="vector">vector (simulated)</option>
        <option value="hybrid">hybrid (simulated)</option>
      </select></label>
      <button type="submit" disabled={search.isPending}>Search</button>
    </form>
    <ErrorMessage error={search.error} />
    {search.data?.map((result) => <article className="card" key={result.chunkId}>
      <h3>{result.title}</h3>
      <p>Revision {result.revisionId} · chunk {result.chunkId}</p>
      <p>Scores:{result.lexicalScore !== null && ` lexical ${show(result.lexicalScore)}`}
        {result.vectorScore !== null && ` · vector ${show(result.vectorScore)}`}
        {result.fusionScore !== null && ` · fusion ${show(result.fusionScore)}`}</p>
      {result.citation.headingPath.length > 0 && <p>Section: {result.citation.headingPath.join(" / ")}</p>}
      <pre>{result.excerpt}</pre>
      {result.citation.provenance.length > 0 && <p>Provenance: {result.citation.provenance.map((item) => `${item.type}:${item.referenceId}`).join(", ")}</p>}
    </article>)}
  </section>;
}
