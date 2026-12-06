import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { GitHubDiscoveryPage, GitHubManagedStatus, GitHubManagementCommand } from "@agentcontext/contracts";
import { ErrorMessage } from "./ui";
import { useCurrentRead } from "./current-connector-read";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Props = { client: AgentContextApiClient; workspace?: Workspace; workspaces: Workspace[]; live: boolean };
type Callback = { state: string; installationId: number };
const callbackKey = "agentcontext.github-setup";
const statusLabel: Record<GitHubManagedStatus["progress"], string> = {
  awaiting_material: "Awaiting credential", awaiting_callback: "Awaiting installation", selecting: "Choose and verify repositories",
  verified_inactive: "Verified, awaiting workspace enrollment", enrolled: "Enrolled, awaiting activation", activated: "Active",
  reverification_required: "Verification required", disabled: "Disabled"
};
function setupLabel(setup: GitHubManagedStatus) {
  if (setup.credentialStatus === "expired") return "Credential expired";
  if (setup.progress !== "activated") return statusLabel[setup.progress];
  if (setup.credentialStatus === "revoked") return "Credential revoked";
  if (setup.credentialStatus === "unavailable") return "Operational connector unavailable";
  return setup.shares.some(share => share.usable) ? statusLabel.activated : "No usable workspace scope";
}

function scopeLabel(share: GitHubManagedStatus["shares"][number]) {
  if (share.status !== "active") return share.status;
  if (!share.usable) return "enrolled";
  return share.revision > 1 ? "restricted" : "active";
}

const pin = (setup: GitHubManagedStatus) => ({ setupRevision: setup.setupRevision, accessRevision: setup.accessRevision });

/** The protected callback redirects to this fixed fragment. Remove it before any API request. */
export function readGitHubReturn() {
  const prefix = "#github-installation?";
  if (!location.hash.startsWith(prefix)) return null;
  const query = new URLSearchParams(location.hash.slice(prefix.length));
  history.replaceState(history.state, "", location.pathname);
  const id = sessionStorage.getItem(callbackKey);
  sessionStorage.removeItem(callbackKey);
  const state = query.get("state");
  const installationId = Number(query.get("installation_id"));
  if (!id || !state || !/^[a-f\d]{64}$/u.test(state) || !Number.isSafeInteger(installationId) || installationId <= 0) {
    return { id: null, callback: null };
  }
  return { id, callback: { state, installationId } };
}

export default function GitHubManagementPanel({ client, workspace, workspaces, live, returned }: Props & {
  returned?: ReturnType<typeof readGitHubReturn>;
}) {
  const workspaceId = workspace?.id;
  const scope = workspaceId ? { workspaceId } : {};
  const [after, setAfter] = useState<string>();
  const [selected, select] = useState<string | null>(returned?.id ?? null);
  const [expiry, setExpiry] = useState("");
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const attempt = useRef<{ operationId: string; expiry: string } | null>(null);
  const cache = useQueryClient();
  const key = ["github-management", workspaceId ?? "organisation"];
  const list = useQuery({ queryKey: [...key, after], retry: false, gcTime: 0,
    queryFn: ({ signal }) => client.listGitHubSetups({ ...scope, ...(after && { after }) }, signal) });
  const current = useCurrentRead([...key, selected ?? ""], !!selected, signal => client.inspectGitHubSetup(scope, selected!, signal));
  const refresh = async () => { await Promise.all([cache.invalidateQueries({ queryKey: key }), current.refetch()]); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setFailure(undefined);
    if (!attempt.current || attempt.current.expiry !== expiry) attempt.current = { operationId: crypto.randomUUID(), expiry };
    const operationId = attempt.current.operationId;
    try {
      const setup = await client.createGitHubSetup(scope, workspaceId
        ? { authentication: "github-fine-grained-token", operationId, expiresAt: new Date(expiry).getTime() }
        : { authentication: "github-installation", operationId });
      select(setup.id);
      setAfter(undefined);
      attempt.current = null;
      await cache.invalidateQueries({ queryKey: key });
    } catch (error) { setFailure(error); }
    finally { setCreating(false); }
  };
  return <section className="card stack">
    <h3>{workspaceId ? "Independent GitHub connector" : "Managed GitHub App"}</h3>
    <p>{workspaceId ? "Your credential belongs to you and applies to this workspace." :
      "Connect the approved organisation installation, then share an explicit subset of verified repositories with each workspace."}</p>
    {!live && <p>Fixture mode uses synthetic repositories and credentials.</p>}
    {returned?.id === null && <p role="alert">Installation did not return a valid setup. Open the setup and begin installation again.</p>}
    <form className="stack" onSubmit={event => { void submit(event); }}>
      {workspaceId && <>
        <p>Create a fine-grained token for the approved resource owner. Select private repositories and grant Metadata and Contents read access.
          Use an expiry within organisation policy. Your organisation may require approval before private access works.
          This setup accepts fine-grained tokens for private repositories.</p>
        <a href="https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens"
          target="_blank" rel="noreferrer">GitHub fine-grained token instructions</a>
        <label>Credential expiration (local time)<input type="datetime-local" required value={expiry} onChange={event => setExpiry(event.target.value)} /></label>
      </>}
      <button disabled={creating}>Create GitHub setup</button>
    </form>
    {failure != null && <p role="status">Check the setup list before starting a different request. Retrying the same expiry recovers this attempt.</p>}
    <ErrorMessage error={failure || list.error || current.error} />
    {list.data?.setups.map(setup => <button type="button" className="secondary" key={setup.id} aria-pressed={selected === setup.id}
      onClick={() => select(setup.id)}>{setup.id} · {setupLabel(setup)}</button>)}
    <div>{after && <button type="button" onClick={() => setAfter(undefined)}>First page</button>}
      {list.data?.next && <button type="button" onClick={() => setAfter(list.data?.next ?? undefined)}>Next page</button>}</div>
    {current.data && <SetupControls key={current.data.id} setup={current.data} client={client} live={live} refresh={refresh}
      workspaceId={workspaceId} workspaces={workspaces} onReplacement={select} returned={returned?.id === current.data.id ? returned.callback : null} />}
  </section>;
}

