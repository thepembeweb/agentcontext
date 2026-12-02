import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { AgentContextApiError } from "@agentcontext/api-client";
import { TriggerScheduleDto } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { ErrorMessage } from "./ui";

type Props = { client: AgentContextApiClient; ws: string; openRun(id: string): void };
type Options = Awaited<ReturnType<AgentContextApiClient["getTriggerOptions"]>>;
type Trigger = Awaited<ReturnType<AgentContextApiClient["createTrigger"]>>;
type Receipt = Awaited<ReturnType<AgentContextApiClient["listTriggers"]>>[number];
type Schedule = Trigger["input"]["schedule"];
export const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export function scheduleLabel(s: Schedule) {
  if (s.kind === "webhook") return "Authenticated webhook";
  if (s.kind === "once") return "Once · " + s.at;
  if (s.kind === "interval") return "Every " + s.minutes + " minutes · UTC";
  const repeat = s.weekday === "weekdays" ? "Weekdays" : s.weekday === undefined ? "Daily" : weekdays[s.weekday];
  return repeat + " at " + s.localTime + " · " + s.timeZone;
}
export function useCommand(completed: () => void, unavailable = "Request declined. Refresh the current trigger and consent.") {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  async function submit(operation: (signal: AbortSignal) => Promise<unknown>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller; setBusy(true); setError("");
    try { await operation(controller.signal); }
    catch (err) {
      if (!controller.signal.aborted) setError(err instanceof AgentContextApiError && err.details.code === "CONFLICT"
        ? err.details.message : unavailable);
    }
    finally {
      if (!controller.signal.aborted) { active.current = null; setBusy(false); completed(); }
    }
  }
  return { submit, busy, error };
}
type EditorProps = Pick<Props, "client" | "ws"> & { options: Options | undefined; current(): boolean; saved(): void; row?: Receipt };
function Composer({ client, ws, options, current, saved, row }: EditorProps) {
  const [choice, setChoice] = useState(""), [kind, setKind] = useState("15"), [at, setAt] = useState("");
  const [zone, setZone] = useState("UTC"), [local, setLocal] = useState("09:00"), [weekday, setWeekday] = useState("");
  const [question, setQuestion] = useState("");
  const cmd = useCommand(saved);
  const choices = options?.choices.filter(b => b.agentProfileId !== "agent-lambda-scout");
  const selected = choices?.find(binding => JSON.stringify(binding) === choice);
  if (choice && !selected) setChoice("");
  if (!options || !choices?.length) return <p className="notice">{row ? "A new configuration" : "Creation"} requires current background consent for a Lambda Insights profile and an exact AWS resource.</p>;
  const schedule = TriggerScheduleDto.safeParse(kind === "webhook" ? { kind } : kind === "once" ?
    { kind, at: at && at + ":00.000Z" } : kind === "calendar" ? { kind, timeZone: zone, localTime: local, ...(weekday && { weekday: Number(weekday) }) } :
    { kind: "interval", minutes: Number(kind) });
  return <form className="card stack" onSubmit={e => {
    e.preventDefault();
    if (!selected || !schedule.success || !current() || (row && row.generation !== options.generation)) return;
    const { agentProfileId, agentProfileVersionId, selectionRevision, consentIds } = selected;
    const input = { agentProfileId, agentProfileVersionId, selectionRevision, consentIds, investigation: { question }, schedule: schedule.data };
    void cmd.submit(async signal => {
      if (row) await client.versionTrigger(ws, row.id, { expectedRevision: row.revision, generation: row.generation, input }, signal);
      else await client.createTrigger(ws, { generation: options.generation, input }, signal);
      if (!signal.aborted) { setQuestion(""); setChoice(""); }
    });
  }}>
    <h2>{row ? "New configuration" : "Create trigger"}</h2>
    <label>Background binding<select value={choice} onChange={e => setChoice(e.target.value)} required>
      <option value="">Select an authorised profile and resource</option>
      {choices.map(row => <option key={JSON.stringify(row)} value={JSON.stringify(row)}>
        {row.name} · {row.agentProfileVersionId} · {row.resource}</option>)}</select></label>
    {selected && <p>Private selection {selected.selectionRevision} · Consent {selected.consentIds.join(", ")}</p>}
    <label>Investigation question<input required maxLength={1200} value={question} onChange={e => setQuestion(e.target.value)} /></label>
    <label>Schedule<select value={kind} onChange={e => setKind(e.target.value)}>
      <option value="15">Every 15 minutes</option><option value="60">Every hour</option><option value="calendar">Calendar schedule</option>
      <option value="once">One time</option><option value="webhook">Authenticated webhook</option></select></label>
    {kind === "once" && <label>Run at (UTC)<input type="datetime-local" value={at} onChange={e => setAt(e.target.value)} required /></label>}
    {kind === "calendar" && <div className="panel-grid"><label>IANA timezone<input required value={zone} onChange={e => setZone(e.target.value)} /></label>
      <label>Local time<input required type="time" value={local} onChange={e => setLocal(e.target.value)} /></label>
      <label>Repeat<select value={weekday} onChange={e => setWeekday(e.target.value)}><option value="">Daily</option>
        {weekdays.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></label></div>}
    <button disabled={cmd.busy || !selected || !question.trim() || !schedule.success}>{row ? "Save configuration version" : "Create trigger"}</button>
    {cmd.error && <p role="alert">{cmd.error}</p>}
  </form>;
}
function Detail({ client, ws, row, current, saved, openRun, options, optionsCurrent }: Props & {
  row: Receipt; current(): boolean; saved(): void; options: Options | undefined; optionsCurrent(): boolean
}) {
  const [eventId, setEvent] = useState("");
  const [editing, setEditing] = useState(false);
  const history = useCurrentRead(["trigger-history", ws, row.id, String(row.revision), String(!!row.input)], !!row.input, s => client.listTriggerOccurrences(ws, row.id, s));
  const cmd = useCommand(saved);
  const expected = { expectedRevision: row.revision, generation: row.generation };
  function change(action: "pause" | "resume" | "cancel") {
    if (current()) void cmd.submit(s => client.changeTriggerLifecycle(ws, row.id, { ...expected, action }, s));
  }
  return <article className="card stack">
    <h2>{row.input?.investigation?.question ?? row.id}</h2>
    <p>{row.input?.agentProfileVersionId ?? "Access withdrawn"} · Configuration {row.version} · {row.status}</p>
    {row.input && <p>{scheduleLabel(row.input.schedule)}</p>}
    <div className="actions">{row.status === "active" && <button disabled={cmd.busy} onClick={() => change("pause")}>Pause</button>}
      {row.input && ["blocked", "paused"].includes(row.status) && <button disabled={cmd.busy} onClick={() => change("resume")}>Resume</button>}
      {row.status !== "completed" && row.status !== "cancelled" && <button className="quiet" disabled={cmd.busy} onClick={() => change("cancel")}>Cancel trigger</button>}</div>
    {row.reason && <p>{row.reason}</p>}
    {["blocked", "paused"].includes(row.status) && (editing
      ? <Composer key={row.version} client={client} ws={ws} row={row} options={options} current={() => current() && optionsCurrent()} saved={saved}/>
      : <button onClick={() => current() && setEditing(true)}>Review new configuration</button>)}
    {row.input?.schedule.kind === "webhook" && row.status === "active" && <form className="stack" onSubmit={e => {
      e.preventDefault();
      if (current()) void cmd.submit(s => client.simulateTriggerWebhook(ws, row.id,
        { triggerId: row.id, version: row.version, generation: row.generation, eventId }, s));
    }}><label>Simulated event ID<input required maxLength={128} pattern="[A-Za-z0-9_\-]+" value={eventId} onChange={e => setEvent(e.target.value)} /></label>
      <button disabled={cmd.busy || !eventId}>Submit webhook event</button></form>}
    {cmd.error && <p role="alert">{cmd.error}</p>}
    {row.input && <><h3>Occurrence history</h3><ErrorMessage error={history.error}/>
    {history.data?.length === 0 && <p>No occurrences yet.</p>}
    {history.data?.slice().reverse().map(o => <div key={o.id}><strong>{o.status}</strong> · {o.dueAt} · {o.id}
      {o.reason && <span> · {o.reason}</span>} {o.executionId && <button className="quiet" onClick={() => {
        if (history.isCurrent() && current()) openRun(o.executionId!);
      }}>View execution {o.executionId}</button>}</div>)}</>}
  </article>;
}
export default function Triggers(props: Props) {
  const { ws, client } = props;
  const [selected, select] = useState("");
  const list = useCurrentRead(["triggers", ws], true, signal => client.listTriggers(ws, signal));
  const row = list.data?.find(t => t.id === selected);
  const options = useCurrentRead(["trigger-options", ws, selected, String(row?.input != null)], true, signal => client.getTriggerOptions(ws, signal));
  const refresh = () => { void list.refetch(); void options.refetch(); };
  return <section className="stack"><h1>Triggers</h1>
    <ErrorMessage error={list.error || options.error}/>
    {list.data && <section className="card"><h2>Your triggers</h2>
      {!list.data.length ? <p>No eligible triggers in this workspace.</p> : <table><thead><tr><th>Trigger</th><th>Profile version</th>
        <th>Status</th><th>Next due (UTC)</th><th>Last occurrence (UTC)</th></tr></thead>
        <tbody>{list.data.map(t => t.input === null ? <tr key={t.id}><td><button className="quiet" onClick={() => list.isCurrent() && select(t.id)}>{t.id}</button></td><td>Access withdrawn</td><td>{t.status}</td><td>—</td><td>—</td></tr> :
          <tr key={t.id}><td><button className="quiet" onClick={() => list.isCurrent() && select(t.id)}>{scheduleLabel(t.input.schedule)}</button></td>
          <td>{t.input.agentProfileVersionId}</td><td>{t.status}</td><td>{t.nextDue ?? "—"}</td><td>{t.lastOccurrence ?? "—"}</td></tr>)}</tbody></table>}</section>}
    {row && <Detail key={row.id} {...props} row={row} current={list.isCurrent} saved={refresh} options={options.data} optionsCurrent={options.isCurrent}/>}
    <Composer client={client} ws={ws} options={options.data} current={options.isCurrent} saved={refresh}/>
  </section>;
}
