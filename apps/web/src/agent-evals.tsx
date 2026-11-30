import { useLayoutEffect, useState } from "react";
import { useCurrentRead } from "./current-connector-read";
import { DatasetEditor } from "./dataset-editor";
import { terminalRuns, type Dataset } from "./dataset-evidence";
import { ResultsHistory } from "./evaluation-results";
import { EvaluationForm } from "./agent-evaluation";
import type { WorkspaceClient } from "./execution-evidence";
import { Dialog } from "./ui";

function VersionHistory({ client, ws, dataset }: WorkspaceClient & { dataset: Dataset }) {
  const versions = useCurrentRead(["dataset-versions", ws, dataset.id], true, (signal) =>
    client.listAgentDatasetVersions(ws, dataset.id, signal)
  );
  const [version, select] = useState(dataset.version);
  const selected = versions.data?.find((v) => v.version === version);
  useLayoutEffect(() => {
    if (versions.data && version && !selected) select(0);
  }, [versions.data, version, selected]);
  return (
    <section className="card stack">
      <h3>{dataset.name}</h3>
      <label>
        Immutable version
        <select
          aria-label="Immutable version"
          value={selected?.version ?? ""}
          onChange={(e) => select(Number(e.target.value))}
        >
          <option value="">Select a version</option>
          {versions.data?.map((v) => (
            <option key={v.version} value={v.version}>
              v{v.version}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <>
          <p>{selected.description}</p>
          <p>
            Created {selected.createdAt} · {selected.createdBy}
          </p>
          {selected.cases.map((c) => (
            <details key={c.id}>
              <summary>{c.name}</summary>
              <p>Input anchor · {c.referenceExecutionId}</p>
              <p>
                {c.referenceOrigin ?? "execution-excerpt"} · {c.referenceAnswer ?? "No golden answer"}
              </p>
              {c.expectedSources?.map((p) => (
                <p key={JSON.stringify(p)}>{Object.values(p).join(" · ")}</p>
              ))}
              <ul>
                {c.assertions.map((a) => (
                  <li key={a.id}>
                    {a.id} · {a.required ? "Required" : "Optional"} · {a.rule.kind}
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </>
      )}
    </section>
  );
}
export default function AgentEvals({
  client,
  ws,
  initial,
  explore
}: WorkspaceClient & { initial?: string | undefined; explore: (id: string) => void }) {
  const [tab, show] = useState(initial ? "Evaluate execution" : "Golden datasets"),
    [selected, pick] = useState(""),
    [runId, choose] = useState(initial ?? "");
  const [editor, edit] = useState<{ id: string; version: number } | null>(null),
    [notice, notify] = useState("");
  const data = useCurrentRead(["dataset-inventory", ws], true, (signal) => client.listAgentDatasets(ws, signal));
  const runs = useCurrentRead(["terminal-executions", ws], !!editor || tab === "Evaluate execution", (signal) =>
    terminalRuns(client, ws, signal)
  );
  const dataset = data.data?.find((d) => d.id === selected),
    run = runs.data?.find((r) => r.id === runId);
  const seed = data.data?.find((d) => d.id === editor?.id);
  useLayoutEffect(() => {
    if (data.data && selected && !dataset) pick("");
  }, [data.data, selected, dataset]);
  function conflict() {
    edit(null);
    notify("Dataset version or access changed. Review the current version before editing.");
  }
  useLayoutEffect(() => {
    if (data.data && editor?.id && seed?.version !== editor.version) conflict();
  }, [data.data, editor, seed]);
  useLayoutEffect(() => {
    if (runs.data && runId && !run) choose("");
  }, [runs.data, runId, run]);
  return (
    <section className="stack">
      <h2>Agent Evals</h2>
      <div className="actions">
        {["Golden datasets", "Evaluate execution", "Results and comparison"].map((name) => (
          <button
            className={tab === name ? "" : "secondary"}
            key={name}
            onClick={() => {
              show(name);
              notify("");
            }}
          >
            {name}
          </button>
        ))}
      </div>
      {notice && <p role="status">{notice}</p>}
      {tab === "Golden datasets" && (
        <>
          <div className="page-heading">
            <h3>Golden datasets</h3>
            <button
              disabled={!data.data}
              onClick={() => {
                if (data.isCurrent()) {
                  edit({ id: "", version: 0 });
                  notify("");
                }
              }}
            >
              Create dataset
            </button>
          </div>
          {data.data ? (
            data.data.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Dataset</th>
                      <th>Latest version</th>
                      <th>Cases</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.map((d) => (
                      <tr key={d.id}>
                        <td>
                          <button className="quiet" onClick={() => pick(d.id)}>
                            {d.name}
                          </button>
                        </td>
                        <td>{d.version}</td>
                        <td>{d.cases.length}</td>
                        <td>
                          <button
                            className="quiet"
                            onClick={() => {
                              if (data.isCurrent()) {
                                pick(d.id);
                                edit({ id: d.id, version: d.version });
                                notify("");
                              }
                            }}
                          >
                            Create new version
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>No eligible golden datasets.</p>
            )
          ) : (
            <p>Dataset inventory unavailable.</p>
          )}
          {dataset && <VersionHistory key={dataset.id} client={client} ws={ws} dataset={dataset} />}
          {editor && (
            <Dialog
              title={editor.id ? "Create dataset version" : "Create golden dataset"}
              onClose={() => edit(null)}
            >
              <DatasetEditor
                key={editor.id + "/" + editor.version}
                client={client}
                ws={ws}
                seed={seed}
                runs={runs.data ?? []}
                visible={!!data.data && !!runs.data && (!editor.id || seed?.version === editor.version)}
                current={() =>
                  data.isCurrent() &&
                  runs.isCurrent() &&
                  (!editor.id || (seed?.id === editor.id && seed.version === editor.version))
                }
                conflict={conflict}
                saved={(id) => {
                  edit(null);
                  pick(id);
                  notify("Immutable dataset version saved.");
                  void data.refetch();
                }}
              />
            </Dialog>
          )}
        </>
      )}
      {tab === "Results and comparison" && <ResultsHistory client={client} ws={ws} explore={explore} />}
      {tab === "Evaluate execution" && (
        <article className="card stack">
          <label>
            Terminal execution
            <select aria-label="Terminal execution" value={run?.id ?? ""} onChange={(e) => choose(e.target.value)}>
              <option value="">Choose an existing execution</option>
              {runs.data?.map((r) => (
                <option value={r.id} key={r.id}>
                  {r.kind} · v{r.profileVersion} · {r.status} · {r.id}
                </option>
              ))}
            </select>
          </label>
          {run && <EvaluationForm key={run.id} client={client} ws={ws} run={run} current={runs.isCurrent} />}
        </article>
      )}
    </section>
  );
}
