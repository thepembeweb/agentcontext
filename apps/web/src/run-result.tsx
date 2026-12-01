import type { InvestigationReport } from "@agentcontext/contracts/investigation";
import type { KnowledgeAnswer } from "@agentcontext/contracts/knowledge-assistant";
type Result = import("@agentcontext/contracts/lambda-scout").LambdaMonitoringResult | InvestigationReport | KnowledgeAnswer | import("@agentcontext/contracts/jira-write").JiraTaskResult;
type Citation = KnowledgeAnswer["evidence"][number]["citation"];
export function citations(result: Result) {
  if (result.kind === "jira-task" || result.kind === "lambda-monitoring") return [];
  return result.kind === "knowledge-answer"
    ? result.evidence.map((e) => ({ id: e.id, citation: e.citation }))
    : result.citations.map((e) => ({ id: e.evidence, citation: e.citation }));
}
export function citationKey(entry: ReturnType<typeof citations>[number]) {
  const {workspaceId,collectionId,documentId,revisionId,chunkId} = entry.citation;
  return JSON.stringify([entry.id, workspaceId, collectionId, documentId, revisionId, chunkId]);
}
function Items({ title, items }: { title: string; items: readonly string[] }) {
  return (
    items.length > 0 && (
      <section>
        <h4>{title}</h4>
        <ul>
          {items.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ul>
      </section>
    )
  );
}
function MetricChart({ chart }: { chart: InvestigationReport["charts"][number] }) {
  const values = chart.points.flatMap((p) => (p.value === null ? [] : [p.value]));
  const min = Math.min(0, ...values),
    max = Math.max(1, ...values);
  const x = (i: number) => 35 + (590 * i) / Math.max(1, chart.points.length - 1);
  const y = (v: number) => 125 - (110 * (v - min)) / (max - min);
  return (
    <figure className="run-chart">
      <figcaption>
        <strong>{chart.title}</strong> · {chart.statistic} · {chart.unit}
      </figcaption>
      <p>
        {chart.resource.name} · {chart.resource.region} · {chart.metric} · {chart.periodSeconds}s buckets
      </p>
      <svg role="img" aria-label={chart.title + " in " + chart.unit} viewBox="0 0 650 145">
        <text x="0" y="18">
          {max}
        </text>
        <text x="0" y="126">
          {min}
        </text>
        <line x1="35" x2="625" y1="125" y2="125" stroke="currentColor" />
        {chart.points.map((p, i) => {
          const prev = chart.points[i - 1];
          return p.value === null ? null : (
            <g key={p.start}>
              {prev && prev.value !== null && (
                <line x1={x(i - 1)} y1={y(prev.value)} x2={x(i)} y2={y(p.value)} stroke="#1d65a8" strokeWidth="2" />
              )}
              <circle cx={x(i)} cy={y(p.value)} r="3" fill="#1d65a8">
                <title>
                  {p.start} · {p.value} {chart.unit}
                </title>
              </circle>
            </g>
          );
        })}
      </svg>
      <p>
        {chart.window.start} – {chart.window.end} UTC · {chart.coverage.complete ? "Complete" : "Partial"} coverage (
        {chart.coverage.observedMinutes}/{chart.coverage.expectedMinutes} minutes)
      </p>
      <details>
        <summary>Chart data and evidence</summary>
        <p>{chart.evidence.join(", ")}</p>
        <table>
          <thead>
            <tr>
              <th scope="col">UTC bucket</th>
              <th scope="col">
                {chart.statistic} ({chart.unit})
              </th>
              <th scope="col">Observed minutes</th>
            </tr>
          </thead>
          <tbody>
            {chart.points.map((p) => (
              <tr key={p.start}>
                <td>{p.start}</td>
                <td>{p.value ?? "Missing"}</td>
                <td>{p.observedMinutes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
export function RunResult({
  result,
  inspect,
  citation
}: {
  result: Result;
  inspect: (id: string) => void;
  citation: Citation | null;
}) {
  if (result.kind === "lambda-monitoring") return <article className="card run-result"><h3>Lambda measurement evidence</h3>
    <p>{result.input.signal} · {result.input.target.resourceId} · {result.input.target.region}</p>
    <p>{result.input.window.start} – {result.input.window.end} · {result.input.periodSeconds}s periods</p>
    <p>Metric invocation {result.evidence.invocationId} · Attempt {result.evidence.attemptId}</p></article>;
  if (result.kind === "jira-task") return <article className="card run-result">
    <h3>Synthetic Jira Task created</h3><p><strong>{result.issue.issueKey}</strong> · {result.issue.projectKey} · {result.issue.issueType}</p>
    <p>{result.reconciled ? "Confirmed by reconciliation" : "Confirmed by simulated Jira"} · {result.issue.createdAt}</p></article>;
  return (
    <article className="card run-result">
      <h3>{result.kind === "knowledge-answer" ? "Knowledge answer" : "Investigation report"}</h3>
      <p>
        {result.status} · {result.mode === "browser-replay" ? "Browser replay" : "Simulated graph"}
      </p>
      {result.kind === "knowledge-answer" ? (
        <>
          {result.status === "insufficient" && <p>The available published evidence did not establish the requested facts.</p>}
          {result.clarification && <p>{result.clarification} Submit a revised question as a new execution.</p>}
          {result.facets.map((f) => (
            <section key={f.facet}>
              <h4>
                {f.facet} · {f.state}
              </h4>
              {result.claims
                .filter((c) => c.facet === f.facet)
                .map((c, i) => (
                  <div key={i}>
                    <p>{c.text}</p>
                    <span>{c.attribution} </span>
                    <button className="quiet" onClick={() => { const entry = result.evidence.find(e=>e.id===c.evidence); if(entry) inspect(citationKey(entry)); }}>
                      Inspect citation
                    </button>
                  </div>
                ))}
            </section>
          ))}
          <p>
            {result.retrieval.searches} searches · {result.retrieval.exactReads} exact reads · {result.retrieval.completion}
          </p>
        </>
      ) : (
        <>
          <p>{result.summary}</p>
          <p>Observed at {result.observedAt}</p>
          {result.resources.map((r) => (
            <p key={r.resourceId}>
              {r.name} · {r.region}
            </p>
          ))}
          {[
            ["Incident", result.incident],
            ["Baseline", result.baseline]
          ].map(
            ([label, w]) =>
              typeof w === "object" &&
              w && (
                <p key={String(label)}>
                  {String(label)} · {w.start} – {w.end} UTC
                </p>
              )
          )}
          <Items
            title="Confirmed observations"
            items={result.observations.map((o) => o.text + " (" + o.evidence.join(", ") + ")")}
          />
          {result.comparisons.map((c, i) => (
            <p key={i}>
              {c.metric} {c.statistic} · Baseline {c.baseline} {c.unit} · Incident {c.incident} {c.unit} · Change {c.change}{" "}
              {c.unit} ({c.percentChange === null ? "percentage unavailable" : c.percentChange + "%"}) ·{" "}
              {c.evidence.join(", ")}
            </p>
          ))}
          {result.charts.map((c) => (
            <MetricChart key={c.id} chart={c} />
          ))}
          <Items title="Hypotheses" items={result.hypotheses.map((h) => h.text + " (" + h.evidence.join(", ") + ")")} />
          <Items title="Recommendations" items={result.recommendations} />
          {result.evidence.length > 0 && (
            <details>
              <summary>Investigation evidence</summary>
              <ul>
                {result.evidence.map((e) => (
                  <li key={e.id}>
                    {e.id} · {e.tool.id} v{e.tool.version} · {e.resource?.name} {e.resource?.region} {e.dataset}
                    {e.window && (
                      <>
                        {" "}
                        · {e.window.start} – {e.window.end} UTC
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {result.citations.map((c) => (
            <button key={citationKey({id:c.evidence,citation:c.citation})} onClick={() => inspect(citationKey({id:c.evidence,citation:c.citation}))}>
              Inspect cited guidance
            </button>
          ))}
        </>
      )}
      <Items title="Evidence gaps" items={result.evidenceGaps} />
      {citation && (
        <section aria-label="Exact citation">
          <h4>Exact citation</h4>
          <p>
            {citation.workspaceId} / {citation.collectionId} / {citation.documentId}
          </p>
          <p>
            Revision {citation.revisionId} · Chunk {citation.chunkId}
          </p>
          <p>{citation.headingPath.join(" / ")}</p>
          <blockquote>{citation.excerpt}</blockquote>
          <p>{citation.provenance.map((p) => p.type + " · " + p.referenceId).join(", ")}</p>
        </section>
      )}
    </article>
  );
}
