import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { useCurrentRead } from "./current-connector-read";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Plan = Awaited<ReturnType<AgentContextApiClient["assessMigration"]>>;
const reasons: Record<Plan["blockers"][number],string> = {
  ORGANISATION_POLICY: "Organisation policy prohibits this destination.",
  PERSONAL_SCOPE: "A shared destination would extend a personal credential’s resource access to other workspace members.",
  MANAGEMENT_AUTHORITY: "A dependency requires additional management authority.",
  UNMAPPED_BINDING: "A current binding has no exact verified destination.",
  DESTINATION_UNAVAILABLE: "Prepare a verified destination with matching account, resources and capabilities.",
  PAUSE_JOBS: "Pause affected schedules in Triggers, then assess again.",
  ACTIVE_WORK: "Finish or cancel active executions, approvals, verification, ingestion or refinement, then assess again.",
  STALE_REVIEW: "Configuration or authority changed. Assess again.",
  SCOPE_LIMIT: "This migration exceeds the review limit."
};
export function ModeMigration({client,workspace}: {client: AgentContextApiClient; workspace: Workspace}) {
  const ws = workspace.id;
  const storageKey = "connector-migration/" + workspace.organisationId + "/" + ws;
  const [id,setId] = useState(() => sessionStorage.getItem(storageKey) ?? "");
  const [open,setOpen] = useState(!!id);
  const [action,setAction] = useState<Plan["groupAction"]>("retain");
  const [attempted,setAttempted] = useState(false);
  const pending = useRef(false);
  const scope = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => { controller.abort(); scope.current = null; };
  }, [ws,client]);
  const cache = useQueryClient();
  const library = useCurrentRead(["migration-workspace",ws],open,signal => client.resourceLibrary(ws,signal));
  const generation = library.data?.generation;
  const outcome = useCurrentRead(["migration-outcome",ws,id,String(generation)],open && !!id && generation !== undefined,
    signal => client.inspectMigration(ws,id,signal));
  const plan = outcome.data?.generation === generation && outcome.data?.id === id ? outcome.data : undefined;
  const to = workspace.connectorAccessMode === "managed" ? "independent" : "managed";
  const assessment = useMutation({ mutationFn: async () => {
    if (!library.isCurrent() || generation === undefined) throw new Error("Refresh the workspace first.");
    const signal = scope.current?.signal;
    const result = await client.assessMigration(ws,{ generation, to, groupAction: action },signal);
    signal?.throwIfAborted();
    if (!signal || result.workspaceId !== ws || result.generation !== generation || result.to !== to) throw new Error("Migration review changed.");
    return result.id;
  }, onSuccess: next => { setAttempted(false); sessionStorage.setItem(storageKey,next); setId(next); } });
  const decision = useMutation({ mutationFn: async (value: "confirm" | "cancel") => {
    if (!plan || !outcome.isCurrent() || pending.current) throw new Error("Refresh the reviewed migration first.");
    pending.current = true;
    setAttempted(true);
    try { await client.decideMigration(ws,plan.id,{ generation: plan.generation, expectedRevision: plan.revision, decision: value }); }
    finally { pending.current = false; }
  }, onSettled: async () => { await cache.invalidateQueries(); } });
  return <section className="stack"><button type="button" className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>Review connector mode migration</button>
    {open && <><h4>Connector mode migration</h4>
      <p>Current mode · {workspace.connectorAccessMode}. Managed uses organisation connectors shared with this workspace.
      Independent uses workspace-owned connectors. Personal credentials belong to their creator.</p>
      {!workspace.access.independentConnectorsAllowed && <p>Organisation policy prohibits Independent connectors.</p>}
      {!id && <><label>Group members after migration<select value={action} disabled={assessment.isPending} onChange={e => {
        if (e.target.value === "map" || e.target.value === "retain" || e.target.value === "remove") setAction(e.target.value);
      }}><option value="retain">Keep original references</option><option value="map">Map exact eligible members</option>
        <option value="remove">Remove mapped members</option></select></label>
      <button disabled={!library.data || assessment.isPending} onClick={() => assessment.mutate()}>Assess migration to {to}</button></>}
      {plan && <article className="card stack"><h4>Migration assessment</h4><p>{plan.from} → {plan.to} · {plan.status}</p>
        {plan.blockers.map(b => <p role="status" key={b}>{reasons[b]}</p>)}
        {plan.status === "ready" && <><h5>Reviewed resource mappings</h5><ul>{plan.mappings.map(m =>
          <li key={JSON.stringify(m.source)}>{m.source.providerResourceId} · {m.source.kind} {m.source.region} · {m.source.connectorId} → {m.destination.connectorId}
            {" · "}{m.capabilities.join(", ")}</li>)}</ul>
          <p>{plan.to === "managed" ? "Confirmation authorises an organisation-owned connector share for the reviewed resources. Workspace connector permissions apply." :
            "Confirmation provisions a separate workspace credential. Knowledge credentials belong to you. AWS uses a workspace role."}</p>
          <p>Group member action · {plan.groupAction}</p>
          {plan.groups.length > 0 && <ul aria-label="Affected Resource Groups">{plan.groups.map(group =>
            <li key={group.id}>{group.name} · {group.eligibleMembers} eligible
              {group.mergedMembers > 0 && ` · ${group.mergedMembers} overlapping reference${group.mergedMembers === 1 ? "" : "s"} will merge`}
              {group.mappedDestinations.length > 0 && <ul aria-label="Group mapping destinations">{group.mappedDestinations.map(m =>
                <li key={JSON.stringify(m)}>{m.connectorId} · {m.kind} · {m.providerResourceId} {m.region}</li>)}</ul>}
            </li>)}</ul>}
          {plan.profiles.length > 0 && <p>New profile versions · {plan.profiles.join(", ")}</p>}
          {plan.sources.length > 0 && <p>Source bindings to replace · {plan.sources.join(", ")}</p>}
          <p>Historical evidence keeps its original authority and may become unavailable. Review personal skill compatibility and obtain fresh delegation or background consent.</p>
          <button disabled={attempted || decision.isPending} onClick={() => decision.mutate("confirm")}>Confirm reviewed migration</button></>}
        {plan.status === "completed" && <p role="status">Migration completed · audit {plan.auditId}</p>}
        {plan.pausedJobs && <p>Paused jobs require fresh configuration, consent and explicit resumption in Triggers.</p>}
        {(plan.status === "ready" || plan.status === "blocked") && <button disabled={decision.isPending} onClick={() => decision.mutate("cancel")}>Cancel migration plan</button>}
      </article>}
      {id && <div className="actions"><button type="button" onClick={() => void outcome.refetch()}>Check migration outcome</button>
        <button type="button" disabled={decision.isPending} onClick={() => { sessionStorage.removeItem(storageKey); setId(""); setAttempted(false); }}>Start a new assessment</button></div>}
      <ErrorMessage error={assessment.error ?? decision.error ?? outcome.error ?? library.error}/></>}
  </section>;
}
