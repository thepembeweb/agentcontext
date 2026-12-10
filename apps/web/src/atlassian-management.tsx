import { useRef, useState, type FormEvent } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { atlassianFixtureConsentPath, atlassianManagementCommand, type AtlassianManagementCommand, type AtlassianManagementOutcome } from "@agentcontext/contracts";
import {
  atlassianProductForProfile, atlassianScopesByProfile, confluenceTreeOAuthProfile, jiraTaskCreationOAuthProfile,
  type AtlassianOAuthProfile, type AtlassianSetupStatus
} from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSelection } from "@agentcontext/contracts/atlassian-verification";
import type { AtlassianReturn } from "./atlassian-return";
import { useCurrentRead } from "./current-connector-read";
import { Dialog, ErrorMessage } from "./ui";
import AtlassianJiraTask from "./atlassian-jira-task";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Sites = Extract<AtlassianManagementOutcome, { kind: "sites" }>["result"];
type Account = Extract<AtlassianManagementOutcome, { kind: "account" }>["result"];
type Resources = Extract<AtlassianManagementOutcome, { kind: "resources" }>["result"];
type Operate = (command: AtlassianManagementCommand) => Promise<AtlassianManagementOutcome | undefined>;

const productNames = { jira: "Jira", confluence: "Confluence" } as const;
const profileLabels: Record<AtlassianOAuthProfile, string> = {
  jira: "Jira project reads",
  [jiraTaskCreationOAuthProfile]: "Jira project reads and governed Task creation",
  "confluence-spaces": "Confluence spaces",
  "confluence-pages": "Confluence spaces and individual pages",
  [confluenceTreeOAuthProfile]: "Confluence page trees"
};
const statusLabels: Record<AtlassianSetupStatus["progress"], string> = {
  pending: "Waiting for consent",
  awaiting_authorization: "Waiting for the OAuth callback",
  exchanging: "Authorization exchange in progress",
  material_recovery_required: "Credential storage needs recovery",
  site_selection: "Choose an account and site",
  resource_selection: "Select and verify resources",
  verified_inactive: "Verified and awaiting activation",
  operational: "Enrollment active",
  authorization_denied: "Consent declined",
  exchange_unknown: "Authorization exchange outcome unknown",
  grant_conflict: "Grant already reserved or cleanup required",
  reauthorization_required: "Fresh consent required or enrollment revoked",
  abandoned: "Enrollment abandoned"
};

const pin = ({ id, setupRevision, accessRevision }: AtlassianSetupStatus) => ({ id, setupRevision, accessRevision });
const date = (value: number | null) => value === null ? "None recorded" : new Date(value).toLocaleString();

function selectionLabel(selection: AtlassianSelection | null) {
  if (!selection) return "None";
  if (selection.product === "jira") return "Projects " + selection.projectIds.join(", ");
  const scope = selection.selection;
  if (scope.kind === "spaces") return "Spaces " + scope.spaceIds.join(", ");
  return (scope.kind === "page-tree" ? "Tree root " : "Page ") + scope.pageId + " in space " + scope.spaceId;
}

function authorize(url: string) {
  const target = new URL(url);
  if (target.origin !== window.location.origin || target.pathname !== atlassianFixtureConsentPath || target.username || target.password) {
    throw new Error("The protected workload returned an invalid authorization address.");
  }
  window.location.assign(target.href);
}

