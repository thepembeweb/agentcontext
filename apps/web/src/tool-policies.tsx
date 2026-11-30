import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { ToolPolicyInputDto } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { Dialog, ErrorMessage } from "./ui";

type Client = AgentContextApiClient;
type Props = { client: Client; ws: string };
type Policy = Awaited<ReturnType<Client["listToolPolicies"]>>[number];
type Input = Parameters<Client["createToolPolicy"]>[1];
type Scope = Input["scope"];
type Selection = { kind: "create" } | { kind: "edit" | "retire"; id: string; revision: number };

async function loadPolicies({ client, ws }: Props, signal: AbortSignal) {
  const [details, summaries] = await Promise.all([client.listToolPolicies(ws, signal), client.listToolPolicyLifecycle(ws, signal)]);
  return summaries.map(summary => {
    const policy = details.find(p => p.id === summary.id && p.revision === summary.revision);
    return { summary, policy: summary.selectorsAvailable ? policy : undefined };
  });
}

function policyInput(p: Policy): Input {
  const { name, subject, scope, tool, agentProfileId, effect, status, expiresAt, approval } = p;
  return { name, subject, scope, tool, agentProfileId, effect, status, expiresAt, ...(approval && { approval }) };
}

export default function ToolPolicies({ client, ws }: Props) {
  const [effect, filter] = useState("");
  const [search, setSearch] = useState("");
  const [selection, select] = useState<Selection | null>(null);
  const [message, notify] = useState("");
  const [reviewNotice, setReviewNotice] = useState("");
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const action = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => action.current?.abort(), []);
  const list = useCurrentRead(["tool-policies", ws, String(revision)], !busy, signal => loadPolicies({ client, ws }, signal));
  const selected = selection && selection.kind !== "create" ? list.data?.find(r => r.summary.id === selection.id) : undefined;
  const current = selection?.kind === "create" || (!!selected && selected.summary.revision === selection?.revision);
  useLayoutEffect(() => {
    if (!list.data || !selection || selection.kind === "create") return;
    if (!current || (selection.kind === "edit" && !selected?.policy)) {
      select(null);
      setReviewNotice("This policy changed or its selectors are unavailable. Reopen its current revision to continue.");
    }
  }, [list.data, selection, current, selected]);
  function open(next: Selection) {
    if (!list.isCurrent()) return;
    setReviewNotice("");
    select(next);
  }
  async function mutate(save: (signal: AbortSignal) => Promise<unknown>) {
    if (action.current || !list.isCurrent()) return;
    const request = new AbortController();
    action.current = request;
    setBusy(true); select(null); notify("");
    try { await save(request.signal); if (!request.signal.aborted) notify("Policy change saved."); }
    catch { if (!request.signal.aborted) notify("Could not save this revision. Review the refreshed policies before trying again."); }
    finally {
      if (!request.signal.aborted) { action.current = null; reload(r => r + 1); setBusy(false); }
    }
  }
  const shown = list.data?.filter(({ summary, policy }) => (!effect || summary.effect === effect) &&
    (policy?.name ?? summary.id).toLowerCase().includes(search.trim().toLowerCase()));
  return <section><div className="page-heading"><div><h2>Tool Policies</h2>
    <p>Deny takes precedence over approval required, then allow. The gateway checks current workspace and resource access on every operation.</p></div>
    <button disabled={!list.data} onClick={() => { open({ kind: "create" }); notify(""); }}>Create policy</button></div>
    <div className="inline-form"><label>Find policy<input value={search} onChange={e => setSearch(e.target.value)}/></label>
      <label>Filter by effect<select value={effect} onChange={e => filter(e.target.value)}><option value="">All effects</option>
        {ToolPolicyInputDto.innerType().shape.effect.options.map(v => <option key={v}>{v}</option>)}</select></label></div>
    {list.isLoading && <p>Loading policies…</p>}<ErrorMessage error={list.error}/>{message && <p role="status">{message}</p>}
    {reviewNotice && <p role="alert">{reviewNotice}</p>}
    {shown && (shown.length ? <div className="table-wrap"><table><thead><tr>
      <th>Policy</th><th>Effect</th><th>Status</th><th>Revision</th><th>Actions</th></tr></thead><tbody>
      {shown.map(({ summary: s, policy: p }) => <tr key={s.id}><td>{p ? <><strong>{p.name}</strong><small>{describeTool(p.tool)} · {describeScope(p.scope)}</small></> :
        <><strong>{s.id}</strong><small>Protected selectors unavailable</small></>}</td>
        <td>{s.effect}</td><td>{s.status}{p?.expiresAt && <small>Expires {p.expiresAt}</small>}</td><td>{s.revision}</td>
        <td><div className="actions">{p && <><button className="quiet" onClick={() => open({ kind: "edit", id: s.id, revision: s.revision })}>Edit</button>
          <button className="quiet" onClick={() => void mutate(signal => client.updateToolPolicy(ws, s.id, { expectedRevision: s.revision,
            policy: { ...policyInput(p), status: s.status === "active" ? "disabled" : "active" } }, signal))}>{s.status === "active" ? "Disable" : "Enable"}</button></>}
          <button className="quiet" onClick={() => open({ kind: "retire", id: s.id, revision: s.revision })}>Retire</button></div></td></tr>)}
    </tbody></table></div> : <p>No matching policies.</p>)}
    {list.data && current && selection?.kind === "retire" &&
      <Dialog title="Retire policy" onClose={() => select(null)}><p>Retire {selected?.policy?.name ?? selection.id} at revision {selection.revision}?</p>
        <button onClick={() => void mutate(signal => client.retireToolPolicy(ws, selection.id, selection.revision, signal))}>Confirm retirement</button></Dialog>}
    {selection && selection.kind !== "retire" &&
      <Dialog title={selection.kind === "create" ? "Create tool policy" : "Edit tool policy"} onClose={() => select(null)}>
        <PolicyEditor key={selection.kind === "create" ? "create" : selection.id + "/" + selection.revision}
          client={client} ws={ws} visible={!!list.data && current && (selection.kind === "create" || !!selected?.policy)}
          policy={selected?.policy} save={input => void mutate(signal => selection.kind === "create" ? client.createToolPolicy(ws, input, signal) :
            client.updateToolPolicy(ws, selection.id, { expectedRevision: selection.revision, policy: input }, signal))}/></Dialog>}
  </section>;
}