function SetupControls({ client, setup, workspaceId, workspaces, live, refresh, returned, onReplacement }: {
  client: AgentContextApiClient; setup: GitHubManagedStatus; workspaceId: string | undefined;
  workspaces: Workspace[]; live: boolean; refresh: () => Promise<void>; returned: Callback | null; onReplacement: (id: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [failure, setFailure] = useState<unknown>();
  const [callback, setCallback] = useState(returned);
  const [discovery, setDiscovery] = useState<GitHubDiscoveryPage>();
  const [choice, setChoice] = useState<number[]>(setup.selected);
  const [choiceRevision, setChoiceRevision] = useState(() => setup.accessRevision);
  const [target, setTarget] = useState(workspaceId ?? "");
  const [shareChoice, setShareChoice] = useState<number[]>([]);
  const [shareRevision, setShareRevision] = useState<number>();
  const [replacementExpiry, setReplacementExpiry] = useState("");
  const replacementAttempt = useRef<{ expiry: string; operationId: string } | null>(null);
  const share = setup.shares.find(item => item.workspaceId === target);
  const scope = workspaceId ? { workspaceId } : {};
  const choosing = ["selecting", "verified_inactive", "reverification_required"].includes(setup.progress);
  const enrolled = setup.progress === "enrolled" || setup.progress === "activated";
  const expired = setup.credentialStatus === "expired";
  const inconsistent = setup.progress === "activated" && (setup.credentialStatus === "unavailable" ||
    (setup.credentialStatus === "active" && setup.shares.some(item => item.status === "unavailable")));
  const scopeActions = setup.sharesComplete && !inconsistent && !expired && setup.credentialStatus !== "revoked";
  const retirementWorkspace = share?.workspaceId ?? setup.shares[0]?.workspaceId;
  const execute = async (run: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setFailure(undefined);
    try { await run(); }
    catch (error) { setFailure(error); }
    finally { busy.current = false; setPending(false); }
  };
  const command = (input: GitHubManagementCommand) => execute(async () => {
    const outcome = await client.operateGitHubSetup(scope, setup.id, input);
    if (outcome.kind === "discovery") setDiscovery(outcome.result);
    if (outcome.kind === "fixture-installation" && !live) {
      setCallback({ state: outcome.state, installationId: outcome.installationId });
    }
    if (outcome.kind === "installation" && live) {
      sessionStorage.setItem(callbackKey, setup.id);
      location.assign(outcome.url);
    }
    if (input.operation === "complete-installation") setCallback(null);
    if (outcome.kind === "status" && input.operation === "select") setChoiceRevision(outcome.setup.accessRevision);
    if (outcome.kind === "status" && (input.operation === "enroll" || input.operation === "restrict")) {
      setShareRevision(outcome.setup.shares.find(item => item.workspaceId === target)?.revision);
    }
    if (outcome.kind === "status" && input.operation === "prepare-replacement") onReplacement(outcome.setup.id);
    if (outcome.kind !== "discovery") await refresh();
  });
  const submitPat = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!workspaceId || busy.current) return;
    const form = event.currentTarget;
    const token = live ? new FormData(form).get("token") : "github_pat_" + "fixture".repeat(5);
    form.reset();
    if (typeof token !== "string") return;
    if (live && location.protocol !== "https:") {
      setFailure(new Error("Protected credential submission requires HTTPS"));
      return;
    }
    void execute(async () => {
      try { await client.submitGitHubPat(workspaceId, setup.id, { ...pin(setup), token }); }
      catch { throw new Error("Credential submission was unsuccessful. Reload the setup to check whether admission completed."); }
      await refresh();
    });
  };
  const checkboxList = (ids: number[], selected: number[], set: (choice: number[]) => void) => ids.map(id =>
    <label key={id}><input type="checkbox" checked={selected.includes(id)}
      onChange={event => set(event.target.checked ? [...selected, id] : selected.filter(value => value !== id))} />
      {discovery?.repositories.find(repo => repo.id === id)?.fullName ?? "Repository " + id}</label>);
  return <article className="stack">
    <h4>GitHub setup {setup.id}</h4>
    <p role="status">{setupLabel(setup)} · {setup.selected.length} selected</p>
    <p>Credential status {setup.credentialStatus}. Current upstream reachability is unconfirmed.</p>
    {setup.selected.length > 0 && <p>Selected repositories {setup.selected.join(", ")}</p>}
    {setup.verifiedRepositoryIds.length > 0 && <p>Last verified coverage {setup.verifiedRepositoryIds.join(", ")}</p>}
    {!setup.sharesComplete && <p role="status">Additional workspace records exist. Scope changes require a complete view.</p>}
    {setup.shares.length > 0 && <ul aria-label="Workspace access">{setup.shares.map(item => <li key={item.workspaceId}>
      {workspaces.find(ws => ws.id === item.workspaceId)?.name ?? item.workspaceId} · {item.kind === "managed-share" ? "Managed share" : "Independent enrollment"} ·
      {" "}{scopeLabel(item)} · {item.usable ? "Currently usable" : "Unavailable for use"} · Activation revision {item.revision}
      {item.shareRevision !== null && <> · Share revision {item.shareRevision}</>}
      {item.repositoryIds.length > 0 && <> · Repositories {item.repositoryIds.join(", ")}</>}
    </li>)}</ul>}
    {setup.replacesId && <p>Replacement for {setup.replacesId}. After activation, publish a new agent profile version with the replacement binding. Create a new Knowledge Source if the old source is unavailable.</p>}
    {inconsistent && <p role="alert">Current operational scope disagrees with this setup. Reload current status before changing access.</p>}
    {expired && <p>Withdraw local access and schedule credential cleanup to prepare a replacement with fresh verification.</p>}
    {setup.progress === "reverification_required" && <p>Review repository access and verify the exact material before workspace enrollment.</p>}
    <button className="secondary" disabled={pending} onClick={() => void execute(refresh)}>Reload current status</button>
    {setup.verifiedAt && <p>Verified <time dateTime={setup.verifiedAt}>{new Date(setup.verifiedAt).toLocaleString()}</time></p>}
    {setup.expiresAt && <p>Credential expires {new Date(setup.expiresAt).toLocaleString()}</p>}
    <fieldset disabled={pending} className="stack">
      <legend>Setup actions</legend>
      {setup.progress === "awaiting_material" && <>
        {workspaceId ? <form className="stack" onSubmit={submitPat} autoComplete="off">
          {live && <label>Fine-grained personal access token<input name="token" type="password" autoComplete="off" maxLength={256} required /></label>}
          <div><button>{live ? "Submit token securely" : "Submit synthetic token"}</button>{" "}
            {live && <button type="reset" className="secondary">Clear token</button>}</div>
        </form> : <button onClick={() => void command({ operation: "admit-app", ...pin(setup) })}>Load approved App credential</button>}
        <button className="secondary" onClick={() => void command({ operation: "reconcile", ...pin(setup) })}>Recover credential admission</button>
      </>}
      {setup.progress === "awaiting_callback" && <>
        <button onClick={() => void command({ operation: "begin-installation", ...pin(setup) })}>
          {live ? "Open approved GitHub App installation" : "Begin fixture installation"}</button>
        {callback && <button onClick={() => void command({ operation: "complete-installation", ...callback })}>Confirm installation</button>}
      </>}
      {choosing && !expired && <>
        <button onClick={() => void command({ operation: "discover", ...pin(setup), page: 1 })}>Discover repositories</button>
        {discovery && <p role="status">{discovery.complete ? "Final discovery page" : "More repositories are available"}</p>}
        {discovery?.next && <button onClick={() => void command({ operation: "discover", ...pin(setup), page: discovery.next! })}>Next repository page</button>}
        {discovery && <fieldset><legend>Repository selection</legend>
          {checkboxList([...new Set([...discovery.repositories.map(repo => repo.id), ...choice])], choice, setChoice)}
          {choiceRevision !== setup.accessRevision && <button type="button" className="secondary" onClick={() => {
            setChoice(setup.selected); setChoiceRevision(setup.accessRevision);
          }}>Reload changed repository selection</button>}
          <button disabled={choiceRevision !== setup.accessRevision}
            onClick={() => void command({ operation: "select", ...pin(setup), repositoryIds: choice })}>Save repository selection</button>
        </fieldset>}
        {setup.progress === "selecting" && <button disabled={!setup.selected.length}
          onClick={() => void command({ operation: "verify", ...pin(setup) })}>Verify selected repositories</button>}
      </>}
      {(setup.progress === "verified_inactive" || enrolled) && <>
        {!workspaceId && <label>Share workspace<select value={target} onChange={event => {
          const id = event.target.value;
          setTarget(id);
          const selection = setup.shares.find(item => item.workspaceId === id);
          setShareChoice(selection?.repositoryIds ?? []);
          setShareRevision(selection?.revision);
        }}><option value="">Select workspace</option>{workspaces.filter(item => item.connectorAccessMode === "managed" && item.status === "active")
          .map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
        {target && <>
          <p>Workspace scope {share ? scopeLabel(share) : "pending"}</p>
          {!workspaceId && <fieldset><legend>Workspace repositories</legend>
            {checkboxList(share?.repositoryIds ?? setup.selected, shareChoice, setShareChoice)}
          </fieldset>}
          {!share && <button disabled={!scopeActions || (!workspaceId && !shareChoice.length)} onClick={() => void command({
            operation: "enroll", ...pin(setup), workspaceId: target, repositoryIds: workspaceId ? setup.selected : shareChoice
          })}>Enroll workspace</button>}
          {share?.status === "active" && !workspaceId && shareRevision !== share.revision &&
            <button type="button" className="secondary" onClick={() => {
              setShareChoice(share.repositoryIds); setShareRevision(share.revision);
            }}>Reload changed workspace share</button>}
          {share?.status === "active" && !workspaceId && <button disabled={!scopeActions || shareRevision !== share.revision}
            onClick={() => void command({ operation: "restrict",
            workspaceId: target, expectedRevision: share.revision, repositoryIds: shareChoice })}>Restrict workspace share</button>}
          {share?.status === "active" && setup.progress === "enrolled" && <button disabled={!scopeActions} onClick={() => void command({
            operation: "activate", ...pin(setup), workspaceId: target
          })}>Activate GitHub connector</button>}
        </>}
      </>}
      {!enrolled && setup.progress !== "disabled" && <button className="secondary" onClick={() => {
        if (window.confirm("Abandon this pending GitHub setup?")) void command({ operation: "abandon", ...pin(setup) });
      }}>Abandon setup</button>}
      {enrolled && retirementWorkspace && setup.credentialRevision !== null && <button disabled={!setup.sharesComplete || inconsistent} className="secondary" onClick={() => {
        if (window.confirm("Withdraw local GitHub connector access?")) void command({ operation: "revoke", ...pin(setup),
          workspaceId: retirementWorkspace, credentialRevision: setup.credentialRevision! });
      }}>Withdraw connector access</button>}
      {setup.progress === "disabled" && (retirementWorkspace && setup.credentialRevision !== null
        ? <><button disabled={!setup.sharesComplete} className="secondary" onClick={() => void command({ operation: "cleanup", ...pin(setup),
          workspaceId: retirementWorkspace, credentialRevision: setup.credentialRevision! })}>Schedule credential cleanup</button>
        {!workspaceId && <button disabled={!setup.sharesComplete} className="secondary" onClick={() => void command({ operation: "release", ...pin(setup),
          workspaceId: retirementWorkspace, credentialRevision: setup.credentialRevision! })}>Release installation for replacement</button>}</>
        : <button className="secondary" onClick={() => void command({ operation: "retire", ...pin(setup) })}>Retire abandoned material</button>)}
      {!live && setup.replacementAvailable && <form className="stack" onSubmit={event => {
        event.preventDefault();
        if (!window.confirm("Start a fresh GitHub setup? Existing agents and sources will keep their current bindings.")) return;
        if (!replacementAttempt.current || replacementAttempt.current.expiry !== replacementExpiry) {
          replacementAttempt.current = { expiry: replacementExpiry, operationId: crypto.randomUUID() };
        }
        void command({ operation: "prepare-replacement", ...pin(setup), operationId: replacementAttempt.current.operationId,
          expiresAt: workspaceId ? new Date(replacementExpiry).getTime() : null });
      }}>
        {workspaceId && <label>Replacement credential expiration (local time)<input
          type="datetime-local" required value={replacementExpiry} onChange={event => setReplacementExpiry(event.target.value)} /></label>}
        <button>{workspaceId ? "Replace credential" : "Prepare replacement installation"}</button>
      </form>}
      {live && setup.progress === "disabled" && <p>Protected replacement requires approved configuration and workload wiring.</p>}
    </fieldset>
    {failure != null && <p role="status">Reload current status to check whether the operation took effect.</p>}
    <ErrorMessage error={failure} />
  </article>;
}
