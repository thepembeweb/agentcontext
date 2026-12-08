import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { LabSnapshot, QaFixtureContext } from "@agentcontext/contracts";
import type { SessionTransition } from "../App";
import { loadQaContext, qaObservationAgeMs, sameGeneration, switchQaSession } from "./session";
import { useCurrentRead } from "../current-connector-read";
import { controlPin, useScenarioControl, type ScenarioCommand } from "../scenario-control";
import {
  ControlActivity, ControlStatus, OperationalClock, ReplacementDialog, ScenarioLibrary, SyntheticFaults, type ReplacementReview
} from "../scenario-control-fields";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { sessionWriteKey } from "../realm-write";
import { sameRunContext, type RunContext } from "./run-model";
import { transferRun } from "./run-store";
import { QaRunner } from "./runner";
import "./panel.css";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type User = Awaited<ReturnType<AgentContextApiClient["currentUser"]>>;
type Persona = QaFixtureContext["personas"][number];
const allTabs = ["Users", "Workspaces", "Scenarios", "Clock", "Faults", "QA", "Debug"] as const;
const labels = {
  active: "Active fixture",
  suspended: "Suspended fixture · use normal sign-in to test denial",
  "password-change-required": "Temporary password fixture · use normal sign-in"
};
const roleLabel = (role: string) => role.replaceAll("-", " ");

function runContext(fixture: QaFixtureContext | undefined, user: User, workspace: Workspace | undefined): RunContext | undefined {
  const actor = fixture?.personas.find(row => row.userId === user.id && row.email === user.email && row.accountState === "active");
  if (!fixture || fixture.actorId !== user.id || !actor) return;
  const isSeeded = workspace && fixture.personas.some(row => row.memberships.some(member => member.workspaceId === workspace.id));
  return {
    mode: fixture.mode, profile: fixture.profileId, version: fixture.fixtureVersion, generation: fixture.generation,
    revision: fixture.revision, scenario: fixture.scenarioId, actor: user.id, persona: actor.id, aliases: actor.aliases,
    workspace: isSeeded ? workspace.id : null, workspaceName: workspace?.name ?? null,
    workspaceSelection: workspace?.id ?? null,
    resourceAccess: workspace?.access.canAccessResources ?? false,
    workspaceRole: workspace?.access.membershipRole ?? null,
    workspaceStatus: workspace?.status ?? null,
    workspacePermissions: workspace?.access.permissions ?? []
  };
}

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

