import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AgentContextApiClient, AgentContextApiError, RunAccessLost } from "@agentcontext/api-client";
import type { RunPage, RunSummary } from "@agentcontext/contracts";
import { applyPage, finished, type RunTrace } from "./run-events";
import { ExecutionAccounting } from "./execution-accounting";
import { citationHref } from "./citation-link";
import { RunResult, citations, citationKey } from "./run-result";
import { useCurrentRead } from "./current-connector-read";
import { CaptureArtifact, useCaptureAttempts } from "./artifact-capture";
import { AgentEvaluationPanel } from "./agent-evaluation";
type Result = Awaited<ReturnType<AgentContextApiClient["runResult"]>>;
type Content = { question: string; result: Result | null; selected: string | null };
const emptyContent: Content = { question: "", result: null, selected: null };
const denied = (e: unknown) =>
  e instanceof RunAccessLost ||
  (e instanceof AgentContextApiError && ["FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED"].includes(e.details.code));
export function RunInspector({
  client,
  ws,
  initial,
  mode,
  evaluate
}: {
  client: AgentContextApiClient;
  ws: string;
  initial: RunSummary;
  mode: "mock" | "simulated" | "live" | "durable";
  evaluate?: ((id:string)=>void) | undefined;
}) {
  const first = useRef(initial).current;
  const captureAttempts = useCaptureAttempts(client, ws, first.id);
  const queries = useQueryClient();
  const initialTrace = { run: first, sequence: 0, events: [], truncated: false };
  const [trace, setTrace] = useState<RunTrace>(initialTrace),
    latest = useRef<RunTrace>(initialTrace);
  const [content, setContent] = useState<Content>(emptyContent);
  const { question, result, selected } = content;
  const citation = result && selected ? (citations(result).find((e) => citationKey(e) === selected)?.citation ?? null) : null;
  const [connection, setConnection] = useState("Connecting"),
    [paused, setPaused] = useState(false),
    [epoch, retry] = useState(0);
  const [cancelBusy, setCancelBusy] = useState(false),
    [notice, setNotice] = useState("");
  const [expanded, expand] = useState(false);
  const correlated = useCurrentRead(["inspector-trace",ws,first.id,String(epoch)],expanded && !paused && !!question && connection!=="Access unavailable",
    signal=>client.executionTrace(ws,first.id,undefined,signal));
  const observations = correlated.data?.executionId===first.id && correlated.data.generation===first.simulationGeneration ? correlated.data : undefined;
  const session = useRef<AbortController | null>(null);
  const inspect = useRef<(key: string) => Promise<void>>(async () => {});
  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    let disclosure = new AbortController();
    let refreshing: AbortSignal | undefined;
    let inspecting: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>, refreshTimer: ReturnType<typeof setTimeout>;
    let failures = 0,
      hasMore = true;
    const live = () => !controller.signal.aborted;
    const current = (signal: AbortSignal) => live() && !signal.aborted;
    const clear = () => {
      disclosure.abort();
      disclosure = new AbortController();
      setContent(emptyContent);
    };
    const unavailable = () => {
      clear();
      controller.abort();
      latest.current = initialTrace;
      setTrace(latest.current);
      setConnection("Access unavailable");
      void queries.invalidateQueries({ queryKey: ["profile-detail", ws, first.agentProfileId] });
    };
    const contentFailure = (error: unknown) => {
      if (denied(error)) {
        unavailable();
        return;
      }
      clear();
      setNotice("Protected content could not be refreshed.");
    };
    const consume = (page: RunPage) => {
      if (!live()) return;
      const prior = latest.current;
      const next = applyPage(prior, page);
      if (next === prior) return;
      if (next.sequence > prior.sequence && page.events.length) failures = 0;
      hasMore = page.more;
      latest.current = next;
      setTrace(next);
      setConnection(!page.more && finished(next.run.status) ? "Execution completed" : "Connected");
    };
    async function refresh() {
      const signal = disclosure.signal;
      if (!current(signal) || refreshing === signal) return;
      refreshing = signal;
      try {
        const input = await client.getRunQuestion(ws, first.id, signal);
        if (!current(signal)) return;
        if (finished(latest.current.run.status) && !hasMore) {
          const page = await client.runEvents(ws, first.id, latest.current.events.at(-1)?.eventId, signal);
          if (!current(signal)) return;
          consume(page);
        }
        const value =
          latest.current.run.status === "succeeded" ? await client.runResult(ws, first.id, first.kind, signal) : null;
        if (current(signal)) {
          setContent((prev) => ({ question: "signal" in input ? `${input.signal} · ${input.target.resourceId} · ${input.window.start} – ${input.window.end}` : input.question, result: value, selected: prev.selected }));
          setNotice((message) => (message === "Protected content could not be refreshed." ? "" : message));
        }
      } catch (e) {
        if (current(signal)) contentFailure(e);
      } finally {
        if (refreshing === signal) refreshing = undefined;
      }
    }
    inspect.current = async (key) => {
      const epochSignal = disclosure.signal;
      if (!current(epochSignal)) return;
      inspecting?.abort();
      inspecting = new AbortController();
      const signal = AbortSignal.any([epochSignal, inspecting.signal]);
      try {
        const fresh = await client.runResult(ws, first.id, first.kind, signal);
        if (!current(signal)) return;
        if (!citations(fresh).some((e) => citationKey(e) === key)) throw new RunAccessLost();
        setContent((prev) => (prev.result ? { ...prev, result: fresh, selected: key } : prev));
      } catch (e) {
        if (current(signal)) contentFailure(e);
      }
    };
    async function watchContent() {
      await refresh();
      if (live()) refreshTimer = setTimeout(() => void watchContent(), 3000);
    }
    async function connect() {
      if (!live()) return;
      try {
        const cursor = latest.current.events.at(-1)?.eventId;
        if (mode === "mock" || mode === "durable") consume(await client.runEvents(ws, first.id, cursor, controller.signal));
        else await client.streamRun(ws, first.id, cursor, controller.signal, consume);
        if (!live()) return;
        if (finished(latest.current.run.status) && !hasMore) {
          await refresh();
          return;
        }
        if (mode === "simulated") throw new Error("Connection interrupted");
        timer = setTimeout(() => void connect(), mode === "durable" ? 1000 : 200);
      } catch (e) {
        if (!live()) return;
        if (denied(e)) {
          unavailable();
          return;
        }
        clear();
        failures++;
        setConnection(failures > 4 ? "Disconnected" : "Reconnecting");
        if (failures <= 4) timer = setTimeout(() => void connect(), Math.min(4000, 250 * 2 ** failures));
      }
    }
    clear();
    if (paused) setConnection("Disconnected");
    else {
      setConnection("Connecting");
      void watchContent();
      void connect();
    }
    const focus = () => {
      if (!paused && live()) void refresh();
    };
    window.addEventListener("focus", focus);
    return () => {
      controller.abort();
      disclosure.abort();
      inspecting?.abort();
      clearTimeout(timer);
      clearTimeout(refreshTimer);
      window.removeEventListener("focus", focus);
    };
  }, [client, ws, first, mode, paused, epoch, queries]);
  const restricted = connection === "Access unavailable";
  async function cancel() {
    const current = session.current;
    setCancelBusy(true);
    try {
      const r = await client.cancelAgentRun(ws, first.id);
      if (current !== session.current || current?.signal.aborted) return;
      setNotice(
        r.status === "succeeded" || r.status === "failed"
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
            {mode === "durable" ? "Background execution" : mode === "mock" ? "Browser replay" : mode === "live" ? "Live execution" : "Simulated graph"} · Profile v{run.profileVersion}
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
            Execution failed · {run.failureCode}. {run.kind === "jiraTask" && run.failureCode === "TOOL_OUTCOME_UNKNOWN" ?
              "The synthetic Jira effect could not be confirmed. Review the original operation before proposing another Task." :
              run.failureCode === "OUTPUT_WITHHELD" ? "Protected output was withheld." :
              run.failureCode === "TOOL_PAYLOAD_BLOCKED" ? "The proposed tool operation was blocked before issue." :
              run.failureCode === "WRITE_CONFIRMED_ABSENT" ? "Simulated Jira confirmed that the original operation created no Task." :
              "Review current configuration and access before starting again."}
          </p>
        )}
        {run.status === "waiting-human" && <p>Awaiting an independent decision. The proposed tool is paused. Review its status in Executions.</p>}
        {mode !== "durable" && !finished(run.status) && (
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
        <details onToggle={event => expand(event.currentTarget.open)}>
          <summary>Execution trace ({trace.events.length})</summary>
          <p>
            {run.id} · {run.workerAttempts} worker attempts
          </p>
          {run.startedAt && run.completedAt && (
            <p>Execution duration · {Date.parse(run.completedAt) - Date.parse(run.startedAt)} ms</p>
          )}
          <ExecutionAccounting budget={run.budget} />
          {observations ? <p aria-label="Correlated observations">
            Retained observations · {observations.completeness} · {observations.retainedCounts.modelCalls} logical model calls ·{" "}
            {observations.retainedCounts.modelEntries} model provider entries · {observations.retainedCounts.invocations} logical tool invocations ·{" "}
            {observations.retainedCounts.providerEntries} external tool entries · Human waiting {observations.waitingMs === null ? "unavailable" : observations.waitingMs + " ms"}
          </p> : <p>Correlated observations unavailable.</p>}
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
      {result && <RunResult result={result} inspect={(id) => void inspect.current(id)} citation={citation} sourceHref={citation ? citationHref(citation) : undefined} />}
      {result?.kind === "lambda-investigation" && <CaptureArtifact attempts={captureAttempts} client={client} ws={ws} generation={first.simulationGeneration}
        source={{ kind: "lambda-investigation", executionId: first.id }} valid={() => !!session.current && !session.current.signal.aborted && !paused}/>}

      {question && finished(run.status) && evaluate && <button className="secondary" onClick={()=>evaluate(run.id)}>Open execution in Agent Evals</button>}
      {question && finished(run.status) && <AgentEvaluationPanel client={client} ws={ws} run={run} />}
    </section>
  );
}
