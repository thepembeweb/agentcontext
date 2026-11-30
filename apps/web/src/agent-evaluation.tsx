import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { RunSummary } from "@agentcontext/contracts";

import { useCurrentRead } from "./current-connector-read";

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

export function EvaluationForm({ client, ws, run, current }: { client: AgentContextApiClient; ws: string; run: RunSummary; current?:()=>boolean }) {
  const [selection, select] = useState(initial), [notice, message] = useState(""), [busy,setBusy]=useState(false);
  const action = useRef<AbortController | null>(null), mutationKey=useRef<string | null>(null);
  useLayoutEffect(()=>()=>action.current?.abort(),[]);
  function change(next:Selection) {
    action.current?.abort(); action.current=null; setBusy(false); message(""); mutationKey.current=null; select(next);
  }
  const read=useCurrentRead(["evaluation-form",ws,run.id,JSON.stringify(selection)],true,async signal=>{
    const [datasets, versions, history, result, comparison] = await Promise.all([
      client.listAgentDatasets(ws,signal), selection.dataset ? client.listAgentDatasetVersions(ws,selection.dataset,signal) : [],
      selection.dataset ? client.listAgentEvaluations(ws,signal) : [],
      selection.evaluation ? client.getAgentEvaluation(ws,selection.evaluation,signal) : null,
      selection.evaluation && selection.baseline ? client.compareAgentEvaluations(ws,selection.baseline,selection.evaluation,signal,selection.mode) : null,
      selection.caseId ? client.executionTrace(ws,run.id,undefined,signal) : null
    ]);
    if (datasets.some(d=>d.workspaceId!==ws || d.generation!==run.simulationGeneration) ||
      history.some(r=>r.window.generation!==run.simulationGeneration) || (result && result.executionId!==run.id)) throw Error("Evaluation scope changed.");
    return {datasets,versions,history,result,comparison} satisfies View;
  });
  const {refetch}=read;
  useEffect(()=>{const focus=()=>void refetch({cancelRefetch:false}); window.addEventListener("focus",focus);
    return ()=>window.removeEventListener("focus",focus);},[refetch]);
  const view=read.data;
  const cases = view?.versions.find(d=>d.version===selection.version)?.cases ?? [];
  const history = view?.history.filter(r=>r.datasetId===selection.dataset && r.caseId===selection.caseId) ?? [];
  async function submit() {
    if (action.current || !read.isCurrent() || (current && !current()) || !cases.some(c=>c.id===selection.caseId)) return;
    const request=new AbortController(); action.current=request; setBusy(true); message("");
    mutationKey.current ??= crypto.randomUUID();
    try {
      const result=await client.submitAgentEvaluation(ws,{datasetId:selection.dataset,datasetVersion:selection.version,
        caseId:selection.caseId,executionId:run.id,idempotencyKey:mutationKey.current},request.signal);
      if (!request.signal.aborted) change({...selection,evaluation:result.id,baseline:""});
    } catch {
      if (!request.signal.aborted) message("Evaluation processing did not return a completed result. Retry this submission or inspect history.");
    } finally {if(action.current===request){action.current=null;setBusy(false);}}
  }
  return <div className="stack">
    <p>Evaluate this recorded execution against an immutable case. Submission reads existing evidence and makes no provider call.</p>
    {notice && <p role="status">{notice}</p>}
    {!view && <p role="status">Evaluation access unavailable.</p>}
    {view && !view.datasets.length && <p>No eligible datasets. Create a golden dataset in Agent Evals.</p>}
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
