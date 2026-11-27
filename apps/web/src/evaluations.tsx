import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AgentContextApiClient } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Dataset = Awaited<ReturnType<AgentContextApiClient["listEvaluationDatasets"]>>[number];
type CaseInput = Omit<Dataset["cases"][number], "id">;
type Metrics = NonNullable<Awaited<ReturnType<AgentContextApiClient["listEvaluationRuns"]>>[number]["aggregateMetrics"]>;
type MetricKey = keyof Metrics;

const metricOptions: { key: MetricKey; label: string }[] = [
  { key: "precisionAtK", label: "Precision@k" },
  { key: "recallAtK", label: "Recall@k" },
  { key: "hitRateAtK", label: "Hit Rate@k" },
  { key: "reciprocalRank", label: "MRR" },
  { key: "ndcgAtK", label: "nDCG@k" }
];

function showMetric(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function MetricsRow({ metrics }: { metrics: Metrics }) {
  return <p>Precision@k {showMetric(metrics.precisionAtK)} · Recall@k {showMetric(metrics.recallAtK)} ·
    Hit Rate@k {showMetric(metrics.hitRateAtK)} · MRR {showMetric(metrics.reciprocalRank)} ·
    nDCG@k {showMetric(metrics.ndcgAtK)}</p>;
}

function harmonicMean(metrics: Metrics, selected: readonly MetricKey[]): number | null {
  if (selected.length < 2) return null;
  const values = selected.map((key) => metrics[key]);
  if (values.some((value) => value === null)) return null;
  const numbers = values.filter((value): value is number => value !== null);
  if (numbers.some((value) => value === 0)) return 0;
  return numbers.length / numbers.reduce((sum, value) => sum + 1 / value, 0);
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
  const [availability, setAvailability] = useState<"available" | "unavailable">("available");
  const [relevantDocumentId, setRelevantDocumentId] = useState("");
  const [relevance, setRelevance] = useState(3);
  const [editingDatasetId, setEditingDatasetId] = useState("");
  const [expectedVersion, setExpectedVersion] = useState(0);
  const [datasetId, setDatasetId] = useState("");
  const [datasetVersion, setDatasetVersion] = useState(0);
  const [topK, setTopK] = useState(10);
  const [strategy, setStrategy] = useState<"lexical" | "vector" | "hybrid">("lexical");
  const [harmonicMetrics, setHarmonicMetrics] = useState<MetricKey[]>(["precisionAtK", "recallAtK"]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["evaluations", workspaceId] });
  const versions = useQuery({ queryKey: ["evaluations", workspaceId, "dataset-versions", datasetId],
    enabled: enabled && !!datasetId, queryFn: () => client.listEvaluationDatasetVersions(workspaceId, datasetId) });
  const selectedDatasetVersion = versions.data?.find((item) => item.version === datasetVersion);
  const clearEditor = () => {
    setEditingDatasetId(""); setExpectedVersion(0); setName(""); setDescription(""); setCases([]);
  };
  const saveDataset = useMutation({
    mutationFn: () => editingDatasetId
      ? client.updateEvaluationDataset(workspaceId, editingDatasetId, { name, description, cases, expectedVersion })
      : client.createEvaluationDataset(workspaceId, { name, description, cases }),
    onSuccess: async (created) => {
      setDatasetId(created.id); setDatasetVersion(created.version); clearEditor(); await refresh();
    }
  });
  const run = useMutation({
    mutationFn: () => client.runEvaluation(workspaceId, { datasetId, datasetVersion, strategy, topK }),
    onSuccess: refresh
  });
  const compare = useMutation({
    mutationFn: () => Promise.all((["lexical", "vector", "hybrid"] as const).map((comparisonStrategy) =>
      client.runEvaluation(workspaceId, {
        datasetId, datasetVersion, strategy: comparisonStrategy, topK
      }))),
    onSuccess: refresh
  });
  if (!workspace || workspace.type !== "knowledge") {
    return <section><h2>Knowledge Evaluations</h2><p>Select a knowledge workspace.</p></section>;
  }
  const addCase = () => {
    setCases((previous) => [...previous, {
      query, principalId: userId, expectedEvidenceAvailability: availability, expectedCitationRevisionIds: [],
      relevanceLabels: relevantDocumentId ? [{ documentId: relevantDocumentId, chunkId: null, relevance }] : []
    }]);
    setQuery(""); setRelevantDocumentId("");
  };
  const editDataset = (dataset: Dataset) => {
    setEditingDatasetId(dataset.id); setExpectedVersion(dataset.version);
    setName(dataset.name); setDescription(dataset.description);
    setCases(dataset.cases.map(({ id: _caseId, ...item }) => ({
      ...item, principalId: userId,
      relevanceLabels: item.relevanceLabels.map((label) => ({ ...label })),
      expectedCitationRevisionIds: [...item.expectedCitationRevisionIds]
    })));
    setDatasetId(dataset.id); setDatasetVersion(dataset.version);
  };
  const selectDataset = (id: string) => {
    setDatasetId(id);
    const latest = datasets.data?.find((item) => item.id === id);
    setDatasetVersion(latest?.version ?? 0);
  };
  const comparisonRuns = runs.data?.filter((item) => item.datasetId === datasetId &&
    item.datasetVersion === datasetVersion && item.retrievalConfiguration.topK === topK) ?? [];
  const selectedMetrics = harmonicMetrics.length > 1 ? harmonicMetrics : [];
  return <section><h2>Knowledge Evaluations</h2>
    <p>Deterministic retrieval evaluation over published documents. Dataset versions are immutable, and every run
      records the exact selected version. Precision@k and Recall@k use explicit retrieval relevance labels; they are
      not substitutes for RAGAS context_precision or context_recall. No generated answers, model judges or live RAGAS
      evaluation are used.</p>
    <ErrorMessage error={datasets.error || runs.error} />
    <div className="card stack"><h3>{editingDatasetId ? `Create new version (from v${expectedVersion})` : "Create evaluation dataset"}</h3>
      <label>Dataset name<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Description<input maxLength={1000} value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      <h4>Add or replace cases</h4>
      <label>Query<input maxLength={10000} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <p>Evaluation principal: current user</p>
      <label>Expected evidence availability<select value={availability}
        onChange={(event) => setAvailability(event.target.value === "unavailable" ? "unavailable" : "available")}>
        <option value="available">available</option><option value="unavailable">unavailable</option>
      </select></label>
      <label>Relevant document ID (optional)<input maxLength={128} value={relevantDocumentId}
        onChange={(event) => setRelevantDocumentId(event.target.value)} /></label>
      <label>Relevance (0-3)<input type="number" min={0} max={3} value={relevance}
        onChange={(event) => setRelevance(Math.min(3, Math.max(0, Number(event.target.value) || 0)))} /></label>
      <button type="button" className="secondary" disabled={!query.trim()} onClick={addCase}>Add case</button>
      <ul>{cases.map((item, index) => <li key={`${index}-${item.query}`}>
        {item.query} · {item.principalId} · {item.expectedEvidenceAvailability}
        {item.relevanceLabels.length > 0 && ` · relevant: ${item.relevanceLabels.map((label) => label.documentId).join(", ")}`}
        <button type="button" className="secondary" onClick={() =>
          setCases((previous) => previous.filter((_, caseIndex) => caseIndex !== index))}>Remove case</button>
      </li>)}</ul>
      <div>
        <button type="button" disabled={saveDataset.isPending || !name.trim() || cases.length === 0}
          onClick={() => saveDataset.mutate()}>{editingDatasetId ? "Save as new version" : "Create dataset"}</button>
        {editingDatasetId && <button type="button" className="secondary" onClick={clearEditor}>Cancel version edit</button>}
      </div>
      <ErrorMessage error={saveDataset.error} />
    </div>
    <div className="card stack"><h3>Dataset versions</h3>
      {datasets.data?.length === 0 && <p>No evaluation datasets yet.</p>}
      <ul>{datasets.data?.map((dataset) => <li key={dataset.id}>
        {dataset.name} · latest v{dataset.version}
        <button type="button" className="secondary" onClick={() => editDataset(dataset)}>Create next version</button>
      </li>)}</ul>
      <label>Dataset<select value={datasetId} onChange={(event) => selectDataset(event.target.value)}>
        <option value="">Select dataset</option>
        {datasets.data?.map((dataset) => <option key={dataset.id} value={dataset.id}>{dataset.name} (latest v{dataset.version})</option>)}
      </select></label>
      <label>Inspect/run version<select value={datasetVersion || ""} disabled={!datasetId || versions.isLoading}
        onChange={(event) => setDatasetVersion(Number(event.target.value))}>
        <option value="">Select version</option>
        {versions.data?.map((version) => <option key={version.version} value={version.version}>v{version.version}</option>)}
      </select></label>
      {selectedDatasetVersion && <div>
        <h4>{selectedDatasetVersion.name} · version {selectedDatasetVersion.version}</h4>
        <p>{selectedDatasetVersion.description || "No description"}</p>
        <ul>{selectedDatasetVersion.cases.map((item) => <li key={item.id}>
          {item.query} · {item.principalId} · {item.expectedEvidenceAvailability}
          {item.relevanceLabels.length > 0 && ` · relevant: ${item.relevanceLabels.map((label) => label.documentId).join(", ")}`}
        </li>)}</ul>
      </div>}
      <label>Top K<input type="number" min={1} max={100} value={topK}
        onChange={(event) => setTopK(Math.min(100, Math.max(1, Number(event.target.value) || 10)))} /></label>
      <label>Strategy<select value={strategy} onChange={(event) => setStrategy(
        event.target.value === "vector" ? "vector" : event.target.value === "hybrid" ? "hybrid" : "lexical")}>
        <option value="lexical">lexical</option><option value="vector">vector (simulated)</option>
        <option value="hybrid">hybrid (simulated)</option>
      </select></label>
      <button type="button" disabled={run.isPending || !datasetId || !datasetVersion || !selectedDatasetVersion}
        onClick={() => run.mutate()}>Run evaluation</button>
      <button type="button" className="secondary"
        disabled={compare.isPending || !datasetId || !datasetVersion || !selectedDatasetVersion}
        onClick={() => compare.mutate()}>Compare all strategies</button>
      <ErrorMessage error={run.error || compare.error || versions.error} />
    </div>
    <h3>Strategy comparison · selected dataset version and top K</h3>
    <fieldset><legend>Optional harmonic mean</legend>
      <p>Calculated only from the selected non-null metrics within each run.</p>
      {metricOptions.map((option) => <label key={option.key}>
        <input type="checkbox" checked={harmonicMetrics.includes(option.key)}
          onChange={(event) => setHarmonicMetrics((previous) => event.target.checked
            ? [...previous, option.key] : previous.filter((key) => key !== option.key))} />
        {option.label}
      </label>)}
    </fieldset>
    {comparisonRuns.length === 0 ? <p>No runs for this dataset version and top K.</p> : <table>
      <thead><tr><th>Strategy</th><th>Precision@k</th><th>Recall@k</th><th>Hit Rate@k</th><th>MRR</th><th>nDCG@k</th>
        <th>Selected harmonic mean</th></tr></thead>
      <tbody>{comparisonRuns.map((item) => <tr key={item.id}>
        <td>{item.retrievalConfiguration.strategy}</td>
        <td>{showMetric(item.aggregateMetrics?.precisionAtK ?? null)}</td>
        <td>{showMetric(item.aggregateMetrics?.recallAtK ?? null)}</td>
        <td>{showMetric(item.aggregateMetrics?.hitRateAtK ?? null)}</td>
        <td>{showMetric(item.aggregateMetrics?.reciprocalRank ?? null)}</td>
        <td>{showMetric(item.aggregateMetrics?.ndcgAtK ?? null)}</td>
        <td>{item.aggregateMetrics && selectedMetrics.length > 1
          ? showMetric(harmonicMean(item.aggregateMetrics, selectedMetrics)) : "n/a"}</td>
      </tr>)}</tbody>
    </table>}
    <h3>Run history</h3>
    {runs.data?.length === 0 && <p>No evaluation runs yet.</p>}
    {runs.data?.map((item) => <article className="card" key={item.id}>
      <h4>{item.datasetId} · v{item.datasetVersion} · {item.status} · top {item.retrievalConfiguration.topK}
        ({item.retrievalConfiguration.strategy})</h4>
      {item.aggregateMetrics && <MetricsRow metrics={item.aggregateMetrics} />}
      <ul>{item.results.map((result) => <li key={result.caseId}>
        Case {result.caseId}{result.failureCategory && <strong> · {result.failureCategory}</strong>}
        <MetricsRow metrics={result.metrics} />
      </li>)}</ul>
    </article>)}
  </section>;
}
