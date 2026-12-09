import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { ApprovalSummaryDto, ResolveApprovalDto } from "@agentcontext/contracts";
import { protectedPollMs, protectedReadAgeMs, useCurrentRead } from "./current-connector-read";
import { Dialog, ErrorMessage } from "./ui";

type Detail = Awaited<ReturnType<AgentContextApiClient["getHumanApproval"]>>;
export function Preview({ detail }: { detail: Detail }) {
  const p = detail.preview, target = detail.target;
  const fields: [string, string | number][] = [];
  if (target.kind === "connector") {
    fields.push(["Capability", target.capability], [target.resource.members ? "Inventory anchor" : "Resource", target.resource.id]);
    if (target.resource.region) fields.push([target.resource.members ? "Anchor region" : "Region", target.resource.region]);
  } else fields.push(["Knowledge workspaces", target.workspaces.join(", ")]);
  if (p.operation === "jira-create-issue@1" || p.operation === "jira-create-issue@2") {
    fields.push(["Provider", p.provider === "atlassian-jira" ? "Jira Cloud" : "Simulated Jira"]);
    if (p.operation === "jira-create-issue@2") {
      fields.push(["Cloud site ID", p.cloudId], ["Project ID", p.projectId]);
      if (p.creation) fields.push(["Task issue type ID", p.creation.issueTypeId]);
    }
    fields.push(["Project",p.parameters.projectKey],["Issue type",p.issueType],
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
  return <><p>{detail.requestDescription}</p><dl className="details">{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>{target.kind === "connector" && target.resource.members && <><h4>Eligible functions</h4><ul>{target.resource.members.map(m => <li key={m.id + m.region}>{m.id}{m.region && " (" + m.region + ")"}</li>)}</ul></>}</>;
}

type ReviewProps = { client: AgentContextApiClient; ws: string; audit?: boolean };
type Decisions = "approved" | "denied";
type Summaries = Awaited<ReturnType<AgentContextApiClient["listHumanApprovals"]>>;
type Disclosure = { list: Summaries | null; detail: Detail | null };
const empty: Disclosure = { list: null, detail: null };

function ApprovalAudit({ client, ws, row }: ReviewProps & { row: Detail }) {
  const events = useCurrentRead(["approval-context", ws, row.id], true, signal =>
    client.listAuditEvents({ workspaceId: ws, offset: 0, limit: 1, resourceType: "approval", resourceId: row.id,
      action: "approval:pending", outcome: "success" }, signal));
  const meta = events.data?.items.find(event => event.workspaceId === ws && event.resourceType === "approval" &&
    event.resourceId === row.id && event.action === "approval:pending" && event.outcome === "success")?.metadata;
  return <>{meta?.requesterId && <p>Requester · {meta.requesterId}</p>}
    {meta?.policyId && <p>Governing policy · {meta.policyId}{meta.policyRevision != null && ` · revision ${meta.policyRevision}`}</p>}</>;
}

function OpenReview({ client, ws, audit, inbox = false }: ReviewProps & { inbox?: boolean }) {
  const [filter, setFilter] = useState(inbox ? "pending" : "all");
  const [reason, setReason] = useState<Parameters<AgentContextApiClient["resolveHumanApproval"]>[2]["reason"]>("insufficient-evidence");
  const [confirmation, confirm] = useState<{ id: string; revision: number } | null>(null);
  const [selected, select] = useState("");
  const [view, publish] = useState<Disclosure>(empty);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const displayDeadline = useRef(0);
  const decide = useRef<(row: Detail, decision: Decisions, reason: Parameters<AgentContextApiClient["resolveHumanApproval"]>[2]["reason"]) => void>(() => {});

  useLayoutEffect(() => {
    let epoch = new AbortController();
    let read: AbortController | undefined;
    let deciding = false;
    let expiryTimer: number | undefined;
    let readTimer: number | undefined;
    const hide = () => {
      window.clearTimeout(expiryTimer);
      displayDeadline.current = 0;
      publish(empty);
      confirm(null);
    };
    const clear = (reason: unknown) => {
      hide();
      window.clearTimeout(readTimer);
      epoch.abort();
      read?.abort();
      read = undefined;
      epoch = new AbortController();
      deciding = false;
      setBusy(false);
      setError(reason);
    };
    async function refresh() {
      if (read) return;
      const request = new AbortController();
      read = request;
      const signal = AbortSignal.any([epoch.signal, request.signal]);
      const deadline = performance.now() + protectedReadAgeMs;
      readTimer = window.setTimeout(() => clear(null), protectedReadAgeMs);
      try {
        const listRequest = client.listHumanApprovals(ws, signal).then(list => {
          if (!signal.aborted && performance.now() < deadline && selected && !list.some(summary => summary.id === selected)) {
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
        const expiring = list.filter(r => r.status === "pending" || r.status === "approved");
        displayDeadline.current = Math.min(deadline, ...expiring.map(r => r.deadline));
        const remaining = displayDeadline.current - performance.now();
        if (remaining <= 0) { clear(null); return; }
        window.clearTimeout(expiryTimer);
        // A newer read may still qualify after the previous display expires.
        expiryTimer = window.setTimeout(hide, remaining);
        confirm(old => old && detail?.id === old.id && detail.revision === old.revision &&
          detail.status === "pending" && detail.relationship === "eligible-reviewer" ? old : null);
        publish({ list, detail });
        setError(null);
      } catch (failure) { if (!signal.aborted) clear(failure); }
      finally { if (read === request) { window.clearTimeout(readTimer); read = undefined; } }
    }
    decide.current = async (row, decision, reason) => {
      if (deciding || row.id !== selected || row.status !== "pending" || row.relationship !== "eligible-reviewer" || performance.now() >= displayDeadline.current) return;
      clear(null);
      const { signal } = epoch;
      deciding = true;
      setBusy(true);
      try {
        await client.resolveHumanApproval(ws, row.id, { expectedRevision: row.revision, decision,
          reason }, signal);
        if (!signal.aborted) { clear(null); void refresh(); }
      } catch (failure) { if (!signal.aborted) clear(failure); }
    };
    setBusy(false);
    setError(null);
    void refresh();
    const timer = window.setInterval(refresh, protectedPollMs);
    window.addEventListener("focus", refresh);
    return () => {
      displayDeadline.current = 0;
      window.clearTimeout(expiryTimer);
      window.clearTimeout(readTimer);
      epoch.abort();
      read?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      decide.current = () => {};
    };
  }, [client, ws, selected, filter]);

  const matches = (r: Pick<Detail, "status">) => filter === "all" || (filter === "history" ? r.status !== "pending" : r.status === filter);
  const rows = view.list?.filter(matches);
  const row = view.detail && matches(view.detail) ? view.detail : null;
  return <>
    <ErrorMessage error={error} />
    {inbox && <label>Approval status<select value={filter} onChange={e => { publish(empty); confirm(null); select(""); setFilter(e.target.value); }}>
      <option value="all">All requests</option><option value="history">Historical decisions</option>
      {ApprovalSummaryDto.shape.status.options.map(v => <option key={v} value={v}>{v}</option>)}</select></label>}
    {inbox && !!rows?.length && <div className="table-wrap"><table><thead><tr><th>Request</th><th>Status</th><th>Requested (UTC)</th><th>Expires (UTC)</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.id}><td><button className="quiet" aria-pressed={selected === r.id} onClick={() => {
        confirm(null); publish({ list: view.list, detail: null }); select(r.id);
      }}>{r.id}</button></td><td>{r.status}</td><td>{r.createdAt}</td><td>{r.expiresAt}</td></tr>)}</tbody></table></div>}
    {rows && (!inbox || !rows.length) && (rows.length ? <label>Approval request<select value={selected} onChange={e => {
      publish({ list: view.list, detail: null }); select(e.target.value);
    }}>
      <option value="">Choose a request</option>{rows.map(r => <option key={r.id} value={r.id}>{r.id} · {r.status}</option>)}
    </select></label> : <p>No visible approvals.</p>)}
    {row && <section aria-label="Approval detail"><h3>{row.preview.operation}</h3><p>{row.status} · Expires {row.expiresAt}</p>
      <p>Execution · {row.executionId}</p><p>{row.relationship === "requester" ? "You requested this operation." : "You are an eligible independent reviewer."}</p>
      {audit && <ApprovalAudit key={row.id} client={client} ws={ws} row={row}/>}
      <Preview detail={row}/>{row.resolution && <p>Decision · {row.resolution.decision} · {row.resolution.reason}</p>}
      {row.status === "pending" && (row.relationship === "eligible-reviewer" ? <div className="stack">
        <p>Approval lets the worker resume this execution and recheck access. Execution history records the outcome.</p>
        <label>Denial reason<select value={reason} onChange={e => setReason(ResolveApprovalDto.shape.reason.parse(e.target.value))}>
          <option value="insufficient-evidence">Insufficient evidence</option><option value="outside-purpose">Outside purpose</option></select></label>
        <div className="actions"><button disabled={busy} onClick={() => {
          if (performance.now() >= displayDeadline.current) { publish(empty); confirm(null); return; }
          if (inbox) confirm({ id: row.id, revision: row.revision });
          else decide.current(row, "approved", "reviewed");
        }}>Approve operation</button>
        <button disabled={busy} onClick={() => decide.current(row, "denied", reason)}>{reason === "outside-purpose" ? "Deny as outside purpose" : "Deny for insufficient evidence"}</button></div>
        {confirmation?.id === row.id && confirmation.revision === row.revision && <Dialog title="Confirm approval" onClose={() => confirm(null)}>
          <h4>{row.preview.operation}</h4><p>Execution · {row.executionId}</p><Preview detail={row}/>
          <button disabled={busy} onClick={() => { confirm(null); decide.current(row, "approved", "reviewed"); }}>Confirm this operation</button></Dialog>}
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

export function ApprovalInbox(props: ReviewProps) {
  return <section><h2>Approval Inbox</h2><article className="card stack"><OpenReview {...props} inbox/></article></section>;
}
