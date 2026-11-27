import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Collection = Awaited<ReturnType<AgentContextApiClient["listCollections"]>>[number];
type Document = Awaited<ReturnType<AgentContextApiClient["listDocuments"]>>[number];
type Source = Awaited<ReturnType<AgentContextApiClient["listSources"]>>[number];
type Freshness = Awaited<ReturnType<AgentContextApiClient["getKnowledgeFreshness"]>>[number];
type NodeKind = "collection" | "document" | "topic" | "source";

interface GraphNode {
  id: string;
  label: string;
  kind: NodeKind;
  revisionId: string | null;
}

interface GraphEdge {
  id: string;
  from: string;
  to: string;
  relationship: string;
  documentId: string;
  revisionId: string | null;
}

function isAccessLoss(error: unknown): boolean {
  return error instanceof AgentContextApiError &&
    (error.details.code === "FORBIDDEN" || error.details.code === "NOT_FOUND");
}

function documentFreshness(entry: Freshness): string {
  if (entry.status === "archived") return "Archived";
  if (entry.publishedRevisionId === null) return "Not published";
  if (entry.searchableRevisionId === entry.publishedRevisionId) {
    return entry.hasUnpublishedDraft
      ? "Latest publication searchable; newer draft is not published"
      : "Latest publication searchable";
  }
  if (entry.searchableRevisionId !== null) {
    return "Previous publication remains searchable; latest publication is not indexed";
  }
  return entry.indexingStatus === "failed" ? "Publication indexing failed" : "Published revision is not indexed yet";
}

function sourceFreshness(source: Source): string {
  if (source.lastSuccessfulSyncAt === null) {
    return source.syncStatus === "failed" ? "No successful sync; latest attempt failed" : "Not synchronized yet";
  }
  if (source.syncStatus === "failed") {
    return `Latest attempt failed; last successful sync ${source.lastSuccessfulSyncAt}`;
  }
  return `Last successful sync ${source.lastSuccessfulSyncAt}`;
}

