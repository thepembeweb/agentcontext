import { useEffect, useRef, useState } from "react";
import { useCurrentRead } from "./current-connector-read";
import type { AgentContextApiClient } from "@agentcontext/api-client";

type Details = Awaited<ReturnType<AgentContextApiClient["inspectConnectorGovernance"]>>;
type Props = { client: AgentContextApiClient; workspaceId: string; connectorId: string; ownerId: string | null; connectorOwner?: "Organisation" | "Workspace" };
const grantLabels: Record<Details["grants"][number]["effectiveStatus"], string> = {
  active: "Active", expired: "Expired", revoked: "Revoked", "obsolete-version": "Obsolete credential version",
  "policy-blocked": "Blocked by policy", "profile-unavailable": "Profile unavailable", "coverage-unavailable": "Delegation unavailable"
};
const credentialLabels: Record<Details["credentialStatus"], string> = {
  active: "Active", retired: "Retired", expired: "Expired", "policy-blocked": "Blocked by policy", "provider-unavailable": "Provider entitlement unavailable"
};
// Keep the expansion preference in the scoped panel while expired reads unmount protected content.
export function useCredentialDisclosure() {
  const [expandedId, setExpandedId] = useState("");
  return { expandedId, toggle(id: string, open: boolean) {
    setExpandedId(previous => open ? id : previous === id ? "" : previous);
  } };
}
export type CredentialDisclosure = ReturnType<typeof useCredentialDisclosure>;
export function CredentialAccess({ disclosure, ...props }: Props & { disclosure: CredentialDisclosure }) {
  const open = disclosure.expandedId === props.connectorId;
  return <details open={open} onToggle={event => disclosure.toggle(props.connectorId, event.currentTarget.open)}>
    <summary>{props.ownerId ? "Personal credential access" : "Connector access and background consent"}</summary>
    {open && <AccessForm key={props.workspaceId + "/" + props.connectorId} {...props} />}
  </details>;
}
function AccessForm({ client, workspaceId, connectorId, ownerId, connectorOwner = "Workspace" }: Props) {
  const [details, setDetails] = useState<Details | null>(null);
  const [members, setMembers] = useState<{ id: string; name: string }[]>([]);
  const [principal, setPrincipal] = useState("");
  const [selection, setSelection] = useState("");
  const [expiry, setExpiry] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const mutation = useRef<AbortController | null>(null);
  const deadline = useRef(0);
  const [purpose, setPurpose] = useState<"interactive" | "derived-read" | "background">("interactive");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let timer: number | undefined;
    let clear: number | undefined;
    const generation = ++epoch.current;
    const request = new AbortController();
    const hide = () => { deadline.current = 0; setDetails(null); setMembers([]); setPrincipal(""); setSelection(""); };
    hide();
    async function poll() {
      const start = performance.now();
      try {
        const [row, people] = await Promise.all([client.inspectConnectorGovernance(workspaceId, connectorId, request.signal), ownerId ? client.listMembers(workspaceId, request.signal) : []]);
        if (epoch.current !== generation) return;
        const validity = row.validUntil === null ? Infinity : row.validUntil - row.observedAt;
        const remaining = Math.min(1500, validity) - (performance.now() - start);
        if (remaining > 0) {
          deadline.current = start + Math.min(1500, validity);
          setDetails(row);
          setMembers(people.filter(p => p.user.id !== ownerId && p.membership.status === "active" && p.user.status === "active").map(p => ({ id: p.user.id, name: p.user.displayName })));
          window.clearTimeout(clear);
          clear = window.setTimeout(hide, remaining);
        } else hide();
      } catch { if (epoch.current === generation) hide(); }
      if (epoch.current === generation) timer = window.setTimeout(() => void poll(), 700);
    }
    void poll();
    return () => { request.abort(); mutation.current?.abort(); ++epoch.current; window.clearTimeout(timer); window.clearTimeout(clear); };
  }, [client, workspaceId, connectorId, ownerId, refresh]);
  const mutate = async (action: (signal: AbortSignal) => Promise<unknown>) => {
    if (performance.now() >= deadline.current || mutation.current) return;
    const request = new AbortController();
    mutation.current = request;
    const generation = ++epoch.current;
    setBusy(true); setDetails(null); setMessage("");
    try { await action(request.signal); }
    catch { if (epoch.current === generation) setMessage("Access changed or the grant was ineligible."); }
    finally { if (epoch.current === generation) { mutation.current = null; setBusy(false); setRefresh(value => value + 1); } }
  };
  if (!details) return <p role="status">{message || (busy ? "Saving access…" : "Checking current access…")}</p>;
  const target = details.targets.find(t => JSON.stringify(t) === selection);
  return <div className="stack">
    <p>Simulated {ownerId ? "personal" : "shared"} credential · {credentialLabels[details.credentialStatus]}</p>
    <dl className="details"><div><dt>Credential owner</dt><dd>{ownerId ?? connectorOwner}</dd></div>
      <div><dt>Connector owner</dt><dd>{connectorOwner}</dd></div><div><dt>Credential version</dt><dd>{details.credentialVersion}</dd></div>
      <div><dt>Authentication</dt><dd>{details.authentication}</dd></div><div><dt>Credential expiry (exclusive)</dt>
        <dd>{details.expiresAt === null ? "No deadline" : new Date(details.expiresAt).toISOString()}</dd></div></dl>
    {details.active && details.provider === "aws" && <BackgroundConsent key={details.credentialVersion + "/" + details.revision}
      client={client} ws={workspaceId} connector={connectorId} details={details} owner={ownerId} mutate={mutate}/>}
    {details.active && ownerId && <form onSubmit={event => {
      event.preventDefault();
      if (target && members.some(m => m.id === principal)) void mutate(signal => client.createConnectorGrant(workspaceId, connectorId, { expectedRevision: details.revision,
        principalId: principal, target, expiresAt: Date.parse(expiry), authorisation: { kind: "delegation", purposes: [purpose] } }, signal));
    }}>
      <label>Delegate<select required value={principal} onChange={e => setPrincipal(e.target.value)}>
        <option value="">Select a member</option>{members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      <label>Resource and capability<select required value={selection} onChange={e => setSelection(e.target.value)}>
        <option value="">Select a scope</option>{details.targets.map(t => <option key={JSON.stringify(t)} value={JSON.stringify(t)}>
          {t.providerResourceId} · {t.capability} {t.region}</option>)}</select></label>
      <label>Delegation purpose<select value={purpose} onChange={e => {
        const value = e.target.value; if (value === "interactive" || value === "derived-read" || value === "background") setPurpose(value);
      }}><option value="interactive">Interactive</option><option value="derived-read">Derived read</option><option value="background">Background</option></select></label>
      <label>Expires at (local time)<input required type="datetime-local" value={expiry} onChange={e => setExpiry(e.target.value)} /></label>
      <button disabled={busy || !target || !members.some(m => m.id === principal) || !expiry}>Grant {purpose} access</button>
    </form>}
    <p>Grant expiry is exclusive. Background use requires separate consent for an exact profile version and private selection.</p>
    {details.active && ownerId && <button type="button" className="secondary" onClick={() => {
      if (window.confirm("Retire personal credential version " + details.credentialVersion + "?")) void mutate(signal =>
        client.revokeConnectorCredential(workspaceId, connectorId, details.revision, signal));
    }}>Retire credential version</button>}
    {details.grants.map(g => <div key={g.id}>
      {g.principalId} · {g.target.providerResourceId} · {g.target.capability} {g.target.region} ·
      {g.authorisation.kind === "background-consent" ? " Background consent for " + g.authorisation.agentProfileVersionId : " Delegation"}
      {g.authorisation.kind === "background-consent" && <span> · Profile {g.authorisation.agentProfileId} · Private selection revision {g.authorisation.selectionRevision}
        {" · Covering delegation " + (g.authorisation.delegationId ?? "credential owner")}</span>}
      {" · Credential version " + g.credentialVersion}
      {" · " + grantLabels[g.effectiveStatus]}
      {g.effectivePurposes.length > 0 && " · " + g.effectivePurposes.join(", ")}
      {" · Expires " + new Date(g.expiresAt).toLocaleString()}
      {g.revokedAt === null && g.effectiveStatus !== "expired" && g.effectiveStatus !== "obsolete-version" && <button disabled={busy} onClick={() =>
        void mutate(signal => client.revokeConnectorGrant(workspaceId, connectorId, g.id, details.revision, signal))}>Revoke access</button>}
    </div>)}{message && <p role="status">{message}</p>}
  </div>;
}

