import type { AgentContextApiClient } from "@agentcontext/api-client";
import { useState } from "react";
import { useCurrentRead } from "./current-connector-read";
import { ErrorMessage } from "./ui";

type Client = AgentContextApiClient;
type Library = Awaited<ReturnType<Client["resourceLibrary"]>>;
type Group = Library["groups"][number];
type Choice = Library["choices"][number];
type Props = { client: Client; ws: string };
const keyOf = (r: Choice) => JSON.stringify([r.member.connectorId, r.member.providerResourceId, r.member.kind, r.member.region]);
const label = (r: Choice) => [r.connectorName, r.member.kind, r.member.providerResourceId, r.member.region].filter(Boolean).join(" · ");
export function GroupPicker({ client, ws, compatible, apply, multiple = false, limit = Infinity }: Props & {
  compatible(r: Choice): boolean; apply(rows: Choice[]): void; multiple?: boolean; limit?: number
}) {
  const [id, setId] = useState("");
  const [open, setOpen] = useState(false);
  const query = useCurrentRead(["group-picker", ws], open, signal => client.resourceLibrary(ws,signal));
  const active = query.data?.groups.filter(g => g.status === "active");
  const group = active?.find(g => g.id === id);
  const rows = group?.members.filter(compatible) ?? [];
  return <details onToggle={e => setOpen(e.currentTarget.open)}><summary>Choose from a Resource Group</summary>
    <ErrorMessage error={query.error}/>
    {open && active && <><label>Resource Group<select value={group?.id ?? ""} onChange={e => setId(e.target.value)}>
      <option value="">Choose a group</option>{active.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
      {group && <>{rows.length ? <ul>{rows.map(r => <li key={keyOf(r)}>{label(r)} {!multiple &&
        <button type="button" onClick={() => { if (query.isCurrent()) apply([r]); }}>Use this resource</button>}</li>)}</ul> :
        <p>No eligible members match this configuration.</p>}
        {multiple && rows.length > limit && <p>This template accepts up to {limit} functions. Select individual functions below.</p>}
        {multiple && rows.length > 0 && rows.length <= limit && <button type="button" onClick={() => { if (query.isCurrent()) apply(rows); }}>Use these functions</button>}</>}</>}
  </details>;
}
export function ResourceGroupsPanel(props: Props) {
  const [open,setOpen] = useState(false);
  return <section><button type="button" aria-expanded={open} className="secondary" onClick={() => setOpen(!open)}>Resource Groups</button>
    {open && <GroupLibrary {...props}/>}</section>;
}
function GroupLibrary({client,ws}: Props) {
  const query = useCurrentRead(["resource-library",ws],true,signal => client.resourceLibrary(ws,signal));
  const [id,setId] = useState<string | null>(null);
  const library = query.data;
  const group = library?.groups.find(g => g.id === id);
  return <section className="card stack"><h3>Resource Group library</h3><p>Resource Groups organise resources. They do not grant access.</p>
    <ErrorMessage error={query.error}/>
    {library && <><ul>{library.groups.map(g => <li key={g.id}><button type="button" className="quiet" onClick={() => setId(g.id)}>{g.name}</button>
      {" · "}{g.status} · {g.members.length} eligible</li>)}</ul>
      {library.canManage && <button type="button" onClick={() => setId("")}>New Resource Group</button>}
      {(id === "" || group) && <GroupEditor key={JSON.stringify([ws,library.generation,id,group?.revision])} client={client} ws={ws} library={library}
        group={group} current={query.isCurrent} saved={async () => { await query.refetch(); setId(selected => selected === id ? null : selected); }}/>}</>}
  </section>;
}
function GroupEditor({ client, ws, library, group, current, saved }: Props & { library: Library; group: Group | undefined; current(): boolean; saved(): Promise<void> }) {
  const [name,setName] = useState(group?.name ?? ""), [description,setDescription] = useState(group?.description ?? "");
  const [selected,setSelected] = useState(() => new Set(group?.members.map(keyOf)));
  const [provider,setProvider] = useState(""), [discard,setDiscard] = useState(false);
  const [busy,setBusy] = useState(false), [error,setError] = useState<unknown>(null);
  const editable = library.canManage && group?.status !== "archived";
  const members = library.choices.filter(r => selected.has(keyOf(r))).map(r => r.member);
  async function save(archive = false) {
    if (!current() || busy) return;
    setBusy(true); setError(null);
    try {
      const generation = library.generation;
      await client.changeResourceGroup(ws, group ? archive ? { operation: "archive", groupId: group.id, expectedRevision: group.revision, generation } :
        { operation: "edit", groupId: group.id, expectedRevision: group.revision, name, description, generation, discardUnavailable: discard,
          add: library.choices.filter(r => selected.has(keyOf(r)) && !group.members.some(m => keyOf(m) === keyOf(r))).map(r => r.member),
          remove: group.members.filter(r => !selected.has(keyOf(r))).map(r => r.member) } : { operation: "create", generation, name, description, members });
      await saved();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return <section className="stack"><h4>{group ? group.name : "Create Resource Group"}</h4>
    {group && <><p>Revision {group.revision} · {group.status}</p><p>{group.description}</p><ul>{group.members.map(m => <li key={keyOf(m)}>{label(m)}</li>)}</ul></>}
    {editable && <form className="stack" onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>Group name<input required maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>
      <label>Group description<textarea maxLength={1000} value={description} onChange={e => setDescription(e.target.value)}/></label>
      <label>Filter by provider<select value={provider} onChange={e => setProvider(e.target.value)}><option value="">All providers</option>
        {[...new Set(library.choices.map(r => r.member.provider))].map(p => <option key={p}>{p}</option>)}</select></label>
      <fieldset><legend>Eligible resources</legend>{library.choices.filter(r => !provider || provider === r.member.provider).map(r =>
        <label className="check" key={keyOf(r)}><input type="checkbox" checked={selected.has(keyOf(r))} onChange={e => {
          const next = new Set(selected); if (e.target.checked) next.add(keyOf(r)); else next.delete(keyOf(r)); setSelected(next);
        }}/>{label(r)}</label>)}</fieldset>
      {group && <label className="check"><input type="checkbox" checked={discard} onChange={e => setDiscard(e.target.checked)}/>Also remove unavailable references</label>}
      <div className="actions"><button disabled={busy}>Save group</button>{group && <button type="button" disabled={busy} className="secondary"
        onClick={() => void save(true)}>Archive group</button>}</div>
    </form>}<ErrorMessage error={error}/></section>;
}
