import { useState } from "react";
import { keyOf } from "./profile-editor";
import { samePin, useLatestCheck, type Configuration, type Definition, type ScoutHandoff } from "./builder-fields";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { TriggerScheduleDto, ScoutPolicyDto } from "@agentcontext/contracts";
import { lambdaScoutProfile, lambdaScoutSignals, lambdaSignal, validLambdaMonitoring, type LambdaMonitoring, type ScoutPolicy } from "@agentcontext/contracts/lambda-scout";
import { protectedReadAgeMs, useCurrentRead } from "./current-connector-read";
import { RunInspector } from "./run-inspector";
import { CaptureArtifact, useCaptureAttempts } from "./artifact-capture";
import { scheduleLabel, useCommand } from "./triggers";

type Props = { client: AgentContextApiClient; ws: string; mode: "mock" | "simulated" | "live"; trace(id: string): void; initial?: string | undefined; reportId?: string | undefined; handoff?: ScoutHandoff | undefined;
  organisationId: string; reviewedSchedules: Map<string, ScoutHandoff> };
type Row = Awaited<ReturnType<AgentContextApiClient["listTriggers"]>>[number];
type SchedulePin = Pick<Row, "id" | "version" | "generation">;
type Options = Awaited<ReturnType<AgentContextApiClient["getTriggerOptions"]>>;
type Binding = Options["choices"][number];
type Inspection = Awaited<ReturnType<AgentContextApiClient["inspectScout"]>>;
const binding = ({ agentProfileId, agentProfileVersionId, consentIds, selectionRevision }: Pick<Binding, "agentProfileId" | "agentProfileVersionId" | "consentIds" | "selectionRevision">) =>
  ({ agentProfileId, agentProfileVersionId, selectionRevision, consentIds });
