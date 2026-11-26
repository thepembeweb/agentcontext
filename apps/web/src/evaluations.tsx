import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Dataset = Awaited<ReturnType<AgentContextApiClient["listEvaluationDatasets"]>>[number];
type CaseInput = Dataset["cases"][number] extends infer C ? Omit<C, "id"> : never;
type Metrics = NonNullable<Awaited<ReturnType<AgentContextApiClient["listEvaluationRuns"]>>[number]["aggregateMetrics"]>;

function MetricsRow({ metrics }: { metrics: Metrics }) {
  const show = (value: number | null) => value === null ? "n/a" : value.toFixed(2);
  return <p>Precision {show(metrics.precisionAtK)} · Recall {show(metrics.recallAtK)} · Hit rate {show(metrics.hitRateAtK)} ·
    MRR {show(metrics.reciprocalRank)} · nDCG {show(metrics.ndcgAtK)}</p>;
}

export function EvaluationsPanel({ client, workspace, userId }: {
  client: AgentContextApiClient; workspace: Workspace | undefined; userId: string;
}) {
  const queryClient = useQueryClient();
  const workspaceId = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge";
  const datasets = useQuery({ queryKey: ["evaluations", workspaceId, "datasets"], enabled,
    queryFn: () => client.listEvaluationDatasets(workspaceId) });
  const runs = useQuery({ queryKey: ["evaluations", workspaceId, "runs"], enabled,
    queryFn: () => client.listEvaluationRuns(workspaceId) });
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [cases, setCases] = useState<CaseInput[]>([]);
  const [query, setQuery] = useState("");
  const [principalId, setPrincipalId] = useState(userId);
  const [availability, setAvailability] = useState<"sufficient" | "insufficient">("sufficient");
  const [relevantDocumentId, setRelevantDocumentId] = useState("");
  const [relevance, setRelevance] = useState(3);
  const [datasetId, setDatasetId] = useState("");
  const [topK, setTopK] = useState(10);
  const [strategy, setStrategy] = useState<"lexical" | "vector" | "hybrid">("lexical");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["evaluations", workspaceId] });
  const create = useMutation({
    mutationFn: () => client.createEvaluationDataset(workspaceId, { name, description, cases }),
    onSuccess: async (created) => {
      setName(""); setDescription(""); setCases([]); setDatasetId(created.id); await refresh();
    }
  });
  const run = useMutation({
    mutationFn: () => client.runEvaluation(workspaceId, { datasetId, strategy, topK }),
    onSuccess: refresh
  });
  if (!workspace || workspace.type !== "knowledge") {
    return <section><h2>Knowledge Evaluations</h2><p>Select a knowledge workspace.</p></section>;
  }
  const addCase = () => {
    setCases((previous) => [...previous, {
      query, principalId, expectedEvidenceAvailability: availability, expectedCitationRevisionIds: [],
      relevanceLabels: relevantDocumentId ? [{ documentId: relevantDocumentId, chunkId: null, relevance }] : []
    }]);
    setQuery(""); setRelevantDocumentId("");
  };
  return <section><h2>Knowledge Evaluations</h2>
    <p>Deterministic retrieval evaluation over published documents; vector and hybrid strategies use a simulated
      embedding. Requires permission management access; cases run as their principal and report metrics only.</p>
    <ErrorMessage error={datasets.error || runs.error} />
    <div className="card stack"><h3>Create evaluation dataset</h3>
      <label>Dataset name<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Description<input maxLength={1000} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      <h4>Add case</h4>
      <label>Query<input maxLength={10000} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>Principal user ID<input maxLength={128} value={principalId} onChange={(event) => setPrincipalId(event.target.value)} /></label>
      <label>Expected evidence<select value={availability}
        onChange={(event) => setAvailability(event.target.value === "insufficient" ? "insufficient" : "sufficient")}>
        <option value="sufficient">sufficient</option><option value="insufficient">insufficient</option>
      </select></label>
      <label>Relevant document ID (optional)<input maxLength={128} value={relevantDocumentId}
        onChange={(event) => setRelevantDocumentId(event.target.value)} /></label>
      <label>Relevance (0-3)<input type="number" min={0} max={3} value={relevance}
        onChange={(event) => setRelevance(Math.min(3, Math.max(0, Number(event.target.value) || 0)))} /></label>
      <button type="button" className="secondary" disabled={!query.trim() || !principalId} onClick={addCase}>Add case</button>
      <ul>{cases.map((item, index) => <li key={index}>{item.query} · {item.principalId} · {item.expectedEvidenceAvailability}
        {item.relevanceLabels.length > 0 && ` · relevant: ${item.relevanceLabels[0]?.documentId}`}</li>)}</ul>
      <button type="button" disabled={create.isPending || !name.trim() || cases.length === 0}
        onClick={() => create.mutate()}>Create dataset</button>
      <ErrorMessage error={create.error} />
    </div>
    <div className="card stack"><h3>Run evaluation</h3>
      <label>Dataset<select value={datasetId} onChange={(event) => setDatasetId(event.target.value)}>
        <option value="">Select dataset</option>
        {datasets.data?.map((dataset) => <option key={dataset.id} value={dataset.id}>{dataset.name} (v{dataset.version})</option>)}
      </select></label>
      <label>Top K<input type="number" min={1} max={100} value={topK}
        onChange={(event) => setTopK(Math.min(100, Math.max(1, Number(event.target.value) || 10)))} /></label>
      <label>Strategy<select value={strategy} onChange={(event) => setStrategy(
        event.target.value === "vector" ? "vector" : event.target.value === "hybrid" ? "hybrid" : "lexical")}>
        <option value="lexical">lexical</option><option value="vector">vector (simulated)</option>
        <option value="hybrid">hybrid (simulated)</option>
      </select></label>
      <button type="button" disabled={run.isPending || !datasetId} onClick={() => run.mutate()}>Run evaluation</button>
      <ErrorMessage error={run.error} />
    </div>
    <h3>Runs</h3>
    {runs.data?.length === 0 && <p>No evaluation runs yet.</p>}
    {runs.data?.map((item) => {
      const dataset = datasets.data?.find((entry) => entry.id === item.datasetId);
      return <article className="card" key={item.id}>
        <h4>{dataset?.name ?? item.datasetId} · {item.status} · top {item.retrievalConfiguration.topK} ({item.retrievalConfiguration.strategy})</h4>
        {item.aggregateMetrics && <MetricsRow metrics={item.aggregateMetrics} />}
        <ul>{item.results.map((result) => {
          const testCase = dataset?.cases.find((entry) => entry.id === result.caseId);
          return <li key={result.caseId}>
            <p>{testCase?.query ?? result.caseId} ({testCase?.principalId ?? "unknown principal"})
              {result.failureCategory && <strong> · {result.failureCategory}</strong>}</p>
            <MetricsRow metrics={result.metrics} />
          </li>;
        })}</ul>
      </article>;
    })}
  </section>;
}
