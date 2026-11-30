import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { authenticationCategories, ConnectorRestrictionsDto, defaultConnectorRestrictions, governanceProviders } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { ErrorMessage } from "./ui";

type Policy = Awaited<ReturnType<AgentContextApiClient["getOrganisationConnectorPolicy"]>>;
type Restrictions = NonNullable<Policy["restrictions"]>;
export function ConnectorRestrictions({ client }: { client: AgentContextApiClient }) {
  const [refresh, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [message, notify] = useState("");
  const active = useRef<AbortController | null>(null);
  const queries = useQueryClient();
  useLayoutEffect(() => () => active.current?.abort(), []);
  const policy = useCurrentRead(["organisation", "connector-policy-editor", String(refresh)], !saving, signal => client.getOrganisationConnectorPolicy(signal));
  async function save(row: Policy, restrictions: Restrictions) {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setSaving(true); notify("");
    try {
      await client.updateOrganisationConnectorPolicy(row.allowIndependentConnectors, row.allowIndependentConnectors,
        { restrictions, expectedRevision: row.revision ?? 0 }, request.signal);
      if (!request.signal.aborted) { notify("Restrictions saved."); void queries.invalidateQueries(); }
    } catch { if (!request.signal.aborted) notify("Restrictions could not be saved. Review the current settings and submit again."); }
    finally { if (!request.signal.aborted) { active.current = null; reload(n => n + 1); setSaving(false); } }
  }
  return <details className="card"><summary>Organisation connector restrictions</summary>
    <ErrorMessage error={policy.error}/>{message && <p role="status">{message}</p>}
    {policy.data && <RestrictionForm key={JSON.stringify(policy.data)} policy={policy.data} save={save}/>}</details>;
}
function RestrictionForm({ policy, save }: { policy: Policy; save: (row: Policy, restrictions: Restrictions) => void }) {
  const [rules, setRules] = useState(policy.restrictions ?? defaultConnectorRestrictions);
  function toggle<K extends "allowedAuthentication" | "allowedProviders">(key: K, value: Restrictions[K][number], on: boolean) {
    setRules(r => ({ ...r, [key]: on ? [...r[key], value] : r[key].filter(v => v !== value) }));
  }
  return <form className="stack" onSubmit={e => { e.preventDefault(); const value = ConnectorRestrictionsDto.safeParse(rules); if (value.success) save(policy, value.data); }}>
    <p>Applies across the organisation · revision {policy.revision ?? 0}</p>
    <div className="panel-grid"><fieldset><legend>Allowed providers</legend>{governanceProviders.map(v =>
      <label className="check" key={v}><input type="checkbox" checked={rules.allowedProviders.includes(v)} onChange={e => toggle("allowedProviders", v, e.target.checked)}/>{v}</label>)}</fieldset>
    <fieldset><legend>Allowed authentication methods</legend>{authenticationCategories.map(v =>
      <label className="check" key={v}><input type="checkbox" checked={rules.allowedAuthentication.includes(v)} onChange={e => toggle("allowedAuthentication", v, e.target.checked)}/>{v}</label>)}</fieldset></div>
    <label className="check"><input type="checkbox" checked={rules.allowWrites} onChange={e => setRules({ ...rules, allowWrites: e.target.checked })}/>Allow writes</label>
    <label className="check"><input type="checkbox" checked={rules.allowBackground} onChange={e => setRules({ ...rules, allowBackground: e.target.checked })}/>Allow background use</label>
    <div className="panel-grid">{(["maxPersonalLifetimeMs", "maxGrantLifetimeMs"] as const).map(k =>
      <label key={k}>{k === "maxPersonalLifetimeMs" ? "Maximum personal credential lifetime (ms)" : "Maximum grant lifetime (ms)"}
        <input type="number" min={1} step={1} max={defaultConnectorRestrictions[k]} required value={rules[k] || ""}
          onChange={e => setRules({ ...rules, [k]: Number(e.target.value) })}/></label>)}</div>
    <button disabled={!ConnectorRestrictionsDto.safeParse(rules).success}>Save restrictions</button>
  </form>;
}