export default function AtlassianManagement({ client, workspace, returned, consumeReturn, navigate, openSources, showApprovals, showAudit }: {
  client: AgentContextApiClient; workspace: Workspace; returned: AtlassianReturn | null; consumeReturn: () => void;
  navigate: (page: string) => void; openSources: (connectorId: string) => void; showApprovals: boolean; showAudit: boolean;
}) {
  const [after, setAfter] = useState<string>();
  const [profile, setProfile] = useState<AtlassianOAuthProfile>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [focusId, setFocusId] = useState<string>();
  const busy = useRef(false);
  const createAttempt = useRef<{ profile: AtlassianOAuthProfile; operationId: string } | null>(null);
  const enabled = workspace.access.canAccessResources;
  const canCreate = workspace.connectorAccessMode === "independent" && workspace.access.independentConnectorsAllowed &&
    workspace.access.permissions.includes("connector:update");
  const current = useCurrentRead(["atlassian", workspace.id, after ?? ""], enabled,
    signal => client.listAtlassianSetups(workspace.id, after, signal),
    { maxAgeMs: 7000, pollMs: 3000, pollInBackground: false, refreshOnFocus: true });
  const page = current.data;
  const confluence = page?.setups.filter(setup => setup.product === "confluence") ?? [];
  const sourceStatus = useCurrentRead(["atlassian-sources", workspace.id], workspace.type === "knowledge" &&
    confluence.some(setup => setup.progress === "operational" && setup.management === "available"), signal => client.listSources(workspace.id, signal),
    { maxAgeMs: 7000, pollMs: 3000, pollInBackground: false, refreshOnFocus: true });
  const sourceInventory = sourceStatus.data;
  const chosen = profile && page?.profiles.includes(profile) ? profile : page?.profiles[0];

  const perform: Operate = async input => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(undefined);
    try {
      const parsed = atlassianManagementCommand.safeParse(input);
      if (!parsed.success) throw new Error("Check the selected Atlassian account, site or resource.");
      const result = await client.operateAtlassianSetup(workspace.id, parsed.data);
      if (result.kind === "setup" || result.kind === "authorization") {
        await current.refetch();
      }
      return result;
    } catch (failure) { setError(failure); await current.refetch(); }
    finally { busy.current = false; setPending(false); }
  };

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!chosen || !canCreate) return;
    if (createAttempt.current?.profile !== chosen) createAttempt.current = { profile: chosen, operationId: crypto.randomUUID() };
    const result = await perform({ operation: "create", ...createAttempt.current });
    if (result?.kind === "setup") {
      createAttempt.current = null;
      setAfter(undefined);
      setFocusId(result.setup.id);
    }
  }

  async function finish() {
    if (!returned || !("handle" in returned) || returned.workspace !== workspace.id) return;
    consumeReturn();
    const result = await perform({ operation: "continue-callback", handle: returned.handle });
    if (result?.kind === "setup") setFocusId(result.setup.id);
  }

  return <section className="stack" aria-label="Atlassian management">
    <h2>Atlassian</h2>
    <p>Manage the Jira and Confluence permissions granted to your workspace. Each enrollment has its own account, site and resource verification.</p>
    <p className="notice">Protected activation is available in deterministic installations. Managed Atlassian authentication and live operations remain gated.</p>
    {returned && ("invalid" in returned || returned.workspace !== workspace.id) &&
      <p role="alert">The OAuth return is unavailable for this workspace. Open the enrollment to check its status.</p>}
    {returned && "handle" in returned && returned.workspace === workspace.id &&
      <button type="button" disabled={pending} onClick={() => void finish()}>Continue Atlassian authorization</button>}
    {!enabled && <p>Select a workspace where you have resource access.</p>}
    {enabled && <button type="button" className="secondary" disabled={current.isFetching || pending} onClick={() => void current.refetch()}>Refresh Atlassian status</button>}
    {enabled && !canCreate && <p>Starting an enrollment requires an Independent workspace and current connector management access.</p>}
    {current.isPending && enabled && <p role="status">Loading Atlassian status…</p>}
    <ErrorMessage error={error || current.error} />
    {page && <>
      <p>Atlassian OAuth application <strong>{page.applicationId}</strong></p>
      <div className="panel-grid">
        {(["jira", "confluence"] as const).map(product => <article className="card stack" key={product}>
          <h3>{productNames[product]}</h3>
          {page.setups.some(setup => setup.product === product)
            ? page.setups.filter(setup => setup.product === product).map(setup => <Enrollment key={JSON.stringify(pin(setup))}
              setup={setup} initiallyOpen={focusId === setup.id} activate={page.activationAvailable}
              pending={pending} canChange={canCreate && setup.management === "available"} restricted={setup.management === "restricted"} operate={command => { setFocusId(setup.id); return perform(command); }} />)
            : <p>No {productNames[product]} enrollments on this page.</p>}
        </article>)}
      </div>
      {(after !== undefined || page.next !== null) && <div className="actions">
        {after !== undefined && <button className="secondary" onClick={() => setAfter(undefined)}>First enrollments</button>}
        {page.next !== null && <button className="secondary" onClick={() => setAfter(page.next ?? undefined)}>More enrollments</button>}
      </div>}
      {workspace.type === "knowledge" && confluence.some(setup => setup.progress === "operational" && setup.management === "available") &&
        <section className="card stack" aria-label="Confluence Knowledge Sources">
          <h3>Confluence Knowledge Sources</h3>
          <ErrorMessage error={sourceStatus.error} />
          {sourceInventory && confluence.filter(setup => setup.progress === "operational" && setup.management === "available").map(setup => {
            const sources = sourceInventory.filter(source => source.type === "confluence" && source.connectorId === setup.id);
            return <div key={setup.id}>
              <h4>Site {setup.cloudId}</h4>
              {sources.length ? <ul>{sources.map(source => <li key={source.id}>
                {source.name} · {source.syncStatus === "syncing" ? "Continuation pending" : source.syncStatus}
                {" · "}{source.currentSnapshotIds.length} current snapshots
                {" · Last successful sync "}{source.lastSuccessfulSyncAt ? new Date(source.lastSuccessfulSyncAt).toLocaleString() : "not recorded"}
              </li>)}</ul> : <p>No sources use this enrollment.</p>}
              <button className="secondary" onClick={() => openSources(setup.id)}>Manage sources for this enrollment</button>
            </div>;
          })}
        </section>}
      {canCreate && chosen && <form className="card stack" onSubmit={event => void create(event)}>
        <h3>Start an enrollment</h3>
        <label>Product and permission profile<select value={chosen} onChange={event => {
          const selected = page.profiles.find(item => item === event.target.value);
          if (selected) setProfile(selected);
        }}>
          {page.profiles.map(item => <option key={item} value={item}>{profileLabels[item]}</option>)}
        </select></label>
        <p>Requested permissions include {atlassianScopesByProfile[chosen].join(", ")} and offline access for protected credential renewal.</p>
        {chosen === jiraTaskCreationOAuthProfile && <p>Task creation also requires organisation opt-in, current project permission and exact human approval.</p>}
        <button disabled={pending}>Start {productNames[atlassianProductForProfile(chosen)]} setup</button>
      </form>}
    </>}
    {workspace.type === "agent" && (page?.jiraTasksAvailable ?? current.lastValue?.jiraTasksAvailable) &&
      <AtlassianJiraTask available={page?.jiraTasksAvailable === true} pending={pending} operate={perform}
        enrollments={page?.setups.filter(setup => setup.profile === jiraTaskCreationOAuthProfile &&
          setup.progress === "operational" && setup.management === "available") ?? []} />}
    <div className="card stack">
      <h3>Knowledge and governance</h3>
      {workspace.type === "knowledge" ? <div className="actions">
        <button className="secondary" onClick={() => navigate("Knowledge Sources")}>Knowledge Sources</button>
        <button className="secondary" onClick={() => navigate("Knowledge Refinery")}>Knowledge Refinery</button>
        <button className="secondary" onClick={() => navigate("Collections")}>Collections and publication review</button>
      </div> : <p>Select a Knowledge workspace to manage Confluence sources, Refinery outputs and publication reviews.</p>}
      <div className="actions">
        {showApprovals && <button className="secondary" onClick={() => navigate("Approval Inbox")}>Approval Inbox</button>}
        {showAudit && <button className="secondary" onClick={() => navigate("Audit logs")}>Audit logs</button>}
      </div>
    </div>
  </section>;
}