function createGraph(collections: readonly Collection[], documents: readonly Document[]): {
  nodes: GraphNode[];
  edges: GraphEdge[];
} {
  const collectionIds = new Set(collections.map((collection) => collection.id));
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  for (const collection of collections) {
    nodes.set(`collection:${collection.id}`, {
      id: `collection:${collection.id}`, label: collection.name, kind: "collection", revisionId: null
    });
  }
  for (const document of documents) {
    if (!collectionIds.has(document.collectionId)) continue;
    const revisionId = document.searchableRevisionId ?? document.publishedRevisionId ?? document.currentDraftRevisionId;
    const documentNodeId = `document:${document.id}`;
    nodes.set(documentNodeId, { id: documentNodeId, label: document.title, kind: "document", revisionId });
    const addEdge = (from: string, to: string, relationship: string) => {
      const id = `${from}\u0000${to}\u0000${relationship}\u0000${document.id}`;
      edges.set(id, { id, from, to, relationship, documentId: document.id, revisionId });
    };
    addEdge(`collection:${document.collectionId}`, documentNodeId, "contains");
    for (const tag of document.tags) {
      const topicId = `topic:${tag.toLowerCase()}`;
      if (!nodes.has(topicId)) nodes.set(topicId, { id: topicId, label: tag, kind: "topic", revisionId: null });
      addEdge(documentNodeId, topicId, "tagged with");
    }
    if (document.sourceNote) {
      const noteId = `source:note:${document.sourceNote.id}`;
      nodes.set(noteId, { id: noteId, label: `Quick note v${document.sourceNote.version}`, kind: "source", revisionId: null });
      addEdge(noteId, documentNodeId, "promoted to");
    }
    if (document.refinerySource) {
      const sourceId = `source:refinery:${document.refinerySource.sourceId}`;
      nodes.set(sourceId, { id: sourceId, label: "Refinery source", kind: "source", revisionId: null });
      addEdge(sourceId, documentNodeId, "refined to");
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

export function KnowledgeOverviewPanel({ client, workspace, navigate }: {
  client: AgentContextApiClient;
  workspace: Workspace | undefined;
  navigate: (panel: string) => void;
}) {
  const queryClient = useQueryClient();
  const id = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources;
  const overview = useQuery({
    queryKey: ["knowledge", id, "freshness-overview"],
    enabled,
    refetchInterval: 1000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: "always",
    queryFn: async () => {
      const [collections, documents, sources, freshness] = await Promise.all([
        client.listCollections(id), client.listDocuments(id), client.listSources(id), client.getKnowledgeFreshness(id)
      ]);
      return { collections, documents, sources, freshness };
    }
  });
  const accessLost = isAccessLoss(overview.error);
  useEffect(() => {
    if (!accessLost) return;
    void queryClient.cancelQueries({ queryKey: ["knowledge", id] });
    queryClient.removeQueries({ queryKey: ["knowledge", id] });
  }, [accessLost, id, queryClient]);
  if (!workspace || workspace.type !== "knowledge") {
    return <section><h2>Knowledge Workspace</h2><p>Select a knowledge workspace.</p></section>;
  }
  if (!workspace.access.canAccessResources) {
    return <section><h2>Knowledge Workspace</h2><p>Administrative access does not grant knowledge resource access.</p></section>;
  }
  if (accessLost) {
    return <section><h2>Knowledge Workspace</h2><p role="alert">Knowledge access changed. Protected content has been cleared.</p></section>;
  }
  return <section><h2>Knowledge Workspace</h2>
    <p>Freshness is based on the latest successful local synchronization and the active searchable publication.
      Source-aware entries compare the latest locally synchronised snapshot with the snapshots the published
      revision was refined from; source changes, unpublished edits and indexing failures are reported separately.
      Synthetic sources are not polled live.</p>
    <ErrorMessage error={overview.error} />
    {overview.isLoading && <p>Loading knowledge freshness...</p>}
    {overview.data && <>
      <div className="metric-grid">
        <article className="metric"><span>Collections</span><strong>{overview.data.collections.length}</strong></article>
        <article className="metric"><span>Documents</span><strong>{overview.data.documents.length}</strong></article>
        <article className="metric"><span>Sources</span><strong>{overview.data.sources.length}</strong></article>
      </div>
      <div className="panel-grid">
        <div className="card"><h3>Source freshness</h3>
          {overview.data.sources.length === 0 && <p>No sources configured.</p>}
          <ul className="clean-list">{overview.data.sources.map((source) => <li key={source.id}>
            <strong>{source.name} · {source.syncStatus}</strong>
            <span>{sourceFreshness(source)}</span>
          </li>)}</ul>
        </div>
        <div className="card"><h3>Publication freshness</h3>
          {overview.data.freshness.length === 0 && <p>No accessible documents.</p>}
          <ul className="clean-list">{overview.data.freshness.map((entry) => <li key={entry.documentId}>
            <strong>{entry.title}</strong>
            <span>{documentFreshness(entry)}</span>
            <span>Searchable revision: {entry.searchableRevisionId ?? "none"}</span>
            <span>Published {entry.publishedAt ?? "never"} · indexing {entry.indexingStatus ?? "not applicable"}</span>
            {entry.hasUnpublishedDraft && <span>Unpublished draft edits exist</span>}
            {entry.reviewDueAt !== null && <span>Review due {entry.reviewDueAt}{entry.reviewOverdue ? " — overdue" : ""}
              {entry.reviewIntervalDays !== null ? ` (every ${entry.reviewIntervalDays} days)` : ""}</span>}
            {entry.source && <span>Source {entry.source.sourceId} · last successful sync{" "}
              {entry.source.lastSuccessfulSyncAt ?? "never"} · latest snapshot{" "}
              {entry.source.latestSnapshotId ?? "none"}
              {entry.source.hasNewerSourceMaterial
                ? " · newer source material than the published revision"
                : " · published revision matches the latest known snapshots"}</span>}
            {entry.source?.hasNewerSourceMaterial && <span>
              {entry.source.changedResourceIds.length > 0 && `Changed resources: ${entry.source.changedResourceIds.join(", ")}. `}
              {entry.source.addedResourceIds.length > 0 && `Added resources: ${entry.source.addedResourceIds.join(", ")}. `}
              {entry.source.removedResourceIds.length > 0 && `Removed resources: ${entry.source.removedResourceIds.join(", ")}.`}</span>}
            {entry.source?.hasNewerSourceMaterial && <button type="button" className="quiet"
              onClick={() => navigate("Knowledge Refinery")}>Start a refinement session from the newer source</button>}
          </li>)}</ul>
        </div>
      </div>
    </>}
    <div className="card"><h3>M2 demonstration journeys</h3>
      <p>All connectors and data are synthetic. Use the existing workspace screens to run each journey end to end.</p>
      <ul className="demo-journeys">
        <li><strong>Managed enterprise:</strong> share an organisation-owned Confluence page with Engineering Knowledge,
          sync and refine it, have an independent reviewer publish, then search and cite it.
          <button type="button" className="quiet" onClick={() => navigate("Knowledge Sources")}>Open sources</button></li>
        <li><strong>Independent developer:</strong> use Checkout Knowledge to select a workspace-owned connector,
          sync a source and turn reviewed findings into searchable knowledge.
          <button type="button" className="quiet" onClick={() => navigate("Knowledge Sources")}>Open sources</button></li>
        <li><strong>Organisation publication restriction:</strong> an organisation owner requires independent review;
          a self-approval is blocked until another eligible reviewer approves.
          <button type="button" className="quiet" onClick={() => navigate("Organisation")}>Open organisation policy</button></li>
        <li><strong>Connector revocation:</strong> revoke the explicit share and confirm derived sources, documents,
          citations, retrieval and evaluation references are no longer available; manual knowledge remains available.
          <button type="button" className="quiet" onClick={() => navigate("Organisation")}>Open connector shares</button></li>
        <li><strong>Indexing failure and retry:</strong> load the deterministic failure scenario, publish a replacement,
          verify the prior revision remains searchable, then retry indexing.
          <button type="button" className="quiet" onClick={() => navigate("Demo environment")}>Open demo environment</button></li>
      </ul>
    </div>
    <div className="actions">
      <button type="button" className="secondary" onClick={() => navigate("Collections")}>Open collections</button>
      <button type="button" className="secondary" onClick={() => navigate("Graph Explorer")}>Open graph explorer</button>
      <button type="button" className="secondary" onClick={() => navigate("Search")}>Open search</button>
    </div>
  </section>;
}

export function KnowledgeGraphPanel({ client, workspace }: {
  client: AgentContextApiClient;
  workspace: Workspace | undefined;
}) {
  const queryClient = useQueryClient();
  const id = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources;
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const collections = useQuery({
    queryKey: ["knowledge-graph", id, "collections"],
    enabled,
    refetchInterval: 1000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: "always",
    queryFn: () => client.listCollections(id)
  });
  const documents = useQuery({
    queryKey: ["knowledge-graph", id, "documents"],
    enabled,
    refetchInterval: 1000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: "always",
    queryFn: () => client.listDocuments(id)
  });
  const error = collections.error || documents.error;
  const accessLost = isAccessLoss(collections.error) || isAccessLoss(documents.error);
  useEffect(() => {
    if (!accessLost) return;
    void queryClient.cancelQueries({ queryKey: ["knowledge-graph", id] });
    queryClient.removeQueries({ queryKey: ["knowledge-graph", id] });
  }, [accessLost, id, queryClient]);
  const graph = useMemo(() => createGraph(collections.data ?? [], documents.data ?? []),
    [collections.data, documents.data]);
  const visibleNodeIds = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return new Set(graph.nodes.map((node) => node.id));
    const ids = new Set(graph.nodes.filter((node) => node.label.toLowerCase().includes(needle))
      .map((node) => node.id));
    for (const edge of graph.edges) {
      if (ids.has(edge.from)) ids.add(edge.to);
      if (ids.has(edge.to)) ids.add(edge.from);
    }
    return ids;
  }, [filter, graph.edges, graph.nodes]);
  const nodes = graph.nodes.filter((node) => visibleNodeIds.has(node.id));
  const edges = graph.edges.filter((edge) => visibleNodeIds.has(edge.from) && visibleNodeIds.has(edge.to));
  const selectedNode = nodes.find((node) => node.id === selectedId) ?? nodes[0];
  useEffect(() => {
    if (selectedNode && selectedId !== selectedNode.id) setSelectedId(selectedNode.id);
    if (!selectedNode && selectedId) setSelectedId("");
  }, [selectedId, selectedNode]);
  const positions = new Map(nodes.map((node, index) => {
    const angle = nodes.length > 1 ? (Math.PI * 2 * index) / nodes.length : 0;
    return [node.id, { x: 360 + (nodes.length > 1 ? 230 * Math.cos(angle) : 0),
      y: 240 + (nodes.length > 1 ? 165 * Math.sin(angle) : 0) }];
  }));
  if (!workspace || workspace.type !== "knowledge") {
    return <section><h2>Knowledge Graph Explorer</h2><p>Select a knowledge workspace.</p></section>;
  }
  if (!workspace.access.canAccessResources) {
    return <section><h2>Knowledge Graph Explorer</h2><p>Administrative access does not grant knowledge resource access.</p></section>;
  }
  if (accessLost) {
    return <section><h2>Knowledge Graph Explorer</h2><p role="alert">Knowledge access changed. Protected graph data has been cleared.</p></section>;
  }
  return <section><h2>Knowledge Graph Explorer</h2>
    <p>Graph entries are built only from collections and documents returned by current workspace authorization.
      Relationships show collection membership, document tags and recorded source provenance; this is a seeded
      exploration view, not GraphRAG or an inferred knowledge graph.</p>
    <ErrorMessage error={error} />
    {(collections.isLoading || documents.isLoading) && <p>Loading authorized graph...</p>}
    {!error && <div className="card stack">
      <label>Filter graph<input value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
      {nodes.length === 0 ? <p>No accessible graph nodes match this filter.</p> : <>
        <p>{nodes.length} visible nodes · {edges.length} relationships</p>
        <svg className="knowledge-graph" viewBox="0 0 720 480" role="img"
          aria-label={`Authorized knowledge graph with ${nodes.length} nodes and ${edges.length} relationships`}>
          {edges.map((edge) => {
            const from = positions.get(edge.from);
            const to = positions.get(edge.to);
            if (!from || !to) return null;
            return <g key={edge.id}>
              <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} />
              <text x={(from.x + to.x) / 2} y={(from.y + to.y) / 2}>{edge.relationship}</text>
            </g>;
          })}
          {nodes.map((node) => {
            const point = positions.get(node.id);
            if (!point) return null;
            return <g key={node.id} className={`graph-node graph-node-${node.kind}`}>
              <title>{node.kind}: {node.label}</title><circle cx={point.x} cy={point.y} r="8" />
              <text x={point.x} y={point.y + 23}>{node.label.slice(0, 24)}</text>
            </g>;
          })}
        </svg>
        <label>Inspect node<select value={selectedNode?.id ?? ""} onChange={(event) => setSelectedId(event.target.value)}>
          {nodes.map((node) => <option value={node.id} key={node.id}>{node.kind}: {node.label}</option>)}
        </select></label>
        {selectedNode && <div><h3>{selectedNode.label}</h3>
          <p>Type: {selectedNode.kind}{selectedNode.revisionId ? ` · revision ${selectedNode.revisionId}` : ""}</p>
          <h4>Authorized relationships</h4>
          {edges.filter((edge) => edge.from === selectedNode.id || edge.to === selectedNode.id).length === 0
            ? <p>No relationships for this node.</p>
            : <ul>{edges.filter((edge) => edge.from === selectedNode.id || edge.to === selectedNode.id).map((edge) =>
              <li key={edge.id}>{edge.relationship} · {edge.from === selectedNode.id
                ? nodes.find((node) => node.id === edge.to)?.label
                : nodes.find((node) => node.id === edge.from)?.label}
                · provenance document {edge.documentId}{edge.revisionId ? `, revision ${edge.revisionId}` : ""}</li>)}</ul>}
        </div>}
      </>}
    </div>}
  </section>;
}
