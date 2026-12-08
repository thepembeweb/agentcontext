import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { LabSnapshot, QaFixtureContext } from "@agentcontext/contracts";
import type { SessionTransition } from "../App";
import { loadQaContext, switchQaSession } from "./session";
import { controlPin, useScenarioControl } from "../scenario-control";
import {
  ControlActivity, ControlStatus, OperationalClock, ReplacementDialog, ScenarioLibrary, SyntheticFaults, type ReplacementReview
} from "../scenario-control-fields";
import "./panel.css";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type User = Awaited<ReturnType<AgentContextApiClient["currentUser"]>>;
type Persona = QaFixtureContext["personas"][number];
const tabs = ["Users", "Workspaces", "Scenarios", "Clock", "Faults", "Debug"] as const;
const labels = {
  active: "Active fixture",
  suspended: "Suspended fixture · use normal sign-in to test denial",
  "password-change-required": "Temporary password fixture · use normal sign-in"
};
const roleLabel = (role: string) => role.replaceAll("-", " ");

interface Props {
  client: AgentContextApiClient;
  mode: QaFixtureContext["mode"];
  user: User;
  workspace: Workspace | undefined;
  workspaces: Workspace[] | undefined;
  sessionWritePending: boolean;
  selectWorkspace: (id: string) => void;
  beginTransition: (operation: SessionTransition) => void;
  agentWorkspace: string | undefined;
  replaceRealm(message?: string): void;
  navigate(name: string): void;
  canNavigate(name: string): boolean;
}

function makeDebugContext(context: QaFixtureContext, user: User, workspace: Workspace | undefined, controls: LabSnapshot | undefined) {
  const activity = controls?.activity.map(({ operation, timestamp, revision }) => ({
    operation, timestamp, revision, generation: controls.generation
  }));
  return {
    runtimeMode: context.mode,
    qaActive: true,
    fixtureVersion: context.fixtureVersion,
    configuredProfile: context.profileId,
    activeScenario: context.scenarioId,
    generation: context.generation,
    generationPreparation: {
      applied: context.preparation.applied,
      skipped: context.preparation.skipped.map(({ preparationId, reason }) => ({ preparationId, reason }))
    },
    accountId: user.id,
    organisationRole: user.organisationRole,
    workspaceId: workspace?.id ?? null,
    workspaceRole: workspace?.access.membershipRole ?? null,
    workspaceResourceAccess: workspace?.access.canAccessResources ?? false,
    providerComposition: "synthetic",
    ...(controls && {
      controlRevision: controls.revision,
      operationalTime: controls.now,
      supportedFaultCount: controls.supportedFaults.length,
      activeFaults: controls.activeFaults.map(({ id, remaining }) => ({ id, remaining })),
      recentControlActivity: activity
    }),
    state: context.mode === "mock" ? "Browser-local state is lost on reload" : "Operational state is shared for the current API generation"
  };
}