function Enrollment({ setup, initiallyOpen, activate, pending, canChange, restricted, operate }: {
  setup: AtlassianSetupStatus; initiallyOpen: boolean; activate: boolean; pending: boolean; canChange: boolean; restricted: boolean; operate: Operate;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [sites, setSites] = useState<Sites>();
  const [cloudId, setCloudId] = useState("");
  const [account, setAccount] = useState<Account>();
  const [resources, setResources] = useState<Resources>();
  const [confirmRetirement, setConfirmRetirement] = useState(false);
  const [redirectError, setRedirectError] = useState<unknown>();
  const current = pin(setup);
  const canBegin = ["pending", "awaiting_authorization", "authorization_denied", "exchange_unknown", "reauthorization_required"]
    .includes(setup.progress) && setup.retirement !== "due";
  const selectable = ["site_selection", "resource_selection", "verified_inactive"].includes(setup.progress);
  const recoverable = ["exchanging", "material_recovery_required", "site_selection", "resource_selection"].includes(setup.progress);
  type Lifecycle = Extract<AtlassianManagementCommand, { operationId: string }>;
  type LifecycleAction = Exclude<Lifecycle["operation"], "create" | "select-site" | "select-resources" | "prepare-jira-task">;
  const run = (operation: LifecycleAction) => operate({ operation, ...current, operationId: crypto.randomUUID() });
  async function begin() {
    setRedirectError(undefined);
    const result = await run("begin");
    if (result?.kind !== "authorization") return;
    try {
      if (!result.result.authorizationUrl) throw new Error("The authorization request is no longer available. Refresh the enrollment.");
      authorize(result.result.authorizationUrl);
    } catch (failure) { setRedirectError(failure); }
  }
  async function discover(page?: { spaceId: string; pageId: string }) {
    setResources(previous => page && previous?.product === "confluence" ? { ...previous, page: null } : undefined);
    const result = await operate({ operation: "discover-resources", ...current, ...(page && { page }) });
    if (result?.kind === "resources") setResources(result.result);
  }

  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{profileLabels[setup.profile]} · {restricted ? "Access restricted" : statusLabels[setup.progress]}</summary>
    {restricted && <p role="status">Current authority restricts this enrollment. Retirement may still be available.</p>}
    <dl className="detail-list">
      <dt>Enrollment</dt><dd>{setup.id}</dd>
      <dt>Atlassian account</dt><dd>{setup.accountId ?? "Awaiting account selection"}</dd>
      <dt>Cloud site</dt><dd>{setup.cloudId ?? "Awaiting site selection"}</dd>
      <dt>Resource selection</dt><dd>{selectionLabel(setup.selection)}</dd>
      <dt>Last verification</dt><dd>{date(setup.verifiedAt)}</dd>
      <dt>Recorded access expiry</dt><dd>{date(setup.accessExpiresAt)}</dd>
      <dt>Revisions</dt><dd>Setup {setup.setupRevision}, access {setup.accessRevision}, configuration {setup.configurationRevision}</dd>
      <dt>Retirement</dt><dd>{setup.retirement === "due" ? "Cleanup required" : setup.retirement === "scheduled" ? "Cleanup scheduled" : "None recorded"}</dd>
      <dt>Scope profile</dt><dd>{atlassianScopesByProfile[setup.profile].join(", ")}</dd>
    </dl>
    {setup.progress === "operational" && <p>Revoke the active enrollment and give fresh consent to change its site or scope. Start a new enrollment to select a different account.</p>}
    <ErrorMessage error={redirectError} />
    <div className="actions">
      {canChange && canBegin && <button disabled={pending} onClick={() => void begin()}>
        {setup.progress === "pending" ? "Continue to Atlassian consent" : "Start fresh consent"}
      </button>}
      {canChange && recoverable && <button className="secondary" disabled={pending} onClick={() => void run("recover")}>Check enrollment recovery</button>}
      {canChange && selectable && <button className="secondary" disabled={pending} onClick={async () => {
        setSites(undefined); setCloudId(""); setAccount(undefined);
        const result = await operate({ operation: "discover-sites", ...current });
        if (result?.kind === "sites") setSites(result.result);
      }}>{setup.cloudId ? "Discover sites for a change" : "Find eligible sites"}</button>}
      {canChange && selectable && setup.cloudId && <button className="secondary" disabled={pending} onClick={() => void discover()}>Discover authorized resources</button>}
      {canChange && setup.selection && selectable && <button className="secondary" disabled={pending} onClick={() => void run("verify")}>Verify selected resources</button>}
      {canChange && setup.progress === "verified_inactive" && activate && <button disabled={pending} onClick={() => void run("activate")}>Activate deterministic enrollment</button>}
      {setup.progress === "verified_inactive" && !activate && <p>Activation is unavailable in this installation.</p>}
      {setup.retirement === "due" && <button className="secondary" disabled={pending} onClick={() => void run("recover-retirement")}>Recover retirement</button>}
      {setup.progress !== "abandoned" && <button className="secondary" disabled={pending} onClick={() => setConfirmRetirement(true)}>
        {setup.accountId ? "Revoke enrollment" : "Abandon setup"}
      </button>}
    </div>
    {sites && <fieldset className="stack" disabled={pending}>
      <legend>Account and site selection</legend>
      {sites.sites.length === 0 ? <p>The provider returned no eligible sites for this profile.</p> : <>
        <label>Eligible cloud site<select value={cloudId} onChange={event => { setCloudId(event.target.value); setAccount(undefined); }}>
          <option value="">Choose a site</option>
          {sites.sites.map(site => <option key={site.cloudId} value={site.cloudId}>{site.name} ({site.cloudId})</option>)}
        </select></label>
        <button disabled={!cloudId} onClick={async () => {
          setAccount(undefined);
          const result = await operate({ operation: "inspect-account", ...current, cloudId });
          if (result?.kind === "account") setAccount(result.result);
        }}>Check this site’s Atlassian account</button>
        {account && account.cloudId === cloudId && <>
          <p>Confirm account <strong>{account.accountId}</strong> and site <strong>{account.cloudId}</strong>.</p>
          <button onClick={() => void operate({ operation: "select-site", ...current, ...account, operationId: crypto.randomUUID() })}>Confirm account and site</button>
        </>}
      </>}
    </fieldset>}
    {resources && <ResourceSelection setup={setup} resources={resources} pending={pending} discover={discover}
      save={selection => void operate({ operation: "select-resources", ...current, selection, operationId: crypto.randomUUID() })} />}
    {confirmRetirement && <Dialog title={setup.accountId ? "Revoke Atlassian enrollment" : "Abandon Atlassian setup"}
      onClose={() => setConfirmRetirement(false)}>
      <p>Existing authorization and verification for this enrollment will be withdrawn. Protected cleanup may still be due.</p>
      <button disabled={pending} onClick={async () => {
        const result = await run(setup.accountId ? "retire" : "abandon");
        if (result) setConfirmRetirement(false);
      }}>{setup.accountId ? "Revoke and retire" : "Abandon setup"}</button>
    </Dialog>}
  </details>;
}

function ResourceSelection({ setup, resources, pending, discover, save }: {
  setup: AtlassianSetupStatus; resources: Resources; pending: boolean;
  discover: (page: { spaceId: string; pageId: string }) => Promise<void>; save: (selection: AtlassianSelection) => void;
}) {
  const previous = setup.selection;
  const [ids, setIds] = useState<string[]>(previous?.product === "jira" ? previous.projectIds :
    previous?.selection.kind === "spaces" ? previous.selection.spaceIds : []);
  const [spaceId, setSpaceId] = useState(previous?.product === "confluence" && previous.selection.kind !== "spaces" ? previous.selection.spaceId : "");
  const [pageId, setPageId] = useState(previous?.product === "confluence" && previous.selection.kind !== "spaces" ? previous.selection.pageId : "");
  const [mode, setMode] = useState<"spaces" | "page" | "page-tree">(setup.profile === confluenceTreeOAuthProfile ? "page-tree" :
    previous?.product === "confluence" && previous.selection.kind === "page" ? "page" : "spaces");
  const choices = resources.product === "jira" ? resources.projects : resources.spaces;
  const available = ids.filter(id => choices.some(item => item.id === id));
  const single = setup.profile === jiraTaskCreationOAuthProfile;
  const page = resources.product === "confluence" && mode !== "spaces" ? resources.page : null;
  const exactPage = page?.id === pageId && page.spaceId === spaceId;

  return <fieldset className="stack" disabled={pending}>
    <legend>{resources.product === "jira" ? "Jira project selection" : "Confluence resource selection"}</legend>
    {!resources.complete && <p role="status">The provider listing is incomplete. Refresh before selecting resources.</p>}
    {resources.product === "confluence" && setup.profile === "confluence-pages" &&
      <label>Selection type<select value={mode} onChange={event => setMode(event.target.value === "page" ? "page" : "spaces")}>
        <option value="spaces">Spaces</option><option value="page">Individual page</option>
      </select></label>}
    {resources.product === "confluence" && mode !== "spaces" ? <>
      <label>Containing space<select value={spaceId} onChange={event => setSpaceId(event.target.value)}>
        <option value="">Choose a space</option>
        {resources.spaces.map(space => <option key={space.id} value={space.id}>{space.name} ({space.key})</option>)}
      </select></label>
      <label>{mode === "page-tree" ? "Tree root page ID" : "Page ID"}<input value={pageId} onChange={event => setPageId(event.target.value)} /></label>
      <button disabled={!spaceId || !pageId || !resources.complete} onClick={() => void discover({ spaceId, pageId })}>Check exact page visibility</button>
      {page && exactPage && <p>Page {page.id} in space {page.spaceId} is visible at version {page.version}.</p>}
    </> : <>
      {choices.map(item => <label key={item.id}>
        <input type={single ? "radio" : "checkbox"} name={setup.id + "-resources"} checked={available.includes(item.id)}
          onChange={event => setIds(single ? [item.id] : event.target.checked ? [...available, item.id] : available.filter(id => id !== item.id))} />
        {item.name} ({item.key})
      </label>)}
      {choices.length === 0 && <p>No eligible resources were returned.</p>}
      {ids.length !== available.length && <p role="status">A previous selection is absent from the current provider results.</p>}
    </>}
    <button disabled={!resources.complete || (resources.product === "jira" || mode === "spaces" ? !available.length : !exactPage)}
      onClick={() => {
        if (resources.product === "jira") save({ product: "jira", projectIds: available });
        else if (mode === "spaces") save({ product: "confluence", selection: { kind: "spaces", spaceIds: available } });
        else if (exactPage) save({ product: "confluence", selection: { kind: mode, spaceId, pageId } });
      }}>Save exact resource selection</button>
  </fieldset>;
}
