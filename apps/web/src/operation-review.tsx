import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Detail = Awaited<ReturnType<AgentContextApiClient["getHumanApproval"]>>;
function Preview({ detail }: { detail: Detail }) {
  const p = detail.preview, target = detail.target;
  const fields: [string, string | number][] = [];
  if (target.kind === "connector") {
    fields.push(["Capability", target.capability], [target.resource.members ? "Inventory anchor" : "Resource", target.resource.id]);
    if (target.resource.region) fields.push([target.resource.members ? "Anchor region" : "Region", target.resource.region]);
  } else fields.push(["Knowledge workspaces", target.workspaces.join(", ")]);
  if (p.operation === "jira-create-issue@1") {
    fields.push(["Provider","Simulated Jira"],["Project",p.parameters.projectKey],["Issue type",p.issueType],
      ["Summary",p.parameters.summary],["Description",p.parameters.description],["Required reviewer role",detail.minimumRole]);
  } else if ("parameters" in p) {
    for (const [name, value] of Object.entries(p.parameters)) {
      if (name === "resourceId" || (name === "region" && p.operation !== "lambda-list@2")) continue;
      if (name === "window" && typeof value === "object") {
        fields.push(["Observation window", "minutes" in value ? value.minutes + " minutes" : value.start + " to " + value.end]);
      } else fields.push([({ periodSeconds: "Period (seconds)", functionName: "Function", topK: "Result limit", rerank: "Rerank",
        region: "Requested region" } as Record<string,string>)[name] ?? name, String(value)]);
    }
  }
  if ("citation" in p) fields.push(...Object.entries(p.citation));
  return <><p>{detail.requestDescription}</p><dl>{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>{target.kind === "connector" && target.resource.members && <><h4>Eligible functions</h4><ul>{target.resource.members.map(m => <li key={m.id + m.region}>{m.id}{m.region && " (" + m.region + ")"}</li>)}</ul></>}</>;
}

type ReviewProps = { client: AgentContextApiClient; ws: string };
type Decisions = "approved" | "denied";
type Summaries = Awaited<ReturnType<AgentContextApiClient["listHumanApprovals"]>>;
type Disclosure = { list: Summaries | null; detail: Detail | null };
const empty: Disclosure = { list: null, detail: null };

function OpenReview({ client, ws }: ReviewProps) {
  const [selected, select] = useState("");
  const [view, publish] = useState<Disclosure>(empty);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const decide = useRef<(row: Detail, decision: Decisions) => void>(() => {});

  useLayoutEffect(() => {
    let epoch = new AbortController();
    let read: AbortController | undefined;
    let deciding = false;
    const clear = (reason: unknown) => {
      epoch.abort();
      read?.abort();
      read = undefined;
      epoch = new AbortController();
      deciding = false;
      setBusy(false);
      publish(empty);
      setError(reason);
    };
    async function refresh() {
      if (read) clear(null);
      const request = new AbortController();
      read = request;
      const signal = AbortSignal.any([epoch.signal, request.signal]);
      try {
        const listRequest = client.listHumanApprovals(ws, signal).then(list => {
          if (selected && !list.some(summary => summary.id === selected) && !signal.aborted) {
            clear(null);
            select("");
          }
          return list;
        });
        const [list, detail] = await Promise.all([listRequest, selected ? client.getHumanApproval(ws, selected, signal) : null]);
        if (signal.aborted) return;
        if (detail) {
          const summary = list.find(item => item.id === selected);
          if (detail.id !== selected || summary?.revision !== detail.revision || summary.status !== detail.status) {
            clear(new Error("Approval changed. Refreshing access."));
            return;
          }
        }
        publish({ list, detail });
        setError(null);
      } catch (failure) { if (!signal.aborted) clear(failure); }
      finally { if (read === request) read = undefined; }
    }
    decide.current = async (row, decision) => {
      if (deciding || row.id !== selected) return;
      clear(null);
      const { signal } = epoch;
      deciding = true;
      setBusy(true);
      try {
        await client.resolveHumanApproval(ws, row.id, { expectedRevision: row.revision, decision,
          reason: decision === "approved" ? "reviewed" : "insufficient-evidence" }, signal);
        if (!signal.aborted) { clear(null); void refresh(); }
      } catch (failure) { if (!signal.aborted) clear(failure); }
    };
    setBusy(false);
    setError(null);
    void refresh();
    const timer = window.setInterval(() => {
      // A slow authorised pair may still finish. Hide the older display while it is outstanding.
      if (read) publish(empty);
      else void refresh();
    }, 3000);
    window.addEventListener("focus", refresh);
    return () => {
      epoch.abort();
      read?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      decide.current = () => {};
    };
  }, [client, ws, selected]);

  const row = view.detail;
  return <>
    <ErrorMessage error={error} />
    {view.list && (view.list.length ? <label>Approval request<select value={selected} onChange={e => {
      publish({ list: view.list, detail: null }); select(e.target.value);
    }}>
      <option value="">Choose a request</option>{view.list.map(r => <option key={r.id} value={r.id}>{r.id} · {r.status}</option>)}
    </select></label> : <p>No visible approvals.</p>)}
    {row && <section aria-label="Approval detail"><h3>{row.preview.operation}</h3><p>{row.status} · Expires {row.expiresAt}</p>
      <Preview detail={row}/>{row.resolution && <p>Decision · {row.resolution.decision} · {row.resolution.reason}</p>}
      {row.status === "pending" && (row.relationship === "eligible-reviewer" ? <div className="actions">
        <button disabled={busy} onClick={() => decide.current(row, "approved")}>Approve operation</button>
        <button disabled={busy} onClick={() => decide.current(row, "denied")}>Deny for insufficient evidence</button>
      </div> : <p>An independent reviewer must decide this request.</p>)}</section>}
  </>;
}

export function OperationReview({ client, ws }: ReviewProps) {
  const [open, setOpen] = useState(false);
  return <article className="card" aria-label="Operation review">
    <button className="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>Review an operation</button>
    {open && <OpenReview key={ws} client={client} ws={ws}/>}
  </article>;
}
