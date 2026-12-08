import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { QaCatalogue, QaCatalogueEntry } from "@agentcontext/contracts";
import { filterCases, journeyProgress, lastAttempt, maxAttempts, maxNotes, outcomeLabel, outcomes, prerequisites, provenance,
  canCorrectAttempt, recordAttempt, samePin, selectEntry, stageKey, startRun, summarize, type Attempt, type ManualRun, type Recorded, type RunContext } from "./run-model";
import { loadCursor, rememberCursor, replaceRun, useManualRun } from "./run-store";
import { downloadRunReport, formatRunReport } from "./run-report";

type Admission = { organisation: string; context: RunContext };
type View = "Tests" | "Journeys" | "Results";
const options = { query: "", feature: "", priority: "", runtime: "", persona: "", outcome: "" };
const deps = { now: () => new Date().toISOString(), id: () => crypto.randomUUID() };

function Doc({ entry, markdown }: { entry: QaCatalogueEntry; markdown: string }) {
  return <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
    a({ href, children }) {
      const repository = "https://github.com/thepembeweb/agentcontext/blob/main/";
      const resolved = href && new URL(href, repository + entry.source).href;
      return resolved && resolved.startsWith(repository) ? <a href={resolved} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>;
    }
  }}>{markdown}</ReactMarkdown>;
}

function ContextLine({ context }: { context: Attempt["context"] }) {
  return <>{context.mode} · {context.profile} · {context.scenario} · Generation {context.generation} · Revision {context.revision}
    {" · "}{context.persona} ({context.actor}){context.workspace ? " · " + context.workspace : " · Workspace provenance unavailable"}</>;
}

function History({ run, entryKey, actor }: { run: ManualRun; entryKey: string; actor: string }) {
  const history = run.attempts[entryKey];
  return <><p>Latest outcome · {outcomeLabel[lastAttempt(run, entryKey)?.outcome ?? "not-run"]}</p>
    {history?.length && <details>
      <summary>Attempt history ({history.length})</summary>
      <ol>
        {history.map((attempt, index) => <li key={index}>
          <strong>{outcomeLabel[attempt.outcome]} · {attempt.reason}</strong>
          <p><time dateTime={attempt.at}>{attempt.at}</time></p>
          <p><ContextLine context={attempt.context} /></p>
          {actor === attempt.context.actor
            ? <>{attempt.notes && <p className="qa-run-notes">{attempt.notes}</p>}{attempt.defect && <p>Defect · {attempt.defect}</p>}</>
            : (attempt.privateNotes || attempt.notes || attempt.defect) && <p>Private notes belong to the recording actor.</p>}
        </li>)}
      </ol>
    </details>}
  </>;
}

interface Props {
  admission: Admission | undefined;
  checking: boolean;
  verify: (admission: Admission, signal: AbortSignal) => Promise<boolean>;
  openSetup: (tab: "Users" | "Workspaces" | "Scenarios") => void;
}

export function QaRunner(props: Props) {
  const [load, setLoad] = useState<{ catalogue?: QaCatalogue; error?: boolean }>({});
  const [retry, bumpRetry] = useState(0);
  useEffect(() => {
    let active = true;
    void import("./catalogue-data").then(module => {
      if (active) setLoad(module.default ? { catalogue: module.default } : { error: true });
    }).catch(() => { if (active) setLoad({ error: true }); });
    return () => { active = false; };
  }, [retry]);
  if (load.error) return <section aria-label="QA catalogue unavailable">
    <p role="alert">The QA catalogue could not load. Check the QA startup console for catalogue validation details.</p>
    <button type="button" onClick={() => { setLoad({}); bumpRetry(value => value + 1); }}>Retry catalogue</button>
  </section>;
  if (!load.catalogue) return <p role="status">Loading the QA catalogue…</p>;
  return <RunPanel {...props} catalogue={load.catalogue} />;
}

