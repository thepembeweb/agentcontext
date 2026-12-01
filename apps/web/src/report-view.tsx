import { useMemo } from "react";
import type { ArtifactExact } from "@agentcontext/contracts";
import { chartTable, projectReport, type ReportChart, type ReportTable } from "@agentcontext/contracts/report-presentation";

function Dataset({ table, missing = "Unavailable" }: { table: ReportTable; missing?: string }) {
  return <div className="report-table"><table aria-label={table.title}>
    <thead><tr>{table.columns.map(c => <th scope="col" key={c}>{c}</th>)}</tr></thead>
    <tbody>{table.rows.map((row, i) => <tr key={i}>{row.map((v, j) => <td key={j}>{v ?? missing}</td>)}</tr>)}</tbody>
  </table></div>;
}
export function EvidenceChart({ chart }: { chart: ReportChart | null }) {
  if (!chart) return <p role="status">Chart data unavailable.</p>;
  const c = chart, values = c.points.flatMap(p => p.value === null ? [] : [p.value]);
  const max = Math.max(1, ...values);
  const x = (i: number) => c.points.length === 1 ? 335 : 65 + 540 * i / (c.points.length - 1);
  const y = (v: number) => 120 - (v / max) * 96;
  return <figure className="run-chart">
    <figcaption><strong>{c.title}</strong> · {c.vertical} ({c.unit})</figcaption>
    <p>{c.description}</p>
    {values.length ? <svg role="img" aria-label={c.title + " in " + c.unit + " by " + c.horizontal} viewBox="0 0 670 160">
      <desc>{c.coverage}. Exact values follow in the data table.</desc>
      <text x="4" y="25">{max}</text><text x="4" y="121">0</text>
      <line x1="42" x2="633" y1="120" y2="120" stroke="currentColor"/>
      {c.points.map((p, i) => {
        const prev = c.points[i - 1];
        if (p.value === null) return null;
        const title = p.label + " · " + p.value + " " + c.unit;
        return <g key={p.label}>{c.kind === "bar" ? <>
          <rect x={x(i) - 18} y={y(p.value)} width="36" height={120 - y(p.value)} fill="#1d65a8"><title>{title}</title></rect>
          <text textAnchor="middle" x={x(i)} y="137">{p.label}</text>
        </> : <>
          {prev && prev.value !== null && <line x1={x(i-1)} y1={y(prev.value)} x2={x(i)} y2={y(p.value)} stroke="#1d65a8" strokeWidth="2"/>}
          <circle cx={x(i)} cy={y(p.value)} r="3" fill="#1d65a8"><title>{title}</title></circle>
        </>}</g>;
      })}
      <text x="335" y="153" textAnchor="middle">{c.horizontal}</text>
    </svg> : <p>No measured values in this window.</p>}
    <p>{c.coverage}</p><details><summary>Chart data and evidence</summary>
      {c.evidence.length > 0 && <p>{c.evidence.join(", ")}</p>}<Dataset table={chartTable(c)} missing="Missing"/>
    </details>
  </figure>;
}
export function StructuredReport({ exact }: { exact: ArtifactExact }) {
  const view = useMemo(() => projectReport(exact), [exact]);
  const sections = view.sections.filter(s => s.items.length);
  return <div className="report-body">
    {sections.slice(0, 2).map(s => <section key={s.heading}><h3>{s.heading}</h3>{s.items.map((item, i) => <p key={i}>{item}</p>)}</section>)}
    {view.tables.map(t => <section key={t.title}><h3>{t.title}</h3><Dataset table={t}/></section>)}
    {view.charts.map((c, i) => <EvidenceChart key={i} chart={c}/>)}
    {sections.slice(2).map(s => <details key={s.heading}><summary>{s.heading} ({s.items.length})</summary>
      <ul>{s.items.map((item, i) => <li key={i}>{item}</li>)}</ul></details>)}
  </div>;
}