const label = (b: Binding) => b.name + " · " + b.resource.split(":").at(-1) + " · " + b.resource.split(":")[3];
async function validateMonitoring(client: AgentContextApiClient, ws: string, request: Configuration, abort: AbortSignal, current: () => boolean) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(protectedReadAgeMs)]);
  const response = await client.validateAgentTemplate(ws, request, signal);
  if (signal.aborted || !current() || !response.scout || response.readiness.issues.length || !response.readiness.compositionValid ||
      response.generation !== request.generation || !samePin(response.template, request.template)) throw new Error("Review unavailable");
  return response.scout;
}
async function revalidateHandoff(client: AgentContextApiClient, ws: string, handoff: ScoutHandoff, abort: AbortSignal, current: () => boolean) {
  const { binding, monitoring, schedule, policy } = handoff.preview;
  const result = await validateMonitoring(client, ws, { template: handoff.template, generation: handoff.generation,
    inputs: { binding, monitoring, schedule, policy }, optionalSkills: [], optionalTools: [] }, abort, current);
  if (JSON.stringify(result) !== JSON.stringify(handoff.preview)) throw new Error("Reviewed monitoring configuration changed");
}
function BindingSelect({ title, choices, value, change }: { title: string; choices: Binding[]; value: string; change(s: string): void }) {
  return <label>{title}<select value={value} onChange={e => change(e.target.value)}>
    <option value="">Select a binding</option>{choices.map(b => <option key={JSON.stringify(b)} value={JSON.stringify(b)}>{label(b)}</option>)}
  </select></label>;
}
export function ScheduleForm({ client, ws, row, options, valid, saved, preview, fields, proceed, handoff }: Pick<Props,"client"|"ws"|"handoff"> & {
  row?: Row | undefined; options: Options; valid(): boolean; saved(pin?: SchedulePin): void; preview?: { id: string; version: number };
  fields?: Definition["inputs"]; proceed?(value: ScoutHandoff): void
}) {
  const seed = handoff?.preview;
  const match = seed && options.choices.find(b => b.resource === seed.target.resourceId && JSON.stringify(binding(b)) === JSON.stringify(seed.binding));
  const initialSchedule = seed?.schedule;
  const [key, select] = useState(match ? JSON.stringify(match) : ""), [signal, metric] = useState<LambdaMonitoring["signal"]>(seed?.monitoring.signal ?? "Duration");
  const [minutes, lookback] = useState(seed?.monitoring.lookbackMinutes ?? 15), [period, bucket] = useState<LambdaMonitoring["periodSeconds"]>(seed?.monitoring.periodSeconds ?? 60);
  const [kind, schedule] = useState(initialSchedule?.kind === "interval" ? String(initialSchedule.minutes) : initialSchedule?.kind ?? "15");
  const [time, at] = useState(initialSchedule?.kind === "calendar" ? initialSchedule.localTime : "09:00");
  const [zone, timezone] = useState(initialSchedule?.kind === "calendar" ? initialSchedule.timeZone : "UTC");
  const [instant, once] = useState(initialSchedule?.kind === "once" ? initialSchedule.at.slice(0,16) : "");
  const [threshold, setThreshold] = useState(String(seed?.policy.rule.threshold ?? 1));
  const [review, setReview] = useState<{ key: string; value: ScoutHandoff } | null>(null);
  const choices = options.choices.filter(b => b.agentProfileId === lambdaScoutProfile);
  const selected = choices.find(b => JSON.stringify(b) === key);
  if (key && !selected) select("");
  const cmd = useCommand(() => saved());
  const monitoring = { signal, lookbackMinutes: minutes, periodSeconds: period };
  const when = TriggerScheduleDto.safeParse(kind === "calendar" ? { kind, localTime: time, timeZone: zone } :
    kind === "once" ? { kind, at: instant + ":00.000Z" } : { kind: "interval", minutes: Number(kind) });
  const reviewKey = JSON.stringify([key, monitoring, when.data, threshold, options.generation]);
  const labelFor = (type: Definition["inputs"][number]["type"], fallback: string) => {
    const field = fields?.find(f => f.type === type);
    return field ? field.label + (field.required ? " (required)" : "") : fallback;
  };
  const live = useLatestCheck(() => valid() && !!selected);
  if (handoff && (options.generation !== handoff.generation || !match)) return <p role="alert">The reviewed binding is unavailable. Return to Agent Builder and review current consent.</p>;
  return <form className="stack card" onChange={() => setReview(null)} onSubmit={e => {
    e.preventDefault();
    if (!valid() || !selected || !when.success || !validLambdaMonitoring(monitoring)) return;
    const input = { ...binding(selected), schedule: when.data, monitoring };
    void cmd.submit(async abort => {
      if (preview) {
        const result = await validateMonitoring(client, ws, { generation: options.generation, template: preview,
          inputs: { binding: binding(selected), monitoring, schedule: when.data, policy: {
            metric: signal, unit: lambdaSignal(signal).unit, lookbackMinutes: minutes, baseline: null, minSamples: 1,
            rule: { id: "lambda-rule", kind: "threshold", comparator: "gt", threshold: Number(threshold) }
          } }, optionalSkills: [], optionalTools: [] }, abort, live);
        setReview({ key: reviewKey, value: { generation:options.generation, template: preview, preview:result } });
        return;
      }
      if (handoff) await revalidateHandoff(client, ws, handoff, abort, live);
      if (row) {
        await client.versionTrigger(ws, row.id, { input, expectedRevision: row.revision, generation: row.generation }, abort);
        if (!abort.aborted) saved({ id: row.id, version: row.version + 1, generation: row.generation });
      }
      else {
        const reviewed = handoff?.preview;
        const created = await client.createTrigger(ws, { input: reviewed ? { ...reviewed.binding, monitoring: reviewed.monitoring, schedule: reviewed.schedule } : input,
          generation: options.generation }, abort);
        if (!abort.aborted) saved(created);
      }
    });
  }}><h2>{preview ? "Review monitoring configuration" : row ? "Replace monitoring schedule" : "New monitoring schedule"}</h2>
    <fieldset className="stack" disabled={!!handoff || cmd.busy}><legend>Monitoring choices</legend>
    {(!fields || fields.some(f => f.type === "trigger-binding")) && <fieldset><legend>{labelFor("trigger-binding","Monitoring target")}</legend>
    <BindingSelect title="Scout background binding" choices={choices} value={key} change={select}/>
    {!choices.length && <p>Review an exact Lambda Scout consent in connector governance to enable scheduling.</p>}
    {selected && <details><summary>Binding details</summary><p>{selected.agentProfileVersionId} · Private selection {selected.selectionRevision} · Consent {selected.consentIds.join(", ")}</p></details>}</fieldset>}
    {(!fields || fields.some(f => f.type === "lambda-monitoring")) && <fieldset><legend>{labelFor("lambda-monitoring","Monitoring signal and window")}</legend>
    <div className="panel-grid"><label>Monitoring signal<select value={signal} onChange={e => metric(e.target.value as typeof signal)}>
      {lambdaScoutSignals.map(s => <option key={s} value={s}>{s} · {lambdaSignal(s).statistic} · {lambdaSignal(s).unit}</option>)}</select></label>
    <label>Lookback (minutes)<input type="number" required min="1" max="120" value={minutes} onChange={e => lookback(e.target.valueAsNumber)}/></label>
    <label>Period (seconds)<select value={period} onChange={e => bucket(Number(e.target.value) as typeof period)}>
      {[60,300,900].map(n => <option key={n}>{n}</option>)}</select></label>
    </div>{!validLambdaMonitoring(monitoring) && <p role="alert">Choose a lookback divisible by the period, with at most 24 periods.</p>}</fieldset>}
    {(!fields || fields.some(f => f.type === "trigger-schedule")) && <fieldset><legend>{labelFor("trigger-schedule","Schedule")}</legend>
    <label>Monitoring interval<select value={kind} onChange={e => schedule(e.target.value)}><option value="15">Every 15 minutes · UTC</option>
      <option value="60">Every hour · UTC</option><option value="calendar">Daily local time</option><option value="once">One time · UTC</option></select></label>
    {kind === "calendar" && <><label>Local time<input type="time" value={time} onChange={e => at(e.target.value)} required/></label>
      <label>IANA timezone<input value={zone} onChange={e => timezone(e.target.value)} required/></label></>}
    {kind === "once" && <label>Due at (UTC)<input type="datetime-local" value={instant} onChange={e => once(e.target.value)} required/></label>}
    </fieldset>}
    {(preview || handoff) && (!fields || fields.some(f => f.type === "scout-policy")) && <fieldset><legend>{labelFor("scout-policy","Monitoring rule")}</legend><label>Threshold ({lambdaSignal(signal).unit})<input type="number" step="any" required value={threshold} onChange={e => setThreshold(e.target.value)} /></label></fieldset>}
    </fieldset>
    {handoff && <p>The schedule needs its reviewed rule before monitoring can run. If an occurrence comes due first, the schedule blocks until you save the rule and resume it.</p>}
    {preview && review?.key === reviewKey && selected && <article className="card"><h3>Monitoring preview</h3>
      <p role="status">Validated monitoring target · {review.value.preview.target.resourceId} · {signal} · {review.value.preview.statistic} · {review.value.preview.policy.unit}</p>
      <p>{scheduleLabel(review.value.preview.schedule)} · Threshold above {review.value.preview.policy.rule.threshold} {review.value.preview.policy.unit}</p>
      <details><summary>Component versions</summary>{[review.value.preview.archetype, review.value.preview.graph, ...review.value.preview.tools].map(keyOf).join(" · ")}</details>
      {proceed && <button type="button" onClick={() => live() && proceed(review.value)}>Continue to Scout scheduling</button>}</article>}
    <button disabled={!selected || !when.success || cmd.busy || !validLambdaMonitoring(monitoring)}>{preview ? "Validate monitoring configuration" : row ? "Save replacement schedule" : "Create schedule"}</button>
    {cmd.error && <p role="alert">{cmd.error}</p>}</form>;
}