function describeTool(t: Input["tool"]) {
  return t.kind === "exact" ? t.id + "@" + t.version : t.id + " · all versions";
}
function describeScope(s: Scope) {
  switch (s.kind) {
    case "any": return "Any eligible resource";
    case "connector": return s.connectorId + " · entire connector";
    case "jira-project": return [s.connectorId, s.projectKey, s.capability].join(" · ");
    case "resource": return [s.connectorId, s.resourceId, s.region, s.capability].join(" · ");
  }
}
async function loadOptions({ client, ws }: Props, signal: AbortSignal) {
  const [catalog, profiles, members, aws, jira] = await Promise.all([client.getAgentCatalog(ws, signal), client.listAgents(ws, signal),
    client.listMembers(ws, signal), client.discoverAwsConnectors(ws, signal), client.listJiraPolicyScopes(ws, signal)]);
  return { tools: catalog.tools.filter(t => t.registered).map(t => t.definition), profiles: profiles.map(({ id, name }) => ({ id, name })),
    members: members.filter(m => m.user.status === "active" && m.membership.status === "active").map(m => ({ id: m.user.id, name: m.user.displayName })), aws, jira };
}
type Options = Awaited<ReturnType<typeof loadOptions>>;
type EditorProps = { policy: Policy | undefined; visible: boolean; save: (input: Input) => void };

const anyScopeKey = JSON.stringify({ kind: "any" });
function scopeOptions(tool: Input["tool"], options: Options): Scope[] {
  const scopes: Scope[] = [{ kind: "any" }];
  const versions = options.tools.filter(t => t.id === tool.id && (tool.kind === "family" || t.version === tool.version));
  if (!versions.length) return scopes;
  if (versions.every(t => t.connectorRequirement?.providerId === "jira")) {
    for (const id of new Set(options.jira.map(s => s.connectorId))) scopes.push({ kind: "connector", connectorId: id });
    return [...scopes, ...options.jira];
  }
  if (!versions.every(t => t.connectorRequirement?.providerId === "aws")) return scopes;
  for (const c of options.aws) {
    if (versions.some(t => c.resources.some(r => t.connectorRequirement!.capabilities.every(cap => r.capabilities.some(v => v === cap)))))
      scopes.push({ kind: "connector", connectorId: c.id });
    for (const r of c.resources) for (const capability of r.capabilities) {
      if (versions.every(t => t.connectorRequirement!.capabilities.includes(capability)))
        scopes.push({ kind: "resource", connectorId: c.id, resourceId: r.providerResourceId, region: r.region, capability });
    }
  }
  return scopes;
}