export default function QaDevui({ client, mode, user, workspace, workspaces, sessionWritePending, selectWorkspace, beginTransition,
  agentWorkspace, replaceRealm, navigate, canNavigate }: Props) {
  const fixtureQuery = useQuery({
    queryKey: ["qa-devui-context", user.id, mode],
    queryFn: ({ signal }) => loadQaContext(client, mode, signal),
    refetchInterval: 3000,
    refetchOnWindowFocus: "always"
  });
  const context = fixtureQuery.isError ? null : fixtureQuery.data;
  const [expanded, setExpanded] = useState(false);
  const [openedWithContextAt, setOpenedWithContextAt] = useState(0);
  const [tab, setTab] = useState<(typeof tabs)[number]>("Users");
  const [search, setSearch] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [review, setReview] = useState<ReplacementReview>();
  const ready = !!context && (!fixtureQuery.isFetching || fixtureQuery.dataUpdatedAt !== openedWithContextAt);
  const control = useScenarioControl({ client, user, enabled: expanded && ready, replaceRealm });
  const data = control.denied ? undefined : control.data;
  const current = data?.scenarios.find(scenario => scenario.id === data.current);
  const launcher = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  function collapse() {
    setExpanded(false);
    setReview(undefined);
    launcher.current?.focus();
  }

  useEffect(() => {
    if (!expanded) return;
    close.current?.focus();
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented &&
          !(event.target instanceof Element && event.target.closest("dialog[open]"))) collapse();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded]);

  if (!fixtureQuery.data) return null;
  const owner = context?.personas.find(row => row.userId === context.defaultOwnerId);
  const filter = search.trim().toLowerCase();
  const personas = context?.personas.filter(persona =>
    [persona.displayName, persona.email, persona.purpose, ...persona.aliases].some(value => value.toLowerCase().includes(filter)));
  const titleId = panelId + "-title";
  const debug = context && (!data || data.generation === context.generation) && makeDebugContext(context, user, workspace, data);

  function switchTo(persona: Persona) {
    if (!context || sessionWritePending || persona.switchEligibility !== "normal-login" || persona.userId === user.id) return;
    beginTransition(switchQaSession(user.id, context, persona));
  }

  async function copyDebug() {
    if (!debug) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(debug, null, 2));
      setCopyStatus("Debug context copied.");
    } catch { setCopyStatus("Clipboard unavailable. Select and copy the displayed context."); }
  }

  return <aside className="qa-devui" aria-label="Synthetic QA tools">
    <button ref={launcher} type="button" aria-expanded={expanded} aria-controls={expanded ? panelId : undefined}
      onClick={() => {
        if (expanded) collapse();
        else {
          setOpenedWithContextAt(fixtureQuery.dataUpdatedAt);
          setExpanded(true);
          void fixtureQuery.refetch();
        }
      }}><span aria-hidden="true">⚗ </span>DEVUI</button>
    {expanded && <section className="qa-devui-panel" id={panelId} aria-labelledby={titleId}>
      <header className="qa-devui-heading">
        <div><h2 id={titleId}>Synthetic QA</h2><span className="mode">{mode} mode</span></div>
        <button ref={close} type="button" className="quiet" onClick={collapse}>Close DEVUI</button>
      </header>
      <div className="qa-devui-user">
        <p><strong>Signed in as {user.displayName}</strong><br />{user.email}<br />{roleLabel(user.organisationRole)}</p>
        <p>{workspace ? <>
          {workspace.name} · {workspace.access.membershipRole ? roleLabel(workspace.access.membershipRole) : "no workspace membership"}
          {!workspace.access.canAccessResources && " · administrative visibility only"}
        </> : workspaces ? "No accessible workspaces." : "Workspace access unavailable."}</p>
      </div>
      {context && <div className="qa-devui-runtime">
        <p>Configured profile <strong>{context.profileId}</strong> · Active scenario <strong>{data?.current ?? context.scenarioId}</strong></p>
        <p>Generation {data?.generation ?? context.generation}{data && <> · Revision {data.revision}<br />
          Operational time (UTC) · <time dateTime={data.now}>{data.now}</time></>}</p>
      </div>}
      <div className="qa-devui-tabs" role="tablist" aria-label="DEVUI sections">
        {tabs.map((item, index) => <button key={item} type="button" role="tab" id={panelId + item}
          aria-controls={panelId + "-content"} aria-selected={tab === item} tabIndex={tab === item ? 0 : -1}
          onClick={() => { setTab(item); setCopyStatus(""); }}
          onKeyDown={event => {
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
              event.key === "ArrowRight" ? (index + 1) % tabs.length :
              event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : undefined;
            if (next === undefined) return;
            event.preventDefault();
            const target = tabs[next]!;
            setTab(target);
            setCopyStatus("");
            document.getElementById(panelId + target)?.focus();
          }}>{item}</button>)}
      </div>
      <div className="qa-devui-content" id={panelId + "-content"} role="tabpanel" aria-labelledby={panelId + tab}>
        {tab === "Users" && (context ? <>
          <button type="button" disabled={!owner || owner.userId === user.id || sessionWritePending}
            onClick={() => { if (owner) switchTo(owner); }}>Return to QA Owner</button>
          <label>Search personas<input type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>
          <ul>
            {personas?.map(persona => <li key={persona.id}>
              <p><strong>{persona.displayName}</strong>{persona.userId === user.id && " · Current user"}<br />{persona.email}</p>
              <p>{persona.purpose}{persona.aliases.length > 0 && " · " + persona.aliases.join(", ")}<br />
                Expected {roleLabel(persona.organisationRole)}
                {persona.memberships.length > 0 && " · " + [...new Set(persona.memberships.map(member => roleLabel(member.role)))].join(", ")}<br />
                {labels[persona.accountState]}</p>
              {persona.switchEligibility === "normal-login" && persona.userId !== user.id &&
                <button type="button" className="secondary" disabled={sessionWritePending}
                  onClick={() => switchTo(persona)}>Switch to {persona.displayName}</button>}
            </li>)}
          </ul>
          {personas?.length === 0 && <p role="status">No matching personas.</p>}
        </> : <p role="status">QA fixture context unavailable. Refresh the panel to try again.</p>)}
        {tab === "Workspaces" && (workspaces?.length ? <ul>
          {workspaces.map(item => <li key={item.id}>
            <button type="button" className="secondary" disabled={item.id === workspace?.id}
              onClick={() => selectWorkspace(item.id)}>{item.name}</button>
            <p>{item.id === workspace?.id && "Selected · "}
              {item.access.membershipRole ? roleLabel(item.access.membershipRole) : "no workspace membership"}
              {!item.access.canAccessResources && " · administrative visibility only"}</p>
          </li>)}
        </ul> : <p role="status">{workspaces ? "No accessible workspaces." : "Workspace access unavailable."}</p>)}
        {(tab === "Scenarios" || tab === "Clock" || tab === "Faults") && <>
          <ControlStatus control={control} />
          {data && <fieldset className="stack lab-controls" disabled={control.busy} aria-label={tab + " controls"}>
            {tab === "Scenarios" && <>
              <ScenarioLibrary data={data} onLoad={scenario => setReview({
                command: { ...controlPin(data), operation: "load", id: scenario.id }, name: scenario.name
              })} />
              <button type="button" className="secondary" onClick={() => setReview({
                command: { ...controlPin(data), operation: "reset" }, name: current?.name ?? data.current
              })}>Reset current scenario</button>
            </>}
            {tab === "Clock" && <OperationalClock data={data} send={control.send} client={client} userId={user.id}
              workspace={agentWorkspace} navigate={navigate} canNavigate={canNavigate} />}
            {tab === "Faults" && <SyntheticFaults data={data} send={control.send} />}
            <button type="button" className="secondary" onClick={control.refresh}>Refresh control state</button>
          </fieldset>}
          {!context && !control.denied && <p>QA fixture context unavailable. Reopen DEVUI to retry.</p>}
        </>}
        {tab === "Debug" && (debug ? <>
          <p>Preparation records what this generation seeded. Current access follows the application’s authorization checks.</p>
          <button type="button" onClick={() => void copyDebug()}>Copy debug context</button>
          {copyStatus && <p role="status">{copyStatus}</p>}
          <pre>{JSON.stringify(debug, null, 2)}</pre>
          {data && <><h3>Recent control activity</h3><ControlActivity data={data} /></>}
        </> : <p role="status">Generation context unavailable. Refresh the panel to try again.</p>)}
      </div>
      {review && !control.denied && <ReplacementDialog review={review} busy={control.busy}
        send={control.send} onClose={() => setReview(undefined)} />}
    </section>}
  </aside>;
}
