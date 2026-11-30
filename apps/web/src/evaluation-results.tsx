import { useLayoutEffect, useState } from "react";
import { useCurrentRead } from "./current-connector-read";
import { ApprovalEvidence, EvidenceFields, SourceDetail, type WorkspaceClient } from "./execution-evidence";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { Dataset } from "./dataset-evidence";

type Evaluation = Awaited<ReturnType<AgentContextApiClient["getAgentEvaluation"]>>;
type Comparison = Awaited<ReturnType<AgentContextApiClient["compareAgentEvaluations"]>>;

export function CapturedEvaluationMeasures({ measures }: { measures: Evaluation["window"]["measures"] }) {
  return (
    <section aria-label="Captured evaluation measures">
      <h4>Captured evaluation measures</h4>
      <EvidenceFields values={measures} />
    </section>
  );
}

export function EvaluationResult({
  client,
  ws,
  result,
  definition,
  explore
}: WorkspaceClient & {
  result: Evaluation;
  definition: Dataset | undefined;
  explore?: ((id: string) => void) | undefined;
}) {
  const [evidence, inspect] = useState("");
  const w = result.window,
    testCase = definition?.cases.find((c) => c.id === result.caseId);
  return (
    <section className="card stack" aria-label="Agent evaluation result">
      <div className="page-heading">
        <div>
          <h3>Evaluation result</h3>
          <p>
            {result.completedAt} · Evaluator v{result.evaluatorVersion}
          </p>
        </div>
        <strong className={result.verdict === "fail" ? "error" : "status"}>
          Required assertions · {result.verdict}
        </strong>
      </div>
      <p>
        {definition?.name ?? result.datasetId} v{result.datasetVersion} · {testCase?.name ?? result.caseId}
      </p>
      <p>
        Original execution · {result.executionId} · {w.status}
        {w.failureCode && " · " + w.failureCode}
      </p>
      <p>
        {w.profile.id} v{w.profile.version} · {w.graph.id} v{w.graph.version} · {w.mode}
      </p>
      <p>Captured trajectory · {w.snapshotId}</p>
      <p>
        {w.completeness} · Floor {w.floor} · Head {w.head} · Ledger {w.ledgerComplete ? "complete" : "incomplete"}{" "}
        · Observations {w.available ? (w.observationLoss ? "partially lost" : "available") : "unavailable"}
      </p>
      {explore && (
        <button className="quiet" onClick={() => explore(result.executionId)}>
          Open live trace
        </button>
      )}
      <h4>Assertions</h4>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Expectation</th>
              <th>Classification</th>
              <th>Verdict</th>
              <th>Reason and measurement</th>
            </tr>
          </thead>
          <tbody>
            {result.results.map((r) => {
              const rule = testCase?.assertions.find((a) => a.id === r.id)?.rule;
              return (
                <tr key={r.id}>
                  <td>
                    <button className="quiet" onClick={() => inspect(evidence === r.id ? "" : r.id)}>
                      {rule?.kind === "quality" ? rule.metric : (rule?.kind ?? r.id)}
                    </button>
                  </td>
                  <td>{r.required ? "Required" : "Optional"}</td>
                  <td>
                    <strong>{r.verdict}</strong>
                  </td>
                  <td>
                    {r.reason}
                    <small>
                      {r.method === "scripted-judge"
                        ? "Simulated scripted judge · " + (r.score ?? "unavailable") + " · " + result.judgeVersion
                        : "Deterministic"}
                    </small>
                    {rule?.kind === "quality" && (
                      <small>
                        Rubric {rule.rubric.id} v{rule.rubric.version}
                      </small>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {result.results
        .filter((r) => r.id === evidence)
        .map((r) => {
          const rule = testCase?.assertions.find((a) => a.id === r.id)?.rule;
          return (
            <section key={r.id} aria-label="Assertion evidence">
              <h4>Evidence for {r.id}</h4>
              {r.evidence.length ? (
                <ul>
                  {r.evidence.map((ref, i) => (
                    <li key={i}>{ref}</li>
                  ))}
                </ul>
              ) : (
                <p>No evidence reference recorded.</p>
              )}
              {r.receipt && (
                <>
                  <EvidenceFields values={r.receipt} />
                  <ApprovalEvidence client={client} ws={ws} id={r.receipt.approvalId} />
                </>
              )}
              {rule?.kind === "citation" && rule.source && <SourceDetail client={client} source={rule.source} />}
            </section>
          );
        })}
      <div className="panel-grid">
        <div>
          <h4>Quality metric coverage</h4>
          <p>
            {result.quality.measured} / {result.quality.selected} selected metrics measured
          </p>
          <p>Harmonic mean · {result.quality.harmonicMean?.toFixed(3) ?? "unavailable"}</p>
        </div>
        <div>
          <h4>Task outcome</h4>
          <p>{w.taskOutcome ?? "Unavailable"}</p>
        </div>
      </div>
      <details>
        <summary>Captured evaluation measures and identities</summary>
        <CapturedEvaluationMeasures measures={w.measures} />
        <EvidenceFields
          values={{
            datasetId: result.datasetId,
            caseId: result.caseId,
            caseDigest: result.caseDigest,
            profileVersionId: w.profileVersionId,
            configurationDigest: w.configurationDigest
          }}
        />
      </details>
    </section>
  );
}
export function ComparisonResult({ value }: { value: Comparison }) {
  const { configuration: c } = value;
  const changed = (v: boolean | null) => (v === null ? "Unavailable" : v ? "Changed" : "Same");
  return (
    <section className="card stack" aria-label="Evaluation comparison">
      <h3>Evaluation comparison</h3>
      <p>
        <strong>{value.compatible ? "Compatible" : "Incompatible"}</strong> · {value.mode}
        {value.incompatibility && " · " + value.incompatibility}
      </p>
      <div className="panel-grid">
        {(["baseline", "candidate"] as const).map((side) => {
          const p = side === "baseline" ? c.baselineProfile : c.candidateProfile;
          return (
            <section key={side}>
              <h4>{side === "baseline" ? "Baseline" : "Candidate"}</h4>
              <p>
                {p.id} · v{p.version}
              </p>
              <small className="digest">{side === "baseline" ? c.baselineDigest : c.candidateDigest}</small>
            </section>
          );
        })}
      </div>
      <EvidenceFields
        values={{
          model: changed(c.modelChanged),
          skills: changed(c.skillsChanged),
          executionLimits: changed(c.limitsChanged),
          graph: changed(c.graphChanged)
        }}
      />
      {value.compatible &&
        (value.changes.length ? (
          <ul>
            {value.changes.map((c, i) => (
              <li key={i}>
                <strong>{c.kind}</strong> · {c.id}
              </li>
            ))}
          </ul>
        ) : (
          <p>No regression detected.</p>
        ))}
    </section>
  );
}
export function ResultsHistory({ client, ws, explore }: WorkspaceClient & { explore: (id: string) => void }) {
  const [candidate, choose] = useState(""),
    [baseline, compare] = useState(""),
    [mode, setMode] = useState<Comparison["mode"]>("repeatability");
  const history = useCurrentRead(["evaluation-history", ws], true, (s) => client.listAgentEvaluations(ws, s));
  const row = history.data?.find((r) => r.id === candidate),
    other = history.data?.find((r) => r.id === baseline);
  useLayoutEffect(() => {
    if (!history.data) return;
    if (candidate && !row) choose("");
    if (baseline && !other) compare("");
  }, [history.data, row, other, candidate, baseline]);
  const detail = useCurrentRead(["evaluation-detail", ws, candidate], !!row, (s) =>
    client.getAgentEvaluation(ws, candidate, s)
  );
  const versions = useCurrentRead(["evaluated-dataset", ws, row?.datasetId ?? ""], !!row, (s) =>
    client.listAgentDatasetVersions(ws, row!.datasetId, s)
  );
  const comparison = useCurrentRead(
    ["evaluation-comparison", ws, baseline, candidate, mode],
    !!row && !!other && !!detail.data,
    (s) => client.compareAgentEvaluations(ws, baseline, candidate, s, mode)
  );
  return (
    <>
      <h3>Results and comparison</h3>
      {history.data ? (
        history.data.length ? (
          <div className="card stack">
            <label>
              Candidate evaluation
              <select
                aria-label="Candidate evaluation"
                value={row?.id ?? ""}
                onChange={(e) => {
                  choose(e.target.value);
                  if (e.target.value === baseline) compare("");
                }}
              >
                <option value="">Select a completed evaluation</option>
                {history.data.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.id} · v{r.window.profile.version} · {r.verdict} · {r.completedAt}
                  </option>
                ))}
              </select>
            </label>
            {row && (
              <div className="panel-grid">
                <label>
                  Baseline evaluation
                  <select
                    aria-label="Baseline evaluation"
                    value={other?.id ?? ""}
                    onChange={(e) => compare(e.target.value)}
                  >
                    <option value="">Select baseline</option>
                    {history.data
                      .filter((r) => r.id !== candidate)
                      .map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.id} · v{r.window.profile.version} · {r.verdict}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Comparison mode
                  <select
                    aria-label="Comparison mode"
                    value={mode}
                    onChange={(e) => setMode(e.target.value === "candidate" ? "candidate" : "repeatability")}
                  >
                    <option value="repeatability">Repeatability</option>
                    <option value="candidate">Candidate configuration</option>
                  </select>
                </label>
              </div>
            )}
          </div>
        ) : (
          <p>No completed evaluations.</p>
        )
      ) : (
        <p>Evaluation history unavailable.</p>
      )}
      {row &&
        other &&
        (comparison.data &&
        comparison.data.baselineId === baseline &&
        comparison.data.candidateId === candidate &&
        comparison.data.mode === mode ? (
          <ComparisonResult value={comparison.data} />
        ) : (
          <p>Comparison unavailable.</p>
        ))}
      {row &&
        (detail.data?.id === row.id && detail.data.window.workspaceId === ws ? (
          <EvaluationResult
            key={row.id}
            client={client}
            ws={ws}
            result={detail.data}
            definition={versions.data?.find((d) => d.version === row.datasetVersion)}
            explore={explore}
          />
        ) : (
          <p>Evaluation details unavailable.</p>
        ))}
    </>
  );
}