function BackgroundConsent({client, ws, connector, details, owner, mutate}: {
  client: AgentContextApiClient; ws: string; connector: string; details: Details; owner: string | null;
  mutate(action: (signal: AbortSignal) => Promise<unknown>): Promise<void>
}) {
  const [profile, selectProfile] = useState(""), [principal, selectPrincipal] = useState("");
  const [revision, selectRevision] = useState(""), [expiry, selectExpiry] = useState("");
  const [scope, selectScope] = useState(""), [delegation, selectDelegation] = useState("");
  const read = useCurrentRead(["background-profile",ws,connector,profile], !!profile, signal => client.getProfileConfiguration(ws,profile,signal));
  const version = read.data?.versions.find(v => v.id === read.data?.profile.currentVersionId);
  const binding = version?.configuration?.connectorBindings.find(b => b.connectorId === connector);
  const targets = details.targets.filter(t => binding?.resourceIds.includes(t.providerResourceId) &&
    binding.requiredCapabilities.includes(t.capability) && !!t.region && binding.regions?.includes(t.region));
  const target = targets.find(t => JSON.stringify(t) === scope);
  const delegates = details.grants.filter(g => g.principalId === principal && g.effectiveStatus === "active" &&
    g.credentialVersion === details.credentialVersion && g.authorisation.kind === "delegation" && g.effectivePurposes.includes("background") &&
    g.target.providerResourceId === target?.providerResourceId && g.target.region === target.region && g.target.capability === target.capability);
  const covering = delegates.find(g => g.id === delegation);
  if (scope && !target) selectScope("");
  if (delegation && !covering) selectDelegation("");
  const needsDelegation = !!owner && owner !== principal;
  return <details><summary>Grant Lambda background consent</summary><form className="stack" onSubmit={e => {
    e.preventDefault();
    if (!read.isCurrent() || !version || !target || !principal.trim() || (needsDelegation && !covering)) return;
    void mutate(signal => client.createConnectorGrant(ws,connector,{ expectedRevision: details.revision, expectedCredentialVersion: details.credentialVersion,
      principalId:principal.trim(), target, expiresAt:Date.parse(expiry + "Z"), authorisation:{ kind:"background-consent",agentProfileId:profile,
        agentProfileVersionId:version.id,selectionRevision:Number(revision),delegationId:needsDelegation ? covering!.id : null } },signal));
  }}>
    <label>Background profile<select required value={profile} onChange={e => {selectProfile(e.target.value);selectScope("");}}>
      <option value="">Select profile</option><option value="agent-lambda-scout">Lambda Scout</option>
      <option value="agent-lambda-investigator">Lambda Insights</option></select></label>
    {version && <p>Reviewed profile {version.id} · Credential version {details.credentialVersion}</p>}
    <label>Executing principal ID<input required value={principal} onChange={e => selectPrincipal(e.target.value)} /></label>
    <label>Executing principal’s private selection revision<input required type="number" min="0" step="1" value={revision} onChange={e => selectRevision(e.target.value)}/></label>
    <label>Exact Lambda resource and capability<select required value={scope} onChange={e => selectScope(e.target.value)}>
      <option value="">Select a scope</option>{targets.map(t => <option value={JSON.stringify(t)} key={JSON.stringify(t)}>{t.providerResourceId} · {t.region} · {t.capability}</option>)}</select></label>
    {needsDelegation && <label>Covering background delegation<select required value={delegation} onChange={e => selectDelegation(e.target.value)}>
      <option value="">Select delegation</option>{delegates.map(g => <option key={g.id}>{g.id}</option>)}</select></label>}
    <label>Consent expires at (UTC)<input required type="datetime-local" value={expiry} onChange={e => selectExpiry(e.target.value)}/></label>
    <button disabled={!target || !version || (needsDelegation && !covering)}>Grant exact background consent</button>
  </form></details>;
}