function RuleForm({ client, ws, row, options, valid, saved, reviewed }: Pick<Props,"client"|"ws"> & {
  reviewed?: ScoutHandoff | undefined; row: Extract<Row,{input: object}>; options: Options; valid(): boolean; saved(): void
}) {
  const initial = reviewed?.preview.policy;
  const [destination, select] = useState(""), [rule, setRule] = useState<ScoutPolicy["rule"]["kind"]>(initial?.rule.kind ?? "threshold");
  const [op, comparator] = useState<ScoutPolicy["rule"]["comparator"]>(initial?.rule.comparator ?? "gt"), [limit, threshold] = useState(String(initial?.rule.threshold ?? 400)), [base, baseline] = useState(String(initial?.baseline ?? ""));
  const m = row.input.monitoring!, unit = lambdaSignal(m.signal).unit;
  const source = options.choices.find(b => b.agentProfileId === row.input.agentProfileId && b.agentProfileVersionId === row.input.agentProfileVersionId &&
    b.selectionRevision === row.input.selectionRevision && b.consentIds.length === row.input.consentIds.length && b.consentIds.every(id => row.input.consentIds.includes(id)));
  const destinations = options.choices.filter(b => b.agentProfileId === "agent-lambda-investigator" && b.resource === source?.resource);
  const selected = destinations.find(b => JSON.stringify(b) === destination);
  if (destination && !selected) select("");
  const cmd = useCommand(saved);
  const current = useLatestCheck(() => valid() && !!source && options.generation === row.generation);
  if (reviewed && (reviewed.generation !== options.generation || source?.resource !== reviewed.preview.target.resourceId ||
      JSON.stringify(binding(row.input)) !== JSON.stringify(binding(reviewed.preview.binding)) ||
      JSON.stringify(row.input.schedule) !== JSON.stringify(reviewed.preview.schedule) ||
      JSON.stringify(m) !== JSON.stringify(reviewed.preview.monitoring))) {
    return <p role="alert">The reviewed schedule or binding is unavailable. Check current access or cancel this schedule.</p>;
  }
  return <form className="card stack" onSubmit={e => {
    e.preventDefault();
    if (!current() || (rule === "percentage-deviation" && Number(base) === 0)) return;
    const policy = ScoutPolicyDto.safeParse({ metric: m.signal, unit, lookbackMinutes: m.lookbackMinutes, minSamples: 1,
      rule: { id: "lambda-rule", kind: rule, comparator: op, threshold: Number(limit) }, baseline: rule === "threshold" ? null : Number(base) });
    if (policy.success) void cmd.submit(async signal => {
      if (reviewed) await revalidateHandoff(client, ws, reviewed, signal, current);
      await client.configureScout(ws, row.id, { generation: row.generation, triggerVersion: row.version, expectedVersion: row.scoutVersion ?? 0,
        policy: reviewed?.preview.policy ?? policy.data, ...(selected && { destination: binding(selected) }) }, signal);
    });
  }}><h3>Review monitoring rule</h3>
    {source && <p>{source.resource} · {m.signal} {lambdaSignal(m.signal).statistic} · {m.lookbackMinutes} minute lookback · {m.periodSeconds}s periods</p>}
    {reviewed && <p>{reviewed.template.id} v{reviewed.template.version} · {scheduleLabel(reviewed.preview.schedule)}. To change the reviewed rule, cancel this schedule and review a new configuration in Agent Builder.</p>}
    <fieldset className="panel-grid" disabled={!!reviewed || cmd.busy}><legend>Rule settings</legend>
    <label>Rule<select value={rule} onChange={e => setRule(e.target.value as typeof rule)}>
      <option value="threshold">Threshold</option><option value="absolute-deviation">Absolute deviation</option>
      <option value="percentage-deviation">Percentage deviation</option></select></label>
    {rule !== "threshold" && <label>Reviewed baseline ({unit})<input type="number" step="any" value={base} required onChange={e => baseline(e.target.value)}/></label>}
    <label>Comparison<select value={op} onChange={e => comparator(e.target.value as typeof op)}>{["gt","gte","lt","lte"].map(v => <option key={v}>{v}</option>)}</select></label>
    <label>Threshold ({rule === "percentage-deviation" ? "%" : unit})<input type="number" step="any" value={limit} required onChange={e => threshold(e.target.value)}/></label></fieldset>
    <BindingSelect title="Optional Insights background binding" choices={destinations} value={destination} change={select}/>
    {selected && <p>Investigate an opening anomaly using consent {selected.consentIds.join(", ")} · Private selection {selected.selectionRevision}</p>}
    <button disabled={cmd.busy || !source}>Save monitoring rule</button>{cmd.error && <p role="alert">{cmd.error}</p>}</form>;
}