function PolicyEditor({ client, ws, policy, save, visible }: Props & EditorProps) {
  const inventory = useCurrentRead(["policy-options", ws], visible, signal => loadOptions({ client, ws }, signal));
  const options = inventory.data;
  const shape = ToolPolicyInputDto.innerType().shape;
  const roles = shape.approval.unwrap().shape.minimumRole.options;
  const subjects: { label: string; value: Input["subject"] }[] = [
    { label: "All members", value: { kind: "members" } },
    ...roles.map(role => ({ label: "Role · " + role, value: { kind: "role" as const, role } })),
    ...(options?.members ?? []).map(m => ({ label: m.name, value: { kind: "user" as const, userId: m.id } }))];
  const definitions = options?.tools ?? [];
  const tools: Input["tool"][] = [...definitions.map(t => ({ kind: "exact" as const, id: t.id, version: t.version })),
    ...Array.from(new Set(definitions.map(t => t.id)), id => ({ kind: "family" as const, id }))];
  const [name, setName] = useState(policy?.name ?? "");
  const [subjectKey, setSubject] = useState(JSON.stringify(policy?.subject ?? { kind: "members" }));
  const [toolKey, setTool] = useState(policy && describeTool(policy.tool) || "");
  const [scopeKey, setScope] = useState(policy ? JSON.stringify(policy.scope) : anyScopeKey);
  // null is an explicit all-profiles choice. undefined requires a new choice.
  const [profile, setProfile] = useState<string | null | undefined>(policy?.agentProfileId ?? null);
  const [effect, setEffect] = useState<Input["effect"]>(policy?.effect ?? "deny");
  const [status, setStatus] = useState<Input["status"]>(policy?.status ?? "active");
  const [expiry, setExpiry] = useState(policy?.expiresAt?.replace(/Z$/, "") ?? "");
  const [custom, configure] = useState(!!policy?.approval);
  const [role, setRole] = useState<NonNullable<Input["approval"]>["minimumRole"]>(policy?.approval?.minimumRole ?? "owner");
  const [lifetime, setLifetime] = useState(String(policy?.approval?.lifetimeMs ?? 300000));
  const tool = tools.find(t => describeTool(t) === toolKey);
  const scopes = options && tool ? scopeOptions(tool, options) : [];
  const scope = scopes.find(s => JSON.stringify(s) === scopeKey);
  const subject = subjects.find(s => JSON.stringify(s.value) === subjectKey)?.value;
  const profileValid = profile === null || !!options?.profiles.some(p => p.id === profile);
  const hasTool = !!tool, hasScope = !!scope || scopeKey === anyScopeKey, hasSubject = !!subject;
  useLayoutEffect(() => {
    if (!options) return;
    if (!hasTool) setTool("");
    if (!hasScope) setScope("");
    if (!hasSubject) setSubject("");
    if (!profileValid) setProfile(undefined);
  }, [options, hasTool, hasScope, hasSubject, profileValid]);
  if (!options) return <><ErrorMessage error={inventory.error}/><p>Checking eligible selectors…</p></>;
  const parsed = ToolPolicyInputDto.safeParse({ name, subject, tool, scope, agentProfileId: profile, effect, status,
    expiresAt: expiry ? new Date(expiry + "Z").toJSON() : null,
    ...(effect === "approval-required" && custom && { approval: { minimumRole: role, lifetimeMs: Number(lifetime) } }) });
  return <form className="stack policy-form" onSubmit={e => {
    e.preventDefault();
    if (parsed.success && profileValid && inventory.isCurrent()) save(parsed.data);
  }}>
    <label>Policy name<input required maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>
    <label>Subject<select required aria-label="Subject" value={subject ? subjectKey : ""} onChange={e => setSubject(e.target.value)}>
      <option value="" disabled>Choose a subject</option>{subjects.map(s =>
      <option key={JSON.stringify(s.value)} value={JSON.stringify(s.value)}>{s.label}</option>)}</select></label>
    <label>Tool or family<select required value={tool ? toolKey : ""} onChange={e => {
      setTool(e.target.value);
      if (scopeKey !== anyScopeKey) setScope("");
    }}>
      <option value="">Choose a tool or family</option>{tools.map(t => <option key={describeTool(t)}>{describeTool(t)}</option>)}</select></label>
    <label>Agent profile<select required value={profile === null ? "*" : profileValid ? profile : ""} onChange={e => setProfile(e.target.value === "*" ? null : e.target.value)}>
      <option value="" disabled>Choose a profile</option><option value="*">All profiles</option>
      {options.profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <label>Connector and resource scope<select required value={scope ? scopeKey : ""} onChange={e => setScope(e.target.value)}>
      <option value="" disabled>Choose a resource scope</option>{scopes.map(s =>
      <option key={JSON.stringify(s)} value={JSON.stringify(s)}>{describeScope(s)}</option>)}</select></label>
    {scope && scope.kind !== "any" && <small className="selected-scope">{describeScope(scope)}</small>}
    <div className="panel-grid"><label>Effect<select aria-label="Effect" value={effect} onChange={e => setEffect(shape.effect.parse(e.target.value))}>
      {shape.effect.options.map(v => <option key={v}>{v}</option>)}</select></label>
    <label>Status<select value={status} onChange={e => setStatus(shape.status.parse(e.target.value))}>{shape.status.options.map(v => <option key={v}>{v}</option>)}</select></label></div>
    <label>Expires at (UTC, optional)<input type="datetime-local" step="0.001" value={expiry} onChange={e => setExpiry(e.target.value)}/></label>
    {effect === "approval-required" && <fieldset><legend>Independent review</legend>
      <label className="check"><input type="checkbox" checked={custom} onChange={e => configure(e.target.checked)}/>Custom approval settings</label>
      {custom && <><label>Minimum reviewer role<select value={role} onChange={e => setRole(shape.approval.unwrap().shape.minimumRole.parse(e.target.value))}>
        {roles.map(r => <option key={r}>{r}</option>)}</select></label>
        <label>Approval lifetime (ms)<input type="number" min={1} max={3600000} required value={lifetime} onChange={e => setLifetime(e.target.value)}/></label></>}</fieldset>}
    <button disabled={!parsed.success || !profileValid}>Save policy</button>
  </form>;
}
