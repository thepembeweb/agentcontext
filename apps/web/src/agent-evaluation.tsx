import { useEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { RunSummary } from "@agentcontext/contracts";

type Dataset = Awaited<ReturnType<AgentContextApiClient["createAgentDataset"]>>;
type Evaluation = Awaited<ReturnType<AgentContextApiClient["getAgentEvaluation"]>>;
type Comparison = Awaited<ReturnType<AgentContextApiClient["compareAgentEvaluations"]>>;
interface Selection { dataset: string; version: number; caseId: string; evaluation: string; baseline: string; mode: Comparison["mode"] }
const initial: Selection = { dataset: "", version: 0, caseId: "", evaluation: "", baseline: "", mode: "repeatability" };
interface View {
  datasets: Dataset[]; versions: Dataset[]; history: Evaluation[]; result: Evaluation | null; comparison: Comparison | null;
}

export function AgentEvaluationPanel({ client, ws, run }: { client: AgentContextApiClient; ws: string; run: RunSummary }) {
  const [open, setOpen] = useState(false);
  return <details className="card" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Evaluate this execution</summary>
    {open && <EvaluationForm client={client} ws={ws} run={run} />}
  </details>;
}

function EvaluationForm({ client, ws, run }: { client: AgentContextApiClient; ws: string; run: RunSummary }) {
  const [selection, select] = useState(initial), [view, show] = useState<View | null>(null);
  const [notice, message] = useState("Checking evaluation access…"), [busy, setBusy] = useState(false);
  const epoch = useRef<AbortController | null>(null), mutationKey = useRef<string | null>(null);
  function change(next: Selection) {
    epoch.current?.abort();
    show(null);
    setBusy(false);
    message("Checking evaluation access…");
    mutationKey.current = null;
    select(next);
  }
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    epoch.current = controller;
    let reading = false, revision = 0;
    async function refresh() {
      if (reading || signal.aborted) return;
      reading = true;
      const attempt = ++revision;
      try {
        const [datasets, versions, history, result, comparison] = await Promise.all([
          client.listAgentDatasets(ws, signal),
          selection.dataset ? client.listAgentDatasetVersions(ws, selection.dataset, signal) : [],
          selection.dataset ? client.listAgentEvaluations(ws, signal) : [],
          selection.evaluation ? client.getAgentEvaluation(ws, selection.evaluation, signal) : null,
          selection.evaluation && selection.baseline ? client.compareAgentEvaluations(ws, selection.baseline, selection.evaluation, signal, selection.mode) : null
        ]);
        if (signal.aborted || attempt !== revision) return;
        if (datasets.some(d => d.generation !== run.simulationGeneration) || history.some(r => r.window.generation !== run.simulationGeneration)) throw Error();
        show({ datasets, versions, history, result, comparison });
        message(datasets.length ? "" : "No eligible datasets. Create a reviewed case through the agent evaluation API.");
      } catch {
        if (!signal.aborted && attempt === revision) {
          controller.abort();
          show(null); setBusy(false); message("Evaluation access unavailable.");
        }
      } finally { reading = false; }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    window.addEventListener("focus", refresh);
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [client, ws, run.simulationGeneration, selection]);

  const cases = view?.versions.find(d => d.version === selection.version)?.cases ?? [];
  const history = view?.history.filter(r => r.datasetId === selection.dataset && r.caseId === selection.caseId) ?? [];
  async function submit() {
    const signal = epoch.current?.signal;
    if (!signal || signal.aborted || busy) return;
    setBusy(true);
    mutationKey.current ??= crypto.randomUUID();
    try {
      const result = await client.submitAgentEvaluation(ws, { datasetId: selection.dataset, datasetVersion: selection.version,
        caseId: selection.caseId, executionId: run.id, idempotencyKey: mutationKey.current }, signal);
      if (!signal.aborted) change({ ...selection, evaluation: result.id, baseline: "" });
    } catch {
      if (!signal.aborted) {
        epoch.current?.abort(); show(null); setBusy(false); message("Evaluation submission unavailable.");
      }
    }
  }
  return <div className="stack">
    {notice && <p role="status">{notice}</p>}
    {!view && epoch.current?.signal.aborted && <button onClick={() => change({ ...selection })}>Refresh evaluation access</button>}
    {view && view.datasets.length > 0 && <>
      <label>Evaluation dataset<select value={selection.dataset} onChange={e => change({ ...initial, dataset: e.target.value })}>
        <option value="">Select a dataset</option>{view.datasets.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      </select></label>
      {selection.dataset && <label>Dataset version<select value={selection.version} onChange={e => change({ ...initial, dataset: selection.dataset, version: Number(e.target.value) })}>
        <option value={0}>Select a version</option>{view.versions.map(d => <option key={d.version} value={d.version}>{d.version}</option>)}
      </select></label>}
      {!!cases.length && <label>Evaluation case<select value={selection.caseId} onChange={e => change({ ...selection, caseId: e.target.value, evaluation: "", baseline: "" })}>
        <option value="">Select a case</option>{cases.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select></label>}
      {selection.caseId && <button disabled={busy} onClick={() => void submit()}>Evaluate recorded execution</button>}
      {!!history.length && <label>Evaluation result<select value={selection.evaluation} onChange={e => change({ ...selection, evaluation: e.target.value, baseline: "" })}>
        <option value="">Select a result</option>{history.filter(r => r.executionId === run.id && r.datasetVersion === selection.version).map(r => <option key={r.id}>{r.id}</option>)}
      </select></label>}
      {view.result && <section aria-label="Agent evaluation result">
        <p>Required assertions · {view.result.verdict} · {view.result.window.mode} · {view.result.window.completeness}</p>
        <ul>{view.result.results.map(r => <li key={r.id}>{r.id} · {r.verdict} · {r.method === "scripted-judge" ? "Simulated scripted judge" : "Deterministic"}{r.score !== null && " · " + r.score}</li>)}</ul>
        <p>Quality metrics measured · {view.result.quality.measured} / {view.result.quality.selected} · Harmonic mean {view.result.quality.harmonicMean?.toFixed(3) ?? "unavailable"}</p>
        <label>Comparison mode<select value={selection.mode} onChange={e => change({ ...selection, mode: e.target.value === "candidate" ? "candidate" : "repeatability" })}>
          <option value="repeatability">Repeatability</option><option value="candidate">Candidate configuration</option>
        </select></label>
        <label>Compare with baseline<select value={selection.baseline} onChange={e => change({ ...selection, baseline: e.target.value })}>
          <option value="">Select a baseline</option>{history.filter(r => r.id !== selection.evaluation).map(r => <option key={r.id}>{r.id}</option>)}
        </select></label>
        {view.comparison && view.comparison.configuration.baselineDigest !== view.comparison.configuration.candidateDigest &&
          <p>Profile v{view.comparison.configuration.baselineProfile.version} → v{view.comparison.configuration.candidateProfile.version}</p>}
        {view.comparison && <p>{!view.comparison.compatible ? "Incomparable · " + view.comparison.incompatibility : view.comparison.changes.map(c => c.id + " · " + c.kind).join(", ") || "No regression detected"}</p>}
      </section>}
    </>}
  </div>;
}
