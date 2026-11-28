import { useEffect, useRef, useState } from "react";
import { AgentContextApiClient, AgentContextApiError, RunAccessLost } from "@agentcontext/api-client";
import type { RunPage, RunSummary } from "@agentcontext/contracts";
import { applyPage, finished, type RunTrace } from "./run-events";
import { RunResult, citations } from "./run-result";
type Result = Awaited<ReturnType<AgentContextApiClient["runResult"]>>;
type Citation = ReturnType<typeof citations>[number]["citation"];
const denied = (e: unknown) =>
  e instanceof RunAccessLost ||
  (e instanceof AgentContextApiError && ["FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED"].includes(e.details.code));
export function RunInspector({
  client,
  ws,
  initial,
  mode
}: {
  client: AgentContextApiClient;
  ws: string;
  initial: RunSummary;
  mode: "mock" | "simulated";
}) {
  const first = useRef(initial).current;
  const initialTrace = { run: first, sequence: 0, events: [], truncated: false };
  const [trace, setTrace] = useState<RunTrace>(initialTrace),
    latest = useRef<RunTrace>(initialTrace);
  const [question, setQuestion] = useState(""),
    [result, setResult] = useState<Result | null>(null),
    [citation, setCitation] = useState<Citation | null>(null);
  const [connection, setConnection] = useState("Connecting"),
    [paused, setPaused] = useState(false),
    [epoch, retry] = useState(0);
  const [cancelBusy, setCancelBusy] = useState(false),
    [notice, setNotice] = useState("");
  const session = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    let timer: ReturnType<typeof setTimeout>,
      refreshTimer: ReturnType<typeof setTimeout>,
      refreshing = false,
      stopped = false,
      failures = 0;
    const live = () => !controller.signal.aborted && !stopped;
    const clear = () => {
      setResult(null);
      setQuestion("");
      setCitation(null);
    };
    const unavailable = () => {
      if (!live()) return;
      stopped = true;
      controller.abort();
      clear();
      latest.current = initialTrace;
      setTrace(latest.current);
      setConnection("Access unavailable");
    };
    let hasMore = true;
    const consume = (page: RunPage) => {
      hasMore = page.more;
      if (!live()) return;
      latest.current = applyPage(latest.current, page);
      setTrace(latest.current);
      setConnection(page.more ? "Connected" : finished(page.run.status) ? "Execution completed" : "Connected");
    };
    async function refresh() {
      if (!live() || refreshing) return;
      refreshing = true;
      try {
        const input = await client.getRunQuestion(ws, first.id);
        if (finished(latest.current.run.status) && !hasMore) {
          const page = await client.runEvents(ws, first.id, latest.current.events.at(-1)?.eventId);
          if (!live()) return;
          consume(page);
        }
        const value = latest.current.run.status === "succeeded" ? await client.runResult(ws, first.id, first.kind) : null;
        if (live()) {
          setQuestion(input.question);
          setResult(value);
          if (value)
            setCitation((previous) =>
              previous &&
              citations(value).some(
                (entry) => entry.citation.revisionId === previous.revisionId && entry.citation.chunkId === previous.chunkId
              )
                ? previous
                : null
            );
        }
      } catch (e) {
        if (live()) {
          clear();
          if (denied(e)) unavailable();
          else setNotice("Protected content could not be refreshed.");
        }
      } finally {
        refreshing = false;
      }
    }
    async function watchContent() {
      await refresh();
      if (live()) refreshTimer = setTimeout(() => void watchContent(), 3000);
    }
    async function connect() {
      if (!live()) return;
      try {
        const cursor = latest.current.events.at(-1)?.eventId;
        if (mode === "mock") consume(await client.runEvents(ws, first.id, cursor));
        else await client.streamRun(ws, first.id, cursor, controller.signal, consume);
        if (!live()) return;
        if (finished(latest.current.run.status) && !hasMore) {
          await refresh();
          return;
        }
        if (mode === "simulated") throw new Error("Connection interrupted");
        failures = 0;
        timer = setTimeout(() => void connect(), 200);
      } catch (e) {
        if (!live()) return;
        if (denied(e)) {
          unavailable();
          return;
        }
        if (e instanceof AgentContextApiError && ["CONFLICT", "BAD_REQUEST"].includes(e.details.code)) {
          latest.current = { ...initialTrace, events: [] };
          setTrace(latest.current);
        }
        clear();
        failures++;
        setConnection(failures > 4 ? "Disconnected" : "Reconnecting");
        if (failures <= 4) timer = setTimeout(() => void connect(), Math.min(4000, 250 * 2 ** failures));
      }
    }
    if (paused) {
      setConnection("Disconnected");
      clear();
    } else {
      setConnection("Connecting");
      void watchContent();
      void connect();
    }
    function focus() {
      if (!paused && live()) void refresh();
    }
    window.addEventListener("focus", focus);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(refreshTimer);
      window.removeEventListener("focus", focus);
    };
  }, [client, ws, first, mode, paused, epoch]);
  const restricted = connection === "Access unavailable";
  async function inspect(id: string) {
    const current = session.current;
    try {
      const fresh = await client.runResult(ws, first.id, first.kind);
      if (current?.signal.aborted || current !== session.current) return;
      const entry = citations(fresh).find(
        (e) => (fresh.kind === "knowledge-answer" ? e.id : e.id + "|" + e.citation.chunkId) === id
      );
      if (!entry) throw new RunAccessLost();
      setCitation(entry.citation);
    } catch {
      if (current === session.current && !current?.signal.aborted) {
        current?.abort();
        latest.current = initialTrace;
        setTrace(latest.current);
        setQuestion("");
        setCitation(null);
        setResult(null);
        setConnection("Access unavailable");
      }
    }
  }
  async function cancel() {
    const current = session.current;
    setCancelBusy(true);
    try {
      const r = await client.cancelAgentRun(ws, first.id);
      if (current !== session.current || current?.signal.aborted) return;
      setNotice(
        (r.status === "succeeded" || r.status === "failed")
          ? "Execution already completed."
          : r.status === "cancelled"
            ? "Cancellation confirmed."
            : "Cancellation requested."
      );
    } catch {
      setNotice("Cancellation unavailable. Refresh to check the current outcome.");
    } finally {
      setCancelBusy(false);
    }
  }
  if (restricted)
    return (
      <section>
        <p role="alert">Access unavailable. Protected execution content has been cleared.</p>
        <button onClick={() => retry((e) => e + 1)}>Check access</button>
      </section>
    );
  const run = trace.run;
  return (
    <section aria-label="Execution interaction">
      <article className="card">
        <div className="page-heading">
          <h3>Your question</h3>
          <span>
            {mode === "mock" ? "Browser replay" : "Simulated graph"} · Profile v{run.profileVersion}
          </span>
        </div>
        <p>{question || "Checking access to the original question…"}</p>
        <p role="status">
          {connection} · {run.status}
          {run.cancellationRequestedAt && !finished(run.status) ? " · Cancellation pending" : ""}
        </p>
        {notice && <p>{notice}</p>}
        {run.failureCode && (
          <p role="alert">
            Execution failed · {run.failureCode}. Review current configuration and access before starting again.
          </p>
        )}
        {!finished(run.status) && (
          <button disabled={cancelBusy || !!run.cancellationRequestedAt} onClick={() => void cancel()}>
            Request cancellation
          </button>
        )}
        {!paused && (!finished(run.status) || connection === "Connecting") && (
          <button className="quiet" onClick={() => setPaused(true)}>
            Disconnect progress
          </button>
        )}
        {(paused || connection === "Disconnected") && (
          <button
            onClick={() => {
              setPaused(false);
              retry((n) => n + 1);
            }}
          >
            Reconnect progress
          </button>
        )}
        <details>
          <summary>Execution trace ({trace.events.length})</summary>
          <p>
            {run.id} · {run.workerAttempts} worker attempts
          </p>
          {run.startedAt && run.completedAt && (
            <p>Execution duration · {Date.parse(run.completedAt) - Date.parse(run.startedAt)} ms</p>
          )}
          <p>
            Simulated accounting · Tokens consumed {run.budget.tokens.consumed ?? "unavailable"} · Reserved{" "}
            {run.budget.tokens.reserved ?? "unavailable"} · Available {run.budget.tokens.available ?? "unavailable"} · Cost
            consumed {run.budget.costUsdMicros.consumed ?? "unavailable"} USD microdollars
          </p>
          {trace.truncated && <p>Only retained activity is shown.</p>}
          <ol>
            {trace.events.map((e) => (
              <li key={e.eventId}>
                {e.sequence} · {e.type} {e.ordinal ?? ""} · <time>{e.occurredAt}</time>
              </li>
            ))}
          </ol>
        </details>
      </article>
      {result && <RunResult result={result} inspect={(id) => void inspect(id)} citation={citation} />}
    </section>
  );
}
