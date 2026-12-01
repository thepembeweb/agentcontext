import { EvidenceChart } from "./report-view";
import { investigationChart } from "@agentcontext/contracts/report-presentation";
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
    <p>{result.input.signal} Â· {result.input.target.resourceId} Â· {result.input.target.region}</p>
    <p>{result.input.window.start} â€“ {result.input.window.end} Â· {result.input.periodSeconds}s periods</p>
    <p>Metric invocation {result.evidence.invocationId} Â· Attempt {result.evidence.attemptId}</p></article>;
  if (result.kind === "jira-task") return <article className="card run-result">
    <h3>Synthetic Jira Task created</h3><p><strong>{result.issue.issueKey}</strong> Â· {result.issue.projectKey} Â· {result.issue.issueType}</p>
    <p>{result.reconciled ? "Confirmed by reconciliation" : "Confirmed by simulated Jira"} Â· {result.issue.createdAt}</p></article>;
  return (
    <article className="card run-result">
      <h3>{result.kind === "knowledge-answer" ? "Knowledge answer" : "Investigation report"}</h3>
      <p>
        {result.status} Â· {result.mode === "browser-replay" ? "Browser replay" : "Simulated graph"}
      </p>
      {result.kind === "knowledge-answer" ? (
        <>
          {result.status === "insufficient" && <p>The available published evidence did not establish the requested facts.</p>}
          {result.clarification && <p>{result.clarification} Submit a revised question as a new execution.</p>}
          {result.facets.map((f) => (
            <section key={f.facet}>
              <h4>
                {f.facet} Â· {f.state}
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
            {result.retrieval.searches} searches Â· {result.retrieval.exactReads} exact reads Â· {result.retrieval.completion}
          </p>
        </>
      ) : (
        <>
          <p>{result.summary}</p>
          <p>Observed at {result.observedAt}</p>
          {result.resources.map((r) => (
            <p key={r.resourceId}>
              {r.name} Â· {r.region}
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
                  {String(label)} Â· {w.start} â€“ {w.end} UTC
                </p>
              )
          )}
          <Items
            title="Confirmed observations"
            items={result.observations.map((o) => o.text + " (" + o.evidence.join(", ") + ")")}
          />
          {result.comparisons.map((c, i) => (
            <p key={i}>
              {c.metric} {c.statistic} Â· Baseline {c.baseline} {c.unit} Â· Incident {c.incident} {c.unit} Â· Change {c.change}{" "}
              {c.unit} ({c.percentChange === null ? "percentage unavailable" : c.percentChange + "%"}) Â·{" "}
              {c.evidence.join(", ")}
            </p>
          ))}
          {result.charts.map((c) => (
            <EvidenceChart key={c.id} chart={investigationChart(c)} />
          ))}
          <Items title="Hypotheses" items={result.hypotheses.map((h) => h.text + " (" + h.evidence.join(", ") + ")")} />
          <Items title="Recommendations" items={result.recommendations} />
          {result.evidence.length > 0 && (
            <details>
              <summary>Investigation evidence</summary>
              <ul>
                {result.evidence.map((e) => (
                  <li key={e.id}>
                    {e.id} Â· {e.tool.id} v{e.tool.version} Â· {e.resource?.name} {e.resource?.region} {e.dataset}
                    {e.window && (
                      <>
                        {" "}
                        Â· {e.window.start} â€“ {e.window.end} UTC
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
            Revision {citation.revisionId} Â· Chunk {citation.chunkId}
          </p>
          <p>{citation.headingPath.join(" / ")}</p>
          <blockquote>{citation.excerpt}</blockquote>
          <p>{citation.provenance.map((p) => p.type + " Â· " + p.referenceId).join(", ")}</p>
        </section>
      )}
    </article>
  );
}