function MonitoringState({ data, valid, attempts, ...props }: Props & {
  data: Inspection; valid(): boolean; attempts: ReturnType<typeof useCaptureAttempts>;
}) {
  const [run, inspect] = useState("");
  const permitted = data.readings.some(r => r.observation.executionId === run) || data.handoffs?.some(h => h.executionId === run);
  const page = useCurrentRead(["scout-execution", props.ws, data.definition.id, String(data.definition.version), run], !!run && !!permitted,
    signal => props.client.runEvents(props.ws, run, undefined, signal));
  const { latestAttempt: attempt, latestMeasurement: measure, latestAssessment: assessment } = data;
  const links = (id: string) => <><button className="quiet" onClick={() => valid() && inspect(id)}>Inspect execution</button>
    <button className="quiet" onClick={() => valid() && props.trace(id)}>View trace</button></>;
  return <div className="stack"><article className="card"><h2>Monitoring state</h2><p>Scout v{data.definition.version} · {data.status}</p>
    <p>{data.versions.at(-1)?.target.resourceId} · {data.versions.at(-1)?.target.region}</p>
    <p>{data.versions.at(-1)?.metric} · {data.versions.at(-1)?.rule.kind} {data.versions.at(-1)?.rule.comparator} {data.versions.at(-1)?.rule.threshold}</p>
    <p>Latest attempt · {attempt ? attempt.status + " · " + attempt.completedAt : "No attempts"}</p>
    <p>Latest assessment · {assessment ? assessment.verdict + " · " + assessment.reason : "Awaiting observation"}</p>
    <p>Last complete measurement · {measure ? measure.value + " " + measure.unit + " · " + measure.window.end : "Unavailable"}</p>
    <h3>Observation history</h3>{data.readings.length ? <table><thead><tr><th>Window (UTC)</th><th>Observation</th><th>Assessment</th><th>Execution</th></tr></thead>
      <tbody>{[...data.readings].reverse().map(({observation:o,assessment:a}) => <tr key={o.id}><td>{o.window.start} – {o.window.end}</td>
        <td>{o.value ?? "Unavailable"} {o.unit} · {o.samples} samples</td><td>{a.verdict} · {a.reason}</td><td>{links(o.executionId)}</td></tr>)}</tbody></table> : <p>No observations.</p>}</article>
    <article className="card"><h2>Anomaly episodes</h2>{!data.episodes.length && <p>No episodes.</p>}{data.episodes.map(ep => {
      const h = data.handoffs?.find(h => h.episodeId === ep.id), intent = data.intents.find(i => i.episodeId === ep.id);
      return <section key={ep.id}><h3>{ep.state === "open" ? "Open episode" : "Recovered episode"}</h3>
        <p>{ep.firstDetectedAt} · {ep.anomalousCount} anomalous observations</p>{intent && <p>Notification intent · {intent.status}</p>}
        <p>Lambda Insights · {h?.state ?? "unavailable"} {h?.executionStatus}</p>{h?.executionId && links(h.executionId)}</section>;
    })}</article>
    <article className="card"><h2>Operational summaries</h2>{data.reports?.map(r => <details key={r.id} open={props.reportId === r.id || undefined}><summary>
      {r.cadence === "daily" ? "Daily" : "Weekly"} · {r.interval.start.slice(0,10)} · {r.complete ? "Complete" : "Partial"}</summary>
      <p>{r.scheduled ? "Schedule receipt recorded · " : ""}{r.interval.start} – {r.interval.end} · UTC · {r.target.resourceId}</p>
      <p>{r.metric} · {r.unit} · {r.eligible} distinct {r.eligible === 1 ? "window" : "windows"} · {r.completeObservations} complete · {r.incompleteObservations} incomplete · {r.indeterminate} indeterminate</p>
      <p>{r.coveredMinutes} of {r.periodMinutes} minutes covered · Scheduled opportunities {r.scheduleHistoryComplete ? "" : "at least "}{r.expected} · Occurrences {r.actualOccurrences} · Retained observations {r.retainedObservations} · Missing {r.missing} · Skipped {r.skipped}</p>
      <p>Measured min {r.minimum ?? "unavailable"} · max {r.maximum ?? "unavailable"} · period total {r.total ?? "unavailable"}</p>
      <p>{r.opened} opened · {r.recovered} recovered · {r.ongoing} ongoing · {r.investigations.length} eligible investigations</p>
      {props.mode === "simulated" && <CaptureArtifact attempts={attempts} client={props.client} ws={props.ws} valid={valid} generation={data.definition.generation}
        source={{ kind: "lambda-scout-summary", scoutId: data.definition.id, triggerId: data.definition.triggerId,
          scoutVersion: data.definition.version, cadence: r.cadence, start: r.interval.start, end: r.interval.end }}/>}
      </details>)}</article>
    {permitted && page.data?.run.id === run && <RunInspector key={run} client={props.client} ws={props.ws} mode={props.mode} initial={page.data.run}/>}
  </div>;
}

