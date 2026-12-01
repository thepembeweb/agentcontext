import { useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { useCommand } from "./triggers";

type Props = { client: AgentContextApiClient; ws: string; source(id: string, reportId?: string): void };
type Metadata = Awaited<ReturnType<AgentContextApiClient["inspectArtifact"]>>;
function OriginalReport({ client, ws, source, triggerId, reportId, valid }: Props & { triggerId: string; reportId: string; valid(): boolean }) {
  const live = useCurrentRead(["artifact-source-report", ws, triggerId, reportId], true, signal => client.inspectScout(ws, triggerId, signal, "current"));
  if (!live.data?.reports?.some(report => report.id === reportId)) return null;
  return <button className="quiet" onClick={() => valid() && live.isCurrent() && source(triggerId, reportId)}>Open source report</button>;
}
function Snapshot({ client, ws, source, artifact, version }: Props & { artifact: Metadata; version: number }) {
  const read = useCurrentRead(["artifact-content", ws, String(artifact.generation), artifact.id, String(version)], true,
    signal => client.readArtifactVersion(ws, artifact.id, version, signal));
  const v = read.data;
  if (!v || v.version.artifactId !== artifact.id || v.version.version !== version) return <p role="status">Snapshot unavailable.</p>;
  const p = v.provenance;
  return <article className="card" aria-label="Immutable snapshot"><h2>{artifact.title} · Version {version}</h2>
    <p>{v.version.mode === "browser-replay" ? "Browser replay" : "Simulated graph"} · {v.version.completeness} · {v.version.size} bytes</p>
    <p>Captured {v.version.createdAt} by {v.version.createdBy}</p>
    <h3>Source provenance</h3><p>{p.agentProfileVersionId} · {p.graph.id} v{p.graph.version}</p>
    {v.kind === "lambda-investigation" ? <>
      <p>Execution {v.provenance.source.executionId}</p><p>Evidence references · {v.provenance.evidence.length} · Knowledge citations · {v.provenance.citations.length}</p>
      <button className="quiet" onClick={() => read.isCurrent() && source(v.provenance.source.executionId)}>Open source execution</button>
      <h3>Investigation summary</h3><p>{v.content.question}</p><p>{v.content.summary}</p>
    </> : <>
      <p>{v.provenance.source.scoutId} v{v.provenance.source.scoutVersion} · Trigger v{v.provenance.triggerVersion}</p>
      <p>{v.content.interval.start} – {v.content.interval.end} · {v.content.target.resourceId}</p>
      <OriginalReport client={client} ws={ws} source={source} triggerId={v.provenance.source.triggerId} reportId={v.provenance.reportId} valid={read.isCurrent}/>
      <h3>Operational summary</h3><p>{v.content.metric} ({v.content.unit}) · Observations {v.content.retainedObservations} · {v.content.coveredMinutes} minutes covered</p>
    </>}
    <details><summary>Exact source references and digest</summary><code>{v.version.digest}</code><pre>{JSON.stringify(p, null, 2)}</pre></details>
    <details><summary>Structured content</summary><pre>{JSON.stringify(v.content, null, 2)}</pre></details>
  </article>;
}
function Detail({ selected, valid, ...props }: Props & { selected: Metadata; valid(): boolean }) {
  const { client, ws } = props, id = selected.id;
  const key = [ws, String(selected.generation), id];
  const detail = useCurrentRead(["artifact-detail", ...key], true, signal => client.inspectArtifact(ws,id,signal));
  const versions = useCurrentRead(["artifact-history", ...key], true, signal => client.listArtifactVersions(ws,id,signal));
  const [number, choose] = useState<number | null>(null);
  const a = detail.data;
  const command = useCommand(() => { void detail.refetch(); }, "Artifact access unavailable.");
  if (!a || a.id !== id || a.generation !== selected.generation || !versions.data) return <p role="status">Artifact access unavailable.</p>;
  const exact = number ?? a.latestVersion, exists = versions.data.some(v => v.artifactId === id && v.version === exact);
  return <section className="stack"><article className="card"><h2>Version history</h2>
    <label>Artifact version<select value={exact} onChange={e => choose(Number(e.target.value))}>
      {versions.data.map(v => <option key={v.version} value={v.version}>Version {v.version} · {v.createdAt}</option>)}</select></label>
    {a.status === "active" && <button className="quiet" disabled={command.busy} onClick={() =>
      valid() && detail.isCurrent() && versions.isCurrent() && void command.submit(signal =>
        client.archiveArtifact(ws,id,{ expectedRevision: a.revision, generation: a.generation },signal))}>Archive artifact</button>}
    {command.error && <p role="alert">{command.error}</p>}</article>
    {exists ? <Snapshot key={exact} {...props} artifact={a} version={exact}/> : <p role="status">Version access withdrawn.</p>}
  </section>;
}
export default function Artifacts(props: Props) {
  const { ws, client } = props, [id, select] = useState(""), [after, page] = useState("");
  const list = useCurrentRead(["artifacts", ws, after], true, signal => client.listArtifacts(ws, after || undefined, signal));
  const selected = list.data?.items.find(a => a.id === id);
  return <section className="stack"><h1>Artifacts</h1><article className="card"><h2>Saved artifacts</h2>
    {!list.data ? <p role="status">{list.error ? "Artifact access unavailable." : "Checking artifact access…"}</p> :
      list.data.items.length ? <ul className="clean-list">{list.data.items.map(a => <li key={a.id}>
        <button onClick={() => list.isCurrent() && select(a.id)}>{a.title} · v{a.latestVersion} · {a.status}</button>
        <small>{a.createdAt} · {a.id.slice(-8)}</small></li>)}</ul> : <p>No eligible artifacts.</p>}
    {after && <button onClick={() => { page(""); select(""); }}>First page</button>}
    {list.data?.next && <button onClick={() => { if (list.isCurrent()) { page(list.data!.next!); select(""); } }}>Next page</button>}
    </article>{selected ? <Detail key={id + "/" + selected.generation} {...props} selected={selected} valid={list.isCurrent}/> :
      id && <p role="status">Selected artifact unavailable.</p>}</section>;
}
