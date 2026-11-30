import { useEffect, useLayoutEffect, useState } from "react";
import type { RunSummary, TracePage } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import {
  ApprovalEvidence,
  AuditEvidence,
  PolicyEvidence,
  EvidenceFields,
  ResultEvidence,
  type WorkspaceClient
} from "./execution-evidence";

export type RunLink = { id: string; after?: string | undefined };
type Detail = TracePage["events"][number]["detail"];
type Cursor = { after: string; last: number; head: number; traceId: string };
function correlations(detail: Detail) {
  return Object.entries(detail)
    .filter(
      ([key, value]) =>
        [
          "modelCallId",
          "invocationId",
          "attemptId",
          "approvalId",
          "checkpointId",
          "workerId",
          "leaseId",
          "auditId",
          "operationKey"
        ].includes(key) && typeof value === "string"
    )
    .map(([key, value]) => key + " · " + value);
}
function observation(detail: Detail) {
  if (detail.kind === "write") return detail.operation;
  if ("state" in detail) return detail.kind + " · " + detail.state;
  if ("stage" in detail) return detail.kind + " · " + detail.stage;
  if ("status" in detail) return detail.kind + " · " + detail.status;
  return detail.kind;
}

function Timeline({ client, ws, run }: WorkspaceClient & { run: RunSummary }) {
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [selected, select] = useState(0),
    [group, groupBy] = useState("");
  const [initialHead, remember] = useState<number | null>(null);
  const read = useCurrentRead(["trace", ws, run.id, cursor?.after ?? ""], true, async (signal) => {
    const page = await client.executionTrace(ws, run.id, cursor?.after, signal);
    if (
      page.executionId !== run.id ||
      page.workspaceId !== ws ||
      page.generation !== run.simulationGeneration ||
      (cursor && page.traceId !== cursor.traceId)
    )
      throw new Error("Trace scope changed.");
    return page;
  });
  const page = read.data;
  useEffect(() => {
    if (page && initialHead === null) remember(page.head);
  }, [page, initialHead]);
  function move(next: Cursor | null) {
    setCursor(next);
    select(0);
    groupBy("");
  }
  if (!page)
    return (
      <section>
        <p role="status">{read.isLoading ? "Reading trace…" : "Detailed trace unavailable."}</p>
        <button className="quiet" onClick={() => (cursor ? move(null) : void read.refetch())}>
          Refresh trace
        </button>
      </section>
    );
  const gap =
    cursor &&
    (page.floor > cursor.last ||
      page.head < cursor.head ||
      (page.events.length > 0 && page.events[0]!.sequence !== cursor.last + 1));
  const groups = [...new Set(page.events.flatMap((e) => correlations(e.detail)))];
  const events = page.events.filter((e) => !group || correlations(e.detail).includes(group));
  const event = events.find((e) => e.sequence === selected);
  return (
    <section className="card stack">
      <div className="page-heading">
        <h3>Execution timeline</h3>
        <button className="quiet" onClick={() => void read.refetch()}>
          Refresh trace
        </button>
      </div>
      <p>
        {page.completeness} · Retained floor {page.floor} · Head {page.head} · Human waiting{" "}
        {page.waitingMs === null ? "unavailable" : page.waitingMs + " ms"}
      </p>
      <p>
        {page.profile.id} v{page.profile.version} · Graph {page.graph.id} v{page.graph.version} · {page.modelId}
      </p>
      {page.completeness !== "unavailable" && (
        <p>
          Retained observations · {page.retainedCounts.modelCalls} logical model calls ·{" "}
          {page.retainedCounts.modelEntries} model provider entries · {page.retainedCounts.invocations} logical
          invocations · {page.retainedCounts.providerEntries} external tool entries
        </p>
      )}
      {page.floor > 0 && <p>Observations through sequence {page.floor} have been evicted.</p>}
      {initialHead !== null && page.head > initialHead && (
        <p>New observations appended after sequence {initialHead}.</p>
      )}
      {gap ? (
        <p role="alert">The retained window changed. Restart from the current floor.</p>
      ) : (
        <>
          {!!groups.length && (
            <label>
              Exact correlation
              <select
                value={group}
                onChange={(e) => {
                  groupBy(e.target.value);
                  select(0);
                }}
              >
                <option value="">All observations on this page</option>
                {groups.map((g) => (
                  <option key={g}>{g}</option>
                ))}
              </select>
            </label>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Sequence</th>
                  <th>Observation</th>
                  <th>Evidence</th>
                  <th>Occurred (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.sequence}>
                    <td>
                      <button
                        className="quiet"
                        aria-label={"Inspect observation " + e.sequence}
                        onClick={() => select(e.sequence)}
                      >
                        {e.sequence}
                      </button>
                    </td>
                    <td>{observation(e.detail)}</td>
                    <td>{e.evidence}</td>
                    <td>{e.occurredAt}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!events.length && <p>No retained observations on this page.</p>}
          {event && <ObservationEvidence key={event.sequence} client={client} ws={ws} event={event} />}
          {page.next && (
            <button
              className="secondary"
              onClick={() => {
                if (read.isCurrent())
                  move({
                    after: page.next!,
                    last: page.events.at(-1)!.sequence,
                    head: page.head,
                    traceId: page.traceId
                  });
              }}
            >
              Next observations
            </button>
          )}
        </>
      )}
      {cursor && (
        <button className="quiet" onClick={() => move(null)}>
          First observations
        </button>
      )}
    </section>
  );
}

function ObservationEvidence({ client, ws, event }: WorkspaceClient & { event: TracePage["events"][number] }) {
  const [open, setOpen] = useState("");
  const d = event.detail;
  return (
    <section aria-label="Selected observation">
      <h4>
        Observation {event.sequence} · {observation(d)}
      </h4>
      <p>
        Observed {event.observedAt} · {event.evidence}
      </p>
      <EvidenceFields values={d} />
      {"approvalId" in d && d.approvalId && (
        <>
          <button className="quiet" onClick={() => setOpen("approval")}>
            Inspect approval preview
          </button>
          {open === "approval" && <ApprovalEvidence client={client} ws={ws} id={d.approvalId} />}
        </>
      )}
      {d.kind === "policy" && d.governing && (
        <>
          <button className="quiet" onClick={() => setOpen("policy")}>
            Inspect policy revision
          </button>
          {open === "policy" && (
            <PolicyEvidence client={client} ws={ws} id={d.governing.id} revision={d.governing.version} />
          )}
        </>
      )}
      {"auditId" in d && (
        <>
          <button className="quiet" onClick={() => setOpen("audit")}>
            Inspect audit event
          </button>
          {open === "audit" && <AuditEvidence client={client} ws={ws} id={d.auditId} />}
        </>
      )}
    </section>
  );
}

export default function TraceExplorer({
  client,
  ws,
  initial
}: WorkspaceClient & { initial?: RunLink | undefined }) {
  const [after, setAfter] = useState(initial?.after),
    [id, select] = useState(initial?.id ?? "");
  const [agent, filter] = useState(""),
    [result, inspect] = useState(false);
  const [locate, setLocate] = useState(initial?.after ? "" : (initial?.id ?? ""));
  const history = useCurrentRead(["explorer-history", ws, after ?? "", locate], true, async (signal) => {
    const first = await client.listAgentRuns(ws, after, signal);
    let page = first,
      cursor = after;
    const seen = new Set<string>();
    while (locate && !page.runs.some((run) => run.id === locate) && page.next) {
      signal.throwIfAborted();
      cursor = page.next;
      if (seen.has(cursor)) throw new Error("Execution history changed.");
      seen.add(cursor);
      page = await client.listAgentRuns(ws, cursor, signal);
    }
    if (locate && !page.runs.some((run) => run.id === locate)) return { ...first, cursor: after };
    return { ...page, cursor };
  });
  const runs = history.data?.runs ?? [];
  const choices = runs.filter((r) => !agent || r.agentProfileId === agent);
  const run = choices.find((r) => r.id === id);
  useLayoutEffect(() => {
    if (!history.data) return;
    if (locate) {
      setAfter(history.data.cursor);
      setLocate("");
    }
    if (id && !run) {
      select("");
      inspect(false);
    }
  }, [history.data, locate, id, run]);
  function choose(id: string) {
    select(id);
    inspect(false);
  }
  return (
    <section className="stack">
      <div>
        <h2>Trace Explorer</h2>
        <p>Inspect your executions and their retained observations.</p>
      </div>
      {history.data ? (
        <article className="card stack">
          <div className="panel-grid">
            <label>
              Agent filter
              <select
                value={agent}
                onChange={(e) => {
                  filter(e.target.value);
                  choose("");
                }}
              >
                <option value="">All agents on this page</option>
                {[...new Set(runs.map((r) => r.agentProfileId))].map((a) => (
                  <option key={a}>{a}</option>
                ))}
              </select>
            </label>
            <label>
              Execution
              <select aria-label="Execution" value={run?.id ?? ""} onChange={(e) => choose(e.target.value)}>
                <option value="">Select an execution</option>
                {choices.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.kind} · {r.status} · {r.id}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {!runs.length && <p>No eligible executions.</p>}
          <div className="actions">
            {after && (
              <button
                className="quiet"
                onClick={() => {
                  setAfter(undefined);
                  filter("");
                  choose("");
                }}
              >
                Newest executions
              </button>
            )}
            {history.data.next && (
              <button
                className="quiet"
                onClick={() => {
                  setAfter(history.data!.next!);
                  filter("");
                  choose("");
                }}
              >
                Older executions
              </button>
            )}
          </div>
          {run && (
            <>
              <p>
                Original execution · {run.status} · {run.id}
                {run.failureCode && " · " + run.failureCode}
              </p>
              <p>
                Profile v{run.profileVersion} · Tokens consumed {run.budget.tokens.consumed ?? "unavailable"} ·
                Cost {run.budget.costUsdMicros.consumed ?? "unavailable"} USD micros
              </p>
            </>
          )}
        </article>
      ) : (
        <p>Execution history unavailable.</p>
      )}
      {run && (
        <>
          <Timeline key={run.id} client={client} ws={ws} run={run} />
          {run.status === "succeeded" && (
            <button className="secondary" onClick={() => inspect(!result)}>
              Inspect execution result
            </button>
          )}
          {result && run.status === "succeeded" && (
            <ResultEvidence key={run.id} client={client} ws={ws} run={run} />
          )}
        </>
      )}
    </section>
  );
}
