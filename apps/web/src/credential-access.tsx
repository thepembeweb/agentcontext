import { useEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";

type Details = Awaited<ReturnType<AgentContextApiClient["inspectConnectorGovernance"]>>;
type Props = { client: AgentContextApiClient; workspaceId: string; connectorId: string };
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
    <summary>Personal credential access</summary>
    {open && <AccessForm key={props.workspaceId + "/" + props.connectorId} {...props} />}
  </details>;
}
function AccessForm({ client, workspaceId, connectorId }: Props) {
  const [details, setDetails] = useState<Details | null>(null);
  const [members, setMembers] = useState<{ id: string; name: string }[]>([]);
  const [principal, setPrincipal] = useState("");
  const [selection, setSelection] = useState("");
  const [expiry, setExpiry] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let timer: number | undefined;
    let clear: number | undefined;
    const generation = ++epoch.current;
    const hide = () => { setDetails(null); setMembers([]); };
    hide();
    async function poll() {
      const start = performance.now();
      try {
        const [row, people] = await Promise.all([client.inspectConnectorGovernance(workspaceId, connectorId), client.listMembers(workspaceId)]);
        if (epoch.current !== generation) return;
        const validity = row.validUntil === null ? Infinity : row.validUntil - row.observedAt;
        const remaining = Math.min(1500, validity) - (performance.now() - start);
        if (remaining > 0) {
          setDetails(row);
          setMembers(people.filter(p => p.membership.status === "active" && p.user.status === "active").map(p => ({ id: p.user.id, name: p.user.displayName })));
          window.clearTimeout(clear);
          clear = window.setTimeout(hide, remaining);
        } else hide();
      } catch { if (epoch.current === generation) hide(); }
      if (epoch.current === generation) timer = window.setTimeout(() => void poll(), 700);
    }
    void poll();
    return () => { ++epoch.current; window.clearTimeout(timer); window.clearTimeout(clear); };
  }, [client, workspaceId, connectorId, refresh]);
  const mutate = async (action: () => Promise<unknown>) => {
    const generation = ++epoch.current;
    setBusy(true); setDetails(null); setMessage("");
    try { await action(); }
    catch { if (epoch.current === generation) setMessage("Access changed or the grant was ineligible."); }
    finally { if (epoch.current === generation) { setBusy(false); setRefresh(value => value + 1); } }
  };
  if (!details) return <p role="status">{message || (busy ? "Saving access…" : "Checking current access…")}</p>;
  const target = details.targets.find(t => JSON.stringify(t) === selection);
  return <div className="stack">
    <p>Simulated personal credential · {credentialLabels[details.credentialStatus]}</p>
    {details.active && <form onSubmit={event => {
      event.preventDefault();
      if (target) void mutate(() => client.createConnectorGrant(workspaceId, connectorId, { expectedRevision: details.revision,
        principalId: principal, target, expiresAt: Date.parse(expiry), authorisation: { kind: "delegation", purposes: ["interactive"] } }));
    }}>
      <label>Delegate<select required value={principal} onChange={e => setPrincipal(e.target.value)}>
        <option value="">Select a member</option>{members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      <label>Resource and capability<select required value={selection} onChange={e => setSelection(e.target.value)}>
        <option value="">Select a scope</option>{details.targets.map(t => <option key={JSON.stringify(t)} value={JSON.stringify(t)}>
          {t.providerResourceId} · {t.capability} {t.region}</option>)}</select></label>
      <label>Expires at (local time)<input required type="datetime-local" value={expiry} onChange={e => setExpiry(e.target.value)} /></label>
      <button disabled={busy || !target || !principal || !expiry}>Grant interactive access</button>
    </form>}
    {details.grants.map(g => <div key={g.id}>
      {g.principalId} · {g.target.providerResourceId} · {g.target.capability} {g.target.region} ·
      {g.authorisation.kind === "background-consent" ? " Background consent for " + g.authorisation.agentProfileVersionId : " Delegation"}
      {" · " + grantLabels[g.effectiveStatus]}
      {g.effectivePurposes.length > 0 && " · " + g.effectivePurposes.join(", ")}
      {" · Expires " + new Date(g.expiresAt).toLocaleString()}
      {g.revokedAt === null && g.effectiveStatus !== "expired" && g.effectiveStatus !== "obsolete-version" && <button disabled={busy} onClick={() =>
        void mutate(() => client.revokeConnectorGrant(workspaceId, connectorId, g.id, details.revision))}>Revoke access</button>}
    </div>)}{message && <p role="status">{message}</p>}
  </div>;
}