export default function Scouts(props: Props) {
  const { client, ws } = props, [id, select] = useState(props.initial ?? ""), [replace, edit] = useState(false);
  const [lastPrepared, setLastPrepared] = useState("");
  const scope = (pin: SchedulePin) => JSON.stringify([props.organisationId, ws, pin.generation, pin.id, pin.version]);
  const attempts = useCaptureAttempts(client, ws, id);
  const list = useCurrentRead(["scout-triggers", ws], true, signal => client.listTriggers(ws,signal));
  const row = list.data?.find(r => r.id === id);
  const options = useCurrentRead(["scout-options", ws, id, String(row?.version), String(row?.generation)], true, signal => client.getTriggerOptions(ws, signal));
  const observed = useCurrentRead(["scout-state", ws, id, String(row?.generation), String(row?.version), String(row?.input && row.scoutVersion)],
    !!row?.input?.monitoring && !!row.scoutVersion, signal => client.inspectScout(ws, id, signal, "current"));
  const refresh = (created?: string) => { if (created) select(created); void list.refetch(); if (row?.input && row.scoutVersion) void observed.refetch(); };
  const command = useCommand(refresh);
  const valid = () => list.isCurrent() && options.isCurrent();
  const reviewed = row?.input && !row.scoutConfigured ? props.reviewedSchedules.get(scope(row)) : undefined;
  const incomplete = row?.input?.monitoring && !row.scoutConfigured && !["cancelled","completed"].includes(row.status);
  const needsNewReview = incomplete && !reviewed && scope(row) !== lastPrepared;
  const ruleForm = row?.input?.monitoring && options.data && !needsNewReview && ["active","paused","blocked"].includes(row.status)
    ? <RuleForm key={scope(row) + "/" + row.scoutVersion} client={client} ws={ws} row={row} options={options.data} reviewed={reviewed}
        valid={() => valid() && (!row.scoutConfigured || observed.isCurrent())} saved={refresh}/>
    : null;
  return <section className="stack"><h1>Lambda Scouts</h1>
    {props.mode === "mock" && <p className="notice">Browser mock · Native Lambda monitoring evidence is unavailable.</p>}
    <section className="card"><h2>Monitoring schedules</h2><select aria-label="Monitoring schedule" value={id} onChange={e => { select(e.target.value); edit(false); }}>
      <option value="">New schedule</option>{list.data?.filter(r => r.input === null || r.input.monitoring).map(r => <option key={r.id} value={r.id}>
      {r.input ? r.input.monitoring?.signal + " · " + scheduleLabel(r.input.schedule) : "Access withdrawn"} · {r.id}
      {r.input?.monitoring && !r.scoutConfigured && !["cancelled","completed"].includes(r.status) && " · Needs monitoring rule"}</option>)}</select>
    {row && <><p>Trigger v{row.version} · {row.status} {row.reason}</p>{row.input && <p>{row.input.agentProfileVersionId} · {row.nextDue ?? "No next occurrence"}</p>}
      {incomplete && <p role="status">Monitoring incomplete. {needsNewReview
        ? "The original review is unavailable. Review a replacement schedule and its rule, or cancel this schedule."
        : "Save a reviewed rule to allow monitoring, or cancel this schedule."}
        {row.status !== "active" && " After saving, resume the schedule to enable future occurrences."}</p>}
      {(["pause","resume","cancel"] as const).filter(a => a === "pause" ? row.status === "active" : a === "resume" ?
        !!row.input && !incomplete && ["paused","blocked"].includes(row.status) : !["cancelled","completed"].includes(row.status)).map(action =>
        <button className="quiet" key={action} disabled={command.busy} onClick={() => list.isCurrent() && void command.submit(signal =>
          client.changeTriggerLifecycle(ws,id,{ action, expectedRevision:row.revision, generation:row.generation },signal))}>{action}</button>)}
      {!reviewed && !["completed","cancelled"].includes(row.status) && <button className="quiet" onClick={() => list.isCurrent() && edit(!replace)}>Review replacement schedule</button>}</>}
    {command.error && <p role="alert">{command.error}</p>}</section>
    {(!id || (row && replace)) && (!props.handoff || options.data) && <ScheduleForm key={id + "/" + row?.version} client={client} ws={ws} row={row}
      options={options.data ?? {generation:0,choices:[]}} valid={valid} handoff={!id && !lastPrepared ? props.handoff : undefined}
      saved={pin => {
        if (pin) {
          if (!id && !lastPrepared && props.handoff) props.reviewedSchedules.set(scope(pin), props.handoff);
          setLastPrepared(scope(pin)); edit(false);
        }
        refresh(pin?.id);
      }}/>}
    {ruleForm && (row?.input && row.scoutConfigured
      ? <details key={"rule/" + id + "/" + row.scoutVersion}><summary>Review replacement monitoring rule</summary>{ruleForm}</details> : ruleForm)}
    {observed.data && row?.input?.monitoring && observed.data.definition.version === row.scoutVersion &&
      <MonitoringState key={id + "/" + row.scoutVersion} {...props} attempts={attempts} data={observed.data} valid={() => list.isCurrent() && observed.isCurrent()}/>}
    {(list.error || options.error || (row?.input && row.scoutVersion && observed.error)) ? <p role="status">Current Scout access unavailable.</p> : null}
  </section>;
}
