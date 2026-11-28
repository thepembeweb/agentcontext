import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  if ("parameters" in p) {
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

/** The session realm and workspace own this component and its query keys. */
export function OperationReview({ client, ws }: { client: AgentContextApiClient; ws: string }) {
  const [open, setOpen] = useState(false), [selected, setSelected] = useState("");
  const cache = useQueryClient();
  const list = useQuery({ queryKey: ["approvals", ws], queryFn: () => client.listHumanApprovals(ws), enabled: open,
    retry: false, gcTime: 0, refetchInterval: open ? 3000 : false });
  const visible = open && !list.isError && list.data?.some(row => row.id === selected);
  const detail = useQuery({ queryKey: ["approval-detail", ws, selected], queryFn: () => client.getHumanApproval(ws, selected),
    enabled: !!visible, gcTime: 0, retry: false, refetchInterval: visible ? 3000 : false });
  const row = visible && !detail.isError ? detail.data : undefined;
  const resolve = useMutation({
    mutationFn: async ({ row, decision }: { row: Detail; decision: "approved" | "denied" }) =>
      client.resolveHumanApproval(ws, row.id, { expectedRevision: row.revision, decision, reason: decision === "approved" ? "reviewed" : "insufficient-evidence" }),
    onSettled: async () => { await Promise.all([cache.invalidateQueries({ queryKey: ["approval-detail", ws] }), cache.invalidateQueries({ queryKey: ["approvals", ws] })]); }
  });
  return <article className="card" aria-label="Operation review">
    <button className="quiet" aria-expanded={open} onClick={() => { setOpen(!open); setSelected(""); resolve.reset(); }}>Review an operation</button>
    {open && <><ErrorMessage error={list.error} />
      {list.data && !list.isError && (list.data.length ? <label>Approval request<select value={selected} onChange={e => { setSelected(e.target.value); resolve.reset(); }}>
        <option value="">Choose a request</option>{list.data.map(r => <option key={r.id} value={r.id}>{r.id} · {r.status}</option>)}</select></label> : <p>No visible approvals.</p>)}
      {visible && <ErrorMessage error={detail.error} />}
      {row && <section aria-label="Approval detail"><h3>{row.preview.operation}</h3><p>{row.status} · Expires {row.expiresAt}</p>
        <Preview detail={row}/>{row.resolution && <p>Decision · {row.resolution.decision} · {row.resolution.reason}</p>}
        {row.status === "pending" && (row.relationship === "eligible-reviewer" ? <div className="actions">
          <button disabled={resolve.isPending} onClick={() => resolve.mutate({ row, decision: "approved" })}>Approve operation</button>
          <button disabled={resolve.isPending} onClick={() => resolve.mutate({ row, decision: "denied" })}>Deny for insufficient evidence</button>
        </div> : <p>An independent reviewer must decide this request.</p>)}</section>}
      <ErrorMessage error={resolve.error} /></>}
  </article>;
}