function matchingControls(context: QaFixtureContext | undefined, controls: LabSnapshot | undefined) {
  if (context && controls?.qa && controls.mode === context.mode &&
      sameGeneration({ ...controls.qa, generation: controls.generation }, context)) return controls;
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
  const fixtureQuery = useCurrentRead(["qa-devui-context", user.id, mode], true, signal => loadQaContext(client, mode, signal), {
    maxAgeMs: qaObservationAgeMs, pollMs: 3000, pollInBackground: false, refreshOnFocus: true
  });
  const cache = useQueryClient();
  const workspacePending = useIsFetching({ queryKey: ["workspaces", user.id], exact: true }) > 0;
  const selectedWorkspaceId = workspace?.id;
  const latestSelection = useRef({ id: selectedWorkspaceId });
  useLayoutEffect(() => { latestSelection.current = { id: selectedWorkspaceId }; }, [selectedWorkspaceId]);
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);
  const openingRequest = useRef(0);
  const [tab, setTab] = useState<(typeof allTabs)[number]>("Users");
  const [search, setSearch] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [review, setReview] = useState<ReplacementReview>();
  const verified = !opening && fixtureQuery.data?.actorId === user.id ? fixtureQuery.data : undefined;
  const control = useScenarioControl({ client, user, enabled: expanded && !!verified, replaceRealm });
  const context = control.replacing ? undefined : verified;
  const data = control.denied ? undefined : matchingControls(context, control.data);
  const current = data?.scenarios.find(scenario => scenario.id === data.current);
  const launcher = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  function collapse() {
    openingRequest.current++;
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

  useEffect(() => {
    if (!context || control.denied) setReview(undefined);
    if (!context) setCopyStatus("");
  }, [context, control.denied]);

  if (!fixtureQuery.lastValue) return null;
  const allowedRunner = !!runContext(fixtureQuery.lastValue, user, undefined);
  const tabs = allTabs.filter(name => name !== "QA" || allowedRunner);
  const owner = context?.personas.find(row => row.userId === context.defaultOwnerId);
  const filter = search.trim().toLowerCase();
  const personas = context?.personas.filter(persona =>
    [persona.displayName, persona.email, persona.purpose, ...persona.aliases].some(value => value.toLowerCase().includes(filter)));
  const titleId = panelId + "-title";
  const debug = context && makeDebugContext(context, user, workspace, data);
  const execution = runContext(context, user, workspaces && workspace);
  const admission = execution && workspaces && !sessionWritePending ? { organisation: user.organisationId, context: execution } : undefined;

  async function verifyRun(expected: NonNullable<typeof admission>, signal: AbortSignal): Promise<RunContext | undefined> {
    if (!currentContext() || !workspaces || cache.isMutating({ mutationKey: sessionWriteKey })) return;
    const selection = latestSelection.current;
    const read = AbortSignal.any([signal, AbortSignal.timeout(qaObservationAgeMs)]);
    const initialWorkspace = (await client.listWorkspaces(read)).find(item => item.id === selection.id);
    const fresh = runContext(await loadQaContext(client, mode, read) ?? undefined, user, initialWorkspace);
    if (!fresh || !sameRunContext(expected.context, fresh)) return;

    // Re-observe the fixture and then the canonical workspace projection before
    // attributing evidence. Membership and permissions can change independently.
    const fixture = await loadQaContext(client, mode, read);
    const finalWorkspace = (await client.listWorkspaces(read)).find(item => item.id === selection.id);
    const confirmed = runContext(fixture ?? undefined, user, finalWorkspace);
    if (!read.aborted && !cache.isMutating({ mutationKey: sessionWriteKey }) && selection === latestSelection.current &&
        confirmed && sameRunContext(fresh, confirmed)) return confirmed;
  }

  function currentContext() {
    return context && fixtureQuery.readLatest() === context ? context : undefined;
  }

  function currentControls() {
    return matchingControls(currentContext(), control.readLatest());
  }

  function send(command: ScenarioCommand) {
    if (currentControls()) control.send(command);
  }

  function switchTo(persona: Persona) {
    const current = currentContext();
    if (!current || sessionWritePending || persona.switchEligibility !== "normal-login" || persona.userId === user.id) return;
    const source = runContext(current, user, workspaces && workspace);
    beginTransition(switchQaSession(user.id, current, persona, () => {
      if (source) transferRun({ organisation: user.organisationId, context: source }, persona.userId);
    }));
  }

  async function copyDebug() {
    if (!debug || !currentContext() || (data && currentControls() !== data)) return;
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
          const request = ++openingRequest.current;
          setOpening(true);
          setExpanded(true);
          void fixtureQuery.refetch({ cancelRefetch: false }).finally(() => {
            if (openingRequest.current === request) setOpening(false);
          });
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
      {context && <div className="qa-devui-runtime" aria-busy={fixtureQuery.isFetching}>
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
        {!context && tab !== "Workspaces" && tab !== "QA" && <p role="status">{control.replacing ? "Checking scenario replacement…" :
          opening || (!fixtureQuery.error && fixtureQuery.isFetching) ? "Checking QA fixture context…" :
          "QA fixture context unavailable. Reopen DEVUI to retry."}</p>}
        {tab === "Users" && context && <>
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
        </>}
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
          {context && <ControlStatus control={control} />}
          {data && <fieldset className="stack lab-controls" disabled={control.busy} aria-label={tab + " controls"}>
            {tab === "Scenarios" && <>
              <ScenarioLibrary data={data} onLoad={scenario => {
                if (currentControls() === data) setReview({
                  command: { ...controlPin(data), operation: "load", id: scenario.id }, name: scenario.name
                });
              }} />
              <button type="button" className="secondary" onClick={() => {
                if (currentControls() === data) setReview({
                  command: { ...controlPin(data), operation: "reset" }, name: current?.name ?? data.current
                });
              }}>Reset current scenario</button>
            </>}
            {tab === "Clock" && <OperationalClock data={data} send={send} client={client} userId={user.id}
              workspace={agentWorkspace} navigate={navigate} canNavigate={canNavigate} />}
            {tab === "Faults" && <SyntheticFaults data={data} send={send} />}
            <button type="button" className="secondary" onClick={control.refresh}>Refresh control state</button>
          </fieldset>}
        </>}
        {tab === "QA" && allowedRunner && <QaRunner admission={admission} checking={opening || fixtureQuery.isFetching || workspacePending || control.replacing || sessionWritePending}
          verify={verifyRun} openSetup={setTab} />}
        {tab === "Debug" && debug && <>
          <p>Preparation records what this generation seeded. Current access follows the application’s authorization checks.</p>
          <button type="button" onClick={() => void copyDebug()}>Copy debug context</button>
          {copyStatus && <p role="status">{copyStatus}</p>}
          <pre>{JSON.stringify(debug, null, 2)}</pre>
          {data && <><h3>Recent control activity</h3><ControlActivity data={data} /></>}
        </>}
      </div>
      {review && context && !control.denied && <ReplacementDialog review={review} busy={control.busy || !data}
        send={send} onClose={() => setReview(undefined)} />}
    </section>}
  </aside>;
}