function RunPanel({ catalogue, admission, checking, verify, openSetup }: Props & { catalogue: QaCatalogue }) {
  const [view, setView] = useState<View>("Tests");
  const [filters, setFilters] = useState(options);
  const [journeyQuery, setJourneyQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [stepIndex, setStepIndex] = useState(0);
  const [resultFilter, setResultFilter] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | undefined>(undefined);
  const live = useRef({ admission, verify });
  const run = useManualRun(admission);
  const mountedRun = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (run?.id && run.id !== mountedRun.current) {
      const cursor = loadCursor(admission);
      if (cursor) { setView(cursor.view); setSelected(cursor.id); setStepIndex(cursor.step); }
    }
    mountedRun.current = run?.id;
  }, [run?.id, admission]);
  useLayoutEffect(() => { live.current = { admission, verify }; }, [admission, verify]);
  useLayoutEffect(() => () => operation.current?.abort(), []);

  const cases = filterCases(catalogue.cases, filters, run);
  const journeyNeedle = journeyQuery.trim().toLowerCase();
  const journeys = catalogue.journeys.filter(item => (item.id + " " + item.title + " " + item.personas).toLowerCase().includes(journeyNeedle));
  const testCase = view === "Tests" ? catalogue.cases.find(item => item.id === selected) : undefined;
  const journey = view === "Journeys" ? catalogue.journeys.find(item => item.id === selected) : undefined;
  const entry = testCase ?? journey;
  const ctx = admission?.context;
  const checks = entry ? prerequisites(entry, ctx, catalogue.workspaces) : undefined;
  const caseStep = testCase?.steps[stepIndex];
  const stage = journey?.stages[stepIndex];
  const key = journey ? stageKey(journey.id, stepIndex) : testCase?.id;
  const selectedForRun = !!(testCase && run?.cases.includes(testCase.id) || journey && run?.journeys.includes(journey.id));
  const previousStages = journey && run ? journey.stages.slice(0, stepIndex).map((_, index) => lastAttempt(run, stageKey(journey.id, index))) : [];
  const precedingPass = previousStages.every(previous => previous?.outcome === "pass" &&
    (journey && journey.scenarios.length > 1 || previous.context.generation === ctx?.generation));

  function show(nextView: View, id = "") {
    operation.current?.abort();
    setView(nextView);
    setSelected(id);
    move(0, nextView, id);
    setStatus("");
  }

  function move(step: number, cursorView = view, id = selected, current = admission) {
    setStepIndex(step);
    if (current && id && cursorView !== "Results") rememberCursor(current, { view: cursorView, id, step });
  }

  async function checked(apply: (current: Admission) => boolean) {
    if (!admission || checking || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setStatus("Verifying the current QA context…");
    try {
      const ok = await verify(admission, controller.signal);
      if (controller.signal.aborted) { setStatus(""); return; }
      const current = live.current.admission;
      if (!ok || !current || admission.organisation !== current.organisation ||
          !samePin(admission.context, current.context) || admission.context.workspaceSelection !== current.context.workspaceSelection || !apply(current)) {
        setStatus("The result was not saved or exported. Review the current fixture, actor and workspace and retry.");
      } else setStatus("QA session updated.");
    } catch {
      if (!controller.signal.aborted) setStatus("QA context could not be verified. Reopen DEVUI or retry once current context is available.");
    } finally {
      if (operation.current === controller) {
        operation.current = undefined;
        if (!controller.signal.aborted) setBusy(false);
        else { setBusy(false); setStatus(""); }
      }
    }
  }

  function update(change: (current: Admission) => ManualRun | undefined) {
    return checked(current => {
      const next = change(current);
      if (next === run || !replaceRun(current, run, next)) return false;
      if (next && selected && view !== "Results") rememberCursor(current, { view, id: selected, step: stepIndex });
      return true;
    });
  }

  function changeFilter(name: keyof typeof options, value: string) {
    setFilters(current => ({ ...current, [name]: value }));
  }

  const actionsDisabled = !ctx || checking || busy;
  const stepCount = journey?.stages.length ?? testCase?.steps.length ?? 0;
  const nextCase = testCase && run?.cases[run.cases.indexOf(testCase.id) + 1];
  const counts = run && summarize(run);
  return <section className="qa-run" aria-label="Manual QA">
    <div className="qa-run-actions" role="group" aria-label="QA views">
      {(["Tests", "Journeys", "Results"] as const).map(item =>
        <button className="secondary" type="button" key={item} aria-pressed={view === item} onClick={() => show(item)}>{item}</button>)}
    </div>
    <p role="status">
      {checking ? "Checking current QA context…" : ctx ? <ContextLine context={ctx} /> : "Fixture context unavailable. Catalogue browsing is available."}
    </p>
    {!run ? <button type="button" disabled={actionsDisabled} onClick={() =>
      void update(current => startRun(current.context, catalogue.digest, deps))}>Start QA session</button> :
      <p><strong>Local QA session</strong> · <code>{run.id}</code></p>}
    {run && ctx && (run.initial.generation !== ctx.generation || run.initial.revision !== ctx.revision) &&
      <p className="notice">Fixture context changed since this session began. Earlier results keep their original context. Review the current prerequisites and begin a new attempt where needed.</p>}
    {status && <p role="status">{status}</p>}

    {view === "Tests" && !entry && <>
      <h3>Manual test catalogue</h3>
      <label>Search tests<input type="search" value={filters.query} onChange={event => changeFilter("query", event.target.value)} /></label>
      <div className="qa-run-filters">
        <label>Feature<select value={filters.feature} onChange={event => changeFilter("feature", event.target.value)}>
          <option value="">All features</option>{[...new Set(catalogue.cases.map(item => item.feature))].sort().map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>Priority<select value={filters.priority} onChange={event => changeFilter("priority", event.target.value)}>
          <option value="">All priorities</option>{["P0", "P1", "P2"].map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>Runtime<select value={filters.runtime} onChange={event => changeFilter("runtime", event.target.value)}>
          <option value="">All runtimes</option><option value="mock">Mock</option><option value="simulated">Simulated</option><option value="outside">Outside DEVUI</option>
        </select></label>
        <label>Persona<select value={filters.persona} onChange={event => changeFilter("persona", event.target.value)}>
          <option value="">All personas</option>{[...new Set(catalogue.cases.flatMap(item => item.personaIds))].sort().map(value => <option key={value}>{value}</option>)}
        </select></label>
        <label>Case outcome<select value={filters.outcome} onChange={event => changeFilter("outcome", event.target.value)}>
          <option value="">All outcomes</option>{outcomes.map(value => <option key={value} value={value}>{outcomeLabel[value]}</option>)}
        </select></label>
      </div>
      <p role="status">{cases.length} matching cases</p>
      <ul>{cases.map(item => <li key={item.id}>
        <button type="button" className="secondary" onClick={() => show("Tests", item.id)}>{item.id} · {item.title}</button>
        <p>{item.feature} · {item.priority} · {item.runtime} · {outcomeLabel[lastAttempt(run, item.id)?.outcome ?? "not-run"]}</p>
      </li>)}</ul>
      {!cases.length && <p>Adjust the search or filters to find more cases.</p>}
    </>}

    {view === "Journeys" && !entry && <>
      <h3>User journey catalogue</h3>
      <label>Search journeys<input type="search" value={journeyQuery} onChange={event => setJourneyQuery(event.target.value)} /></label>
      <p role="status">{journeys.length} matching journeys</p>
      <ul>{journeys.map(item => <li key={item.id}>
        <button type="button" className="secondary" onClick={() => show("Journeys", item.id)}>{item.id} · {item.title}</button>
        <p>{item.runtime} · {item.status}</p>
      </li>)}</ul>
    </>}

    {entry && <>
      <button type="button" className="quiet" onClick={() => show(view)}>Back to catalogue</button>
      <h3>{entry.id} · {entry.title}</h3>
      <p>{entry.runtime} · {entry.status}{testCase && " · " + testCase.feature + " · " + testCase.priority}</p>
      <p>Required persona · {entry.personas}</p>
      {testCase && <p>Required workspace · {testCase.workspace}</p>}
      <Doc entry={entry} markdown={entry.scenario} />
      {!checking && checks && <p className="notice">{checks.message}</p>}
      <div role="group" aria-label="QA setup shortcuts" className="qa-run-actions">
        {(["Users", "Workspaces", "Scenarios"] as const).map(tab =>
          <button key={tab} className="quiet" type="button" onClick={() => openSetup(tab)}>{tab} tab</button>)}
      </div>
      {testCase && testCase.sections.map(section => <details key={section.title} open={section.title === "Preconditions" || undefined}>
        <summary>{section.title}</summary><Doc entry={entry} markdown={section.markdown} />
      </details>)}
      {journey && <>
        <Doc entry={entry} markdown={journey.objective} />
        <p>Related fixture profiles · {journey.profiles.join(", ")}</p>
        {([
          ["Participants", journey.participants], ["Starting state", journey.startingState], ["Expected final state", journey.finalState],
          ["Recovery", journey.recovery], ["Cleanup", journey.cleanup], ["Evidence", journey.evidence], ["Known limitations", journey.limitations]
        ] as const).map(([label, markdown]) => <details key={label} open={label === "Starting state" || undefined}>
          <summary>{label}</summary><Doc entry={entry} markdown={markdown} />
        </details>)}
        <p>Follow each documented stage with its specified actor and workspace. Use the application to make the handoff.</p>
        <div role="group" aria-label="Linked manual cases" className="qa-run-actions">
          {journey.cases.map(id => <button key={id} type="button" className="secondary" onClick={() => show("Tests", id)}>{id}</button>)}
        </div>
      </>}
      {caseStep && <section aria-label="Current case step">
        <h4>Step {stepIndex + 1} of {stepCount}</h4>
        <Doc entry={entry} markdown={caseStep.action} />
        <strong>Expected result</strong><Doc entry={entry} markdown={caseStep.expected} />
      </section>}
      {stage && <section aria-label="Current journey stage">
        <h4>{stage.title}</h4><Doc entry={entry} markdown={stage.markdown} />
        {stepIndex === stepCount - 1 && <><strong>Verify the final state</strong><Doc entry={entry} markdown={journey!.finalState} /></>}
      </section>}
      <div className="qa-run-actions">
        {stepCount > 1 && <>
          <button type="button" disabled={!stepIndex || busy} className="secondary" onClick={() => move(stepIndex - 1)}>{journey ? "Previous stage" : "Previous step"}</button>
          <button type="button" disabled={stepIndex + 1 >= stepCount || busy} className="secondary" onClick={() => move(stepIndex + 1)}>{journey ? "Next stage" : "Next step"}</button>
        </>}
        {selectedForRun && nextCase && <button type="button" className="secondary" onClick={() => show("Tests", nextCase)}>Next selected case</button>}
      </div>
      {run && !selectedForRun && <button type="button" disabled={actionsDisabled} onClick={() =>
        void update(() => selectEntry(run, journey ? "journeys" : "cases", entry.id, deps))}>Add {journey ? "journey" : "case"} to session</button>}
      {run && ctx && selectedForRun && key && <>
        <History run={run} entryKey={key} actor={ctx.actor} />
        {!precedingPass && <p>Pass earlier stages in their documented order and fixture context before passing this stage.</p>}
        <AttemptForm key={run.id + ":" + key + ":" + (run.attempts[key]?.length ?? 0)} last={lastAttempt(run, key)} context={ctx}
          full={(run.attempts[key]?.length ?? 0) >= maxAttempts} disabled={actionsDisabled}
          compatible={!!checks?.ready && precedingPass}
          stage={!!journey} onSave={input => { void update(current => recordAttempt(run, key, input, current.context, deps, journey?.stages.length)); }} />
      </>}
    </>}

    {view === "Results" && <>
      <h3>Manual QA results</h3>
      {!run || !counts ? <p>Start a session and add cases or journeys to review results.</p> : <>
        <p>Started <time dateTime={run.created}>{run.created}</time></p>
        <p><ContextLine context={run.initial} /></p>
        <p>Catalogue · <code>{run.catalogue}</code></p>
        <p>Selected cases · {counts.selected} · Pass {counts.pass} · Fail {counts.fail} · Blocked {counts.blocked} · Not run {counts["not-run"]}</p>
        <p>Recorded progress · {counts.recorded}/{counts.selected}</p>
        <label>Result outcome<select value={resultFilter} onChange={event => setResultFilter(event.target.value)}>
          <option value="">All outcomes</option>{outcomes.map(value => <option key={value} value={value}>{outcomeLabel[value]}</option>)}
        </select></label>
        <ul>{catalogue.cases.filter(item => run.cases.includes(item.id) && (!resultFilter ||
          (lastAttempt(run, item.id)?.outcome ?? "not-run") === resultFilter)).map(item => <li key={item.id}>
          <button type="button" className="secondary" onClick={() => show("Tests", item.id)}>{item.id} · {item.title}</button>
          <History run={run} entryKey={item.id} actor={ctx!.actor} />
        </li>)}</ul>
        {!run.cases.some(id => !resultFilter || (lastAttempt(run, id)?.outcome ?? "not-run") === resultFilter) && <p>No cases match this outcome.</p>}
        {run.journeys.length > 0 && <><h4>Journey progress</h4><ul>
          {catalogue.journeys.filter(item => run.journeys.includes(item.id)).map(item => {
            const progress = journeyProgress(run, item);
            return <li key={item.id}>
              <button type="button" className="secondary" onClick={() => show("Journeys", item.id)}>{item.id} · {item.title}</button>
              <p>{progress.recorded}/{item.stages.length} stages recorded · {progress.complete ? "All required stages manually passed" : "Incomplete"}</p>
            </li>;
          })}
        </ul></>}
        <p>Use synthetic observations only. Review downloads for sensitive information before sharing.</p>
        <button type="button" disabled={actionsDisabled} onClick={() => void checked(current => {
          downloadRunReport(run, formatRunReport(run, catalogue, provenance(current.context), deps.now()));
          return true;
        })}>Download Markdown report</button>
        <details><summary>End this local session</summary>
          <p>Download any evidence you want to keep. Ending the session discards the local results.</p>
          <button type="button" className="secondary" disabled={actionsDisabled} onClick={() => void update(() => undefined)}>Discard session</button>
        </details>
      </>}
    </>}
  </section>;
}

function AttemptForm({ last, context, full, disabled, compatible, stage, onSave }: {
  last: Attempt | undefined; context: RunContext; full: boolean; disabled: boolean; compatible: boolean; stage: boolean;
  onSave(input: { outcome: Recorded; notes: string; defect: string; reason: Attempt["reason"] }): void;
}) {
  const [intent, setIntent] = useState<Attempt["reason"]>();
  const [pin, setPin] = useState<RunContext>();
  const [outcome, setOutcome] = useState<Recorded>("pass");
  const [notes, setNotes] = useState("");
  const [defect, setDefect] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const current = pin && samePin(pin, context) && pin.workspaceSelection === context.workspaceSelection;
  const canCorrect = last && canCorrectAttempt(last, context);
  const reason = last ? intent : "initial";
  function open(next: Attempt["reason"]) {
    setIntent(next);
    setPin(context);
    setOutcome(next === "correction" && last ? last.outcome : compatible ? "pass" : "blocked");
    setNotes(next === "correction" ? last?.notes ?? "" : "");
    setDefect(next === "correction" ? last?.defect ?? "" : "");
    setConfirmed(false);
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (!disabled && current && reason && (outcome === "blocked" || compatible && confirmed))
      onSave({ outcome, notes, defect, reason });
  }
  if (full) return <p>This entry has {maxAttempts} attempts. Start a new session to record additional attempts.</p>;
  if (!reason || !pin || last && intent === "initial") return <div className="qa-run-actions">
    {!last && <button type="button" disabled={disabled} onClick={() => open("initial")}>Record outcome</button>}
    {last && <>
      {canCorrect && <button className="secondary" type="button" disabled={disabled} onClick={() => open("correction")}>Correct latest outcome</button>}
      <button type="button" disabled={disabled} onClick={() => open("rerun")}>Record rerun</button>
    </>}
  </div>;
  if (!current || reason === "correction" && !canCorrect) return <>
    <p role="status">Fixture, actor or workspace changed. Restart the outcome form with the current context.</p>
    <button type="button" disabled={disabled} onClick={() => open(last ? "rerun" : "initial")}>Restart outcome form</button>
  </>;
  return <form className="qa-run-form" onSubmit={save}>
    <p>Record only synthetic observations. An expected denial can pass when it matches the documented result.</p>
    <label>Manual outcome<select value={outcome} onChange={event => setOutcome(event.target.value as Recorded)}>
      <option value="pass" disabled={!compatible}>Pass</option><option value="fail" disabled={!compatible}>Fail</option><option value="blocked">Blocked</option>
    </select></label>
    <label>{outcome === "fail" ? "Failure reason" : outcome === "blocked" ? "Blocking reason" : "Observation"}
      <textarea required={outcome !== "pass"} value={notes} maxLength={maxNotes} rows={3} onChange={event => setNotes(event.target.value)} />
    </label>
    <label>Defect reference<input value={defect} pattern="(?:#[1-9][0-9]{0,9}|[A-Z][A-Z0-9]{1,11}\x2D[1-9][0-9]{0,9})" maxLength={24}
      placeholder="#123 or QA-123" onChange={event => setDefect(event.target.value)} /></label>
    {outcome !== "blocked" && <label className="qa-run-check"><input type="checkbox" checked={confirmed}
      onChange={event => setConfirmed(event.target.checked)} />
      {stage ? "I verified the documented stage prerequisites, actor, workspace and expected state." :
        "I verified the documented prerequisites and checked the actual result against the case."}</label>}
    <div className="qa-run-actions">
      <button type="submit" disabled={disabled || outcome !== "blocked" && (!compatible || !confirmed)}>Save outcome</button>
      <button type="button" className="quiet" onClick={() => { setPin(undefined); setIntent(undefined); }}>Cancel</button>
    </div>
  </form>;
}
