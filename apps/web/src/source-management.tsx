import { useCurrentConnectorRead } from "./current-connector-read";
import { ResourceGroupsPanel, GroupPicker } from "./resource-groups";
import { CredentialAccess, useCredentialDisclosure, type CredentialDisclosure } from "./credential-access";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { ErrorMessage } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type Connector = Awaited<ReturnType<AgentContextApiClient["listConnectors"]>>[number];
type Source = Awaited<ReturnType<AgentContextApiClient["listSources"]>>[number];
type SourceInput = Parameters<AgentContextApiClient["createSource"]>[1];
type SourceType = SourceInput["type"];

class WorkspaceAccessLost extends Error {}

export function SourceManagementPanel({ client, workspace, userId, preferredEnrollment }: {
  client: AgentContextApiClient; workspace: Workspace | undefined; userId: string; preferredEnrollment?: string | undefined;
}) {
  const disclosure = useCredentialDisclosure();
  const queryClient = useQueryClient();
  const id = workspace?.id ?? "";
  const enabled = !!workspace && workspace.type === "knowledge" && workspace.access.canAccessResources;
  const [blocked, setBlocked] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  const [selected, setSelected] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sources", id] });
  const mountedScope = useRef<string | undefined>(undefined);
  useEffect(() => {
    mountedScope.current = id;
    return () => {
      mountedScope.current = undefined;
      // React replays effects while preserving observers in development.
      queueMicrotask(() => {
        if (mountedScope.current === id) return;
        void queryClient.cancelQueries({ queryKey: ["sources", id] });
        queryClient.removeQueries({ queryKey: ["sources", id] });
      });
    };
  }, [id, queryClient]);
  const currentWorkspace = useQuery({
    queryKey: ["sources", id, "workspace"], enabled: enabled && !blocked,
    queryFn: async () => {
      const current = (await client.listWorkspaces()).find((item) => item.id === id);
      if (!current || !current.access.canAccessResources || current.type !== "knowledge") throw new WorkspaceAccessLost();
      return current;
    }, refetchInterval: 1000, refetchIntervalInBackground: true
  });
  const connectors = useCurrentConnectorRead(["source-connector-disclosure", id, userId, blocked ? "cleared" : "active"],
    enabled && !blocked && !!currentWorkspace.data && !currentWorkspace.error, () => client.listConnectors(id));
  const sources = useQuery({ queryKey: ["sources", id, "list"], enabled: enabled && !blocked,
    queryFn: () => client.listSources(id), refetchInterval: 1000, refetchIntervalInBackground: true });
  const collections = useQuery({ queryKey: ["sources", id, "collections"], enabled: enabled && !blocked,
    queryFn: () => client.listCollections(id), refetchInterval: 1000, refetchIntervalInBackground: true });
  const notes = useQuery({ queryKey: ["sources", id, "notes"], enabled: enabled && !blocked,
    queryFn: () => client.listQuickNotes(id), refetchInterval: 1000, refetchIntervalInBackground: true });
  const accessLost = currentWorkspace.error instanceof WorkspaceAccessLost ||
    [connectors.error, sources.error, collections.error, notes.error].some((error) =>
      error instanceof AgentContextApiError && (error.details.code === "FORBIDDEN" || error.details.code === "NOT_FOUND"));
  useEffect(() => {
    if (accessLost) setBlocked(true);
  }, [accessLost]);
  useEffect(() => {
    if (!blocked) return;
    let active = true;
    setClearing(true);
    setRefreshError(null);
    const clear = async () => {
      await queryClient.cancelQueries({ queryKey: ["sources", id] });
      queryClient.removeQueries({ queryKey: ["sources", id] });
      try { await queryClient.invalidateQueries({ queryKey: ["workspaces", userId] }, { throwOnError: true }); }
      catch (error) { if (active) setRefreshError(error); }
      finally { if (active) setClearing(false); }
    };
    void clear();
    return () => { active = false; };
  }, [blocked, id, queryClient, userId]);
  if (!workspace || workspace.type !== "knowledge") return <section><h2>Knowledge Sources</h2><p>Select a knowledge workspace.</p></section>;
  if (!workspace.access.canAccessResources) return <section><h2>Knowledge Sources</h2><p>Administrative access does not grant resource access.</p></section>;
  if (blocked || accessLost) return <section><h2>Knowledge Sources</h2><p role="alert">Access changed. Protected content has been cleared.</p>
    <ErrorMessage error={refreshError} /><button disabled={clearing} onClick={() => setBlocked(false)}>Refresh access</button></section>;
  const error = currentWorkspace.error || connectors.error || sources.error || collections.error || notes.error;
  if (error) return <section><h2>Knowledge Sources</h2><ErrorMessage error={error} /></section>;
  const active = sources.data?.find((item) => item.id === selected);
  const permissions = currentWorkspace.data?.access.permissions ?? [];
  return <section><h2>Knowledge Sources</h2>
    <p>Synchronization uses the saved scope and current permissions for the selected source.</p>
    <ErrorMessage error={error} />
    {(connectors.isLoading || sources.isLoading || collections.isLoading || notes.isLoading) && <p>Loading sources...</p>}
    {connectors.data && sources.data && collections.data && notes.data && currentWorkspace.data && <>
      <ConnectorManagement disclosure={disclosure} client={client} workspaceId={id} userId={userId} connectors={connectors.data}
        sources={sources.data} canCreate={currentWorkspace.data.connectorAccessMode === "independent" &&
          currentWorkspace.data.access.independentConnectorsAllowed && permissions.includes("connector:update")} refresh={refresh} />
      {currentWorkspace.data.connectorAccessMode === "independent" && !currentWorkspace.data.access.independentConnectorsAllowed &&
        <p role="status">Independent connectors are blocked by organisation policy.</p>}
      {currentWorkspace.data.connectorAccessMode === "managed" && <p>Managed workspaces use resources explicitly shared by the organisation.</p>}
      <ResourceGroupsPanel ws={id} client={client}/>
      <h3>Sources</h3>
      {sources.data.length === 0 && <p>No sources configured.</p>}
      <ul>{sources.data.map((source) => <li key={source.id}>
        <button className="quiet" onClick={() => setSelected(source.id)}>{source.name} ({source.type}, {source.syncStatus})</button>
      </li>)}</ul>
      {active && <SourceForm key={active.id} client={client} workspaceId={id} userId={userId} source={active} preferredEnrollment={preferredEnrollment}
        connectors={connectors.data} collections={collections.data} notes={notes.data} refresh={refresh} onCreated={setSelected} />}
      {active && <button className="secondary" onClick={() => setSelected("")}>New source</button>}
      {active && <IngestionJobs client={client} workspaceId={id} userId={userId} sourceId={active.id} />}
    </>}
    {!active && sources.data && collections.data && notes.data && permissions.includes("knowledge:create") &&
      <SourceForm key={preferredEnrollment ?? "new"} client={client} workspaceId={id} userId={userId} connectors={connectors.data}
        preferredEnrollment={preferredEnrollment}
        collections={collections.data} notes={notes.data} refresh={refresh} onCreated={setSelected} />}
  </section>;
}

function useResourceUpdate(client: AgentContextApiClient, workspaceId: string, userId: string,
  resourceType: "connector" | "knowledge-source", resourceId: string) {
  const action = resourceType === "connector" ? "connector:update" : "knowledge:update";
  const result = useQuery({
    queryKey: ["sources", workspaceId, "permission", userId, resourceType, resourceId],
    enabled: !!resourceId, refetchInterval: 1000, refetchIntervalInBackground: true,
    queryFn: async () => {
      const start = performance.now();
      const decision = await client.evaluatePermission(workspaceId, { userId, resourceType, resourceId, action });
      return { allowed: decision.allowed, deadline: start + Math.min(1500, decision.validForMs ?? 0) };
    }
  });
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    setFresh(false);
    if (result.isFetching || result.error || !result.data) return;
    const remaining = result.data.deadline - performance.now();
    if (remaining <= 0) return;
    setFresh(true);
    const timer = window.setTimeout(() => setFresh(false), remaining);
    return () => window.clearTimeout(timer);
  }, [result.data, result.error, result.isFetching]);
  const require = async () => {
    const checked = await result.refetch();
    if (checked.error) throw checked.error;
    if (!checked.data?.allowed || performance.now() >= checked.data.deadline) throw new Error("Permission changed; refresh and try again.");
  };
  return { visible: !!result.data?.allowed && !result.error,
    allowed: fresh && !result.isFetching && !!result.data?.allowed && performance.now() < result.data.deadline,
    error: result.error, require };
}

function ConnectorManagement({ client, workspaceId, userId, connectors, sources, canCreate, refresh, disclosure }: {
  disclosure: CredentialDisclosure;
  client: AgentContextApiClient; workspaceId: string; userId: string; connectors: Connector[]; sources: Source[];
  canCreate: boolean; refresh: () => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [accountLabel, setAccountLabel] = useState("");
  const [provider, setProvider] = useState<Connector["provider"]>("confluence");
  const create = useMutation({ mutationFn: () => client.createConnector(workspaceId, { name, provider, configuration: { accountLabel } }),
    onSuccess: async () => { setName(""); setAccountLabel(""); await refresh(); } });
  return <div><h3>Simulated connectors</h3>
    {connectors.length === 0 && <p>No connectors configured.</p>}
    {connectors.map((connector) => <ConnectorCard disclosure={disclosure} key={connector.id} client={client} workspaceId={workspaceId} userId={userId}
      connector={connector} sources={sources.filter((source) => source.connectorId === connector.id)} refresh={refresh} />)}
    {canCreate && <form className="card stack" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
      <h4>Create simulated connector</h4>
      <label>Connector name<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Provider<select value={provider} onChange={(event) => {
        const value = event.target.value;
        if (value === "confluence" || value === "jira" || value === "github") setProvider(value);
      }}><option value="confluence">Confluence</option><option value="jira">Jira</option><option value="github">GitHub</option></select></label>
      <label>Account label<input maxLength={200} value={accountLabel} onChange={(event) => setAccountLabel(event.target.value)} /></label>
      <button disabled={create.isPending}>Create connector</button><ErrorMessage error={create.error} />
    </form>}
  </div>;
}

function ConnectorCard({ client, workspaceId, userId, connector, sources, refresh, disclosure }: {
  disclosure: CredentialDisclosure;
  client: AgentContextApiClient; workspaceId: string; userId: string; connector: Connector; sources: Source[]; refresh: () => Promise<void>;
}) {
  const [name, setName] = useState(connector.name);
  const [accountLabel, setAccountLabel] = useState(connector.configuration.accountLabel);
  const permission = useResourceUpdate(client, workspaceId, userId, "connector", connector.id);
  const update = useMutation({ mutationFn: async () => { await permission.require(); return client.updateConnector(workspaceId, connector.id,
    { name, configuration: { accountLabel } }); }, onSuccess: refresh });
  const disable = useMutation({ mutationFn: async () => { await permission.require(); return client.disableConnector(workspaceId, connector.id); },
    onSuccess: refresh });
  const test = useMutation({ mutationFn: () => client.testConnector(workspaceId, connector.id) });
  return <div className="card"><h4>{connector.name} ({connector.provider}, {connector.status})</h4>
    {connector.ownership.type === "workspace" && connector.createdBy === userId &&
      <CredentialAccess ownerId={userId} disclosure={disclosure} key={userId + workspaceId + connector.id} client={client} workspaceId={workspaceId} connectorId={connector.id} />}
    <p>Accessible associated sources: {sources.map((source) => source.name).join(", ") || "none"}</p>
    <button className="secondary" onClick={() => test.mutate()} disabled={test.isPending}>Test simulated connection</button>
    {test.data && <p role="status">{test.data.message}</p>}
    {connector.ownership.type === "workspace" && connector.status === "active" && permission.visible && <form className="stack" onSubmit={(event) => { event.preventDefault(); update.mutate(); }}>
      <fieldset disabled={!permission.allowed}>
      <label>Edit connector name<input required value={name} maxLength={200} onChange={(event) => setName(event.target.value)} /></label>
      <label>Edit account label<input value={accountLabel} maxLength={200} onChange={(event) => setAccountLabel(event.target.value)} /></label>
      <button disabled={update.isPending}>Update connector</button>
      <button type="button" className="secondary" disabled={disable.isPending} onClick={() => disable.mutate()}>Disable connector</button>
      </fieldset>
    </form>}
    <ErrorMessage error={permission.error || update.error || disable.error || test.error} />
  </div>;
}

function SourceForm({ client, workspaceId, userId, source, connectors, collections, notes, refresh, onCreated, preferredEnrollment }: {
  client: AgentContextApiClient; workspaceId: string; userId: string; source?: Source; connectors: Connector[] | undefined;
  collections: Awaited<ReturnType<AgentContextApiClient["listCollections"]>>;
  notes: Awaited<ReturnType<AgentContextApiClient["listQuickNotes"]>>;
  refresh: () => Promise<void>; onCreated: (id: string) => void; preferredEnrollment?: string | undefined;
}) {
  const [type, setType] = useState<SourceType>(source?.type ?? (preferredEnrollment ? "confluence" : "collection"));
  const [name, setName] = useState(source?.name ?? "");
  const [connectorId, setConnectorId] = useState(source?.connectorId ?? preferredEnrollment ?? "");
  const [collectionId, setCollectionId] = useState(source?.type === "collection" ? source.configuration.collectionId : "");
  const [noteIds, setNoteIds] = useState<string[]>(source?.type === "quick-notes" ? source.configuration.noteIds : []);
  const [pageUrl, setPageUrl] = useState(source?.type === "confluence" ? source.configuration.pageUrl ?? "" : "");
  const [space, setSpace] = useState(source?.type === "confluence" ? source.configuration.space ?? "" : "");
  const [pageId, setPageId] = useState(source?.type === "confluence" ? source.configuration.pageId ?? "" : "");
  const [children, setChildren] = useState(source?.type === "confluence" ? source.configuration.includeChildren : false);
  const [managedConfluenceResourceId, setManagedConfluenceResourceId] = useState(source?.type === "confluence"
    ? source.configuration.pageId
      ? source.configuration.includeChildren ? `tree:${source.configuration.pageId}` : source.configuration.pageId
      : source.configuration.space ?? ""
    : "");
  const [project, setProject] = useState(source?.type === "jira" ? source.configuration.project : "");
  const [issue, setIssue] = useState(source?.type === "jira" ? source.configuration.issue ?? "" : "");
  const [jql, setJql] = useState(source?.type === "jira" ? source.configuration.jql ?? "" : "");
  const [issueType, setIssueType] = useState(source?.type === "jira" ? source.configuration.issueType ?? "" : "");
  const [repository, setRepository] = useState(source?.type === "git" ? source.configuration.repository : "");
  const [branch, setBranch] = useState(source?.type === "git" ? source.configuration.branch : "main");
  const [directory, setDirectory] = useState(source?.type === "git" ? source.configuration.directory : "");
  const [files, setFiles] = useState(source?.type === "git" ? source.configuration.filePaths.join(", ") : "");
  const [extensions, setExtensions] = useState(source?.type === "git" ? source.configuration.extensions.join(", ") : "");
  const [previewSelection, setPreviewSelection] = useState("");
  const [groupChoice,setGroupChoice] = useState<{ connectorId: string; providerResourceId: string; kind: string } | null>(null);
  const permission = useResourceUpdate(client, workspaceId, userId, "knowledge-source", source?.id ?? "");
  const selectedConnector = connectors?.find((item) => item.id === connectorId);
  const managed = selectedConnector?.ownership.type === "organisation";
  const enrolledConfluence = !!selectedConnector && type === "confluence" && connectorId === preferredEnrollment;
  const pickExactConfluence = type === "confluence" && (managed || enrolledConfluence);
  const hasGitHubInventory = selectedConnector?.resources.some(resource => resource.kind === "repository" &&
    /^[1-9]\d*$/u.test(resource.providerResourceId));
  const repositoryPicker = type === "git" && (managed || hasGitHubInventory);
  const selectedManagedConfluenceResource = selectedConnector?.resources.find(
    (resource) => resource.providerResourceId === managedConfluenceResourceId
  );
  const list = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);
  const input = (): SourceInput => {
    if (type === "collection") return { name, type, connectorId: null, configuration: { collectionId } };
    if (type === "quick-notes") return { name, type, connectorId: null, configuration: { noteIds } };
    if (type === "confluence") {
      const managedKind = selectedManagedConfluenceResource?.kind;
      const managedPageId = selectedManagedConfluenceResource?.kind === "page-tree"
        ? selectedManagedConfluenceResource.providerResourceId.slice("tree:".length)
        : selectedManagedConfluenceResource?.kind === "page" ? selectedManagedConfluenceResource.providerResourceId : null;
      return { name, type, connectorId, configuration: {
        pageUrl: pickExactConfluence ? null : pageUrl || null,
        space: pickExactConfluence ? managedKind === "space" ? managedConfluenceResourceId : null : space || null,
        pageId: pickExactConfluence ? managedPageId : pageId || null,
        includeChildren: pickExactConfluence ? managedKind === "page-tree" : children
      } };
    }
    if (type === "jira") return { name, type, connectorId, configuration: { project, issue: managed ? null : issue || null,
      jql: managed ? null : jql || null, issueType: issueType || null } };
    return { name, type, connectorId, configuration: { repository, branch, directory, filePaths: list(files), extensions: list(extensions) } };
  };
  const save = useMutation({
    mutationFn: async () => {
      if (source) { await permission.require(); return client.updateSource(workspaceId, source.id, input()); }
      return client.createSource(workspaceId, input());
    },
    onSuccess: async (created) => { onCreated(created.id); await refresh(); }
  });
  const sync = useMutation({
    mutationFn: async () => {
      if (!source) throw new Error("Create the source before synchronization.");
      await permission.require();
      return client.syncSource(workspaceId, source.id);
    },
    onSuccess: refresh
  });
  if (!connectors) return null;
  if (groupChoice && groupChoice.connectorId === connectorId && !selectedConnector?.resources.some(r =>
    r.providerResourceId === groupChoice.providerResourceId && r.kind === groupChoice.kind)) return <p role="status">Group selection unavailable.{" "}
    <button onClick={() => { setGroupChoice(null); setConnectorId(""); setRepository(""); setPageUrl(""); setPageId(""); setSpace("");
      setProject(""); setManagedConfluenceResourceId(""); setPreviewSelection(""); }}>Choose another resource</button></p>;
  if (connectorId && type !== "collection" && type !== "quick-notes" && !selectedConnector) {
    return <button onClick={() => { setConnectorId(""); setPreviewSelection(""); }}>Choose an available connector</button>;
  }
  const selection = input();
  const selectionKey = JSON.stringify(selection);
  const options = connectors.filter((item) => item.status === "active" &&
    item.provider === (type === "git" ? "github" : type));
  return <form className="card stack" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
    <h4>{source ? `Edit source: ${source.name}` : "Add source"}</h4>
    {!source && <GroupPicker client={client} ws={workspaceId} compatible={r => r.member.provider !== "aws"} apply={rows => {
      const m = rows[0]?.member;
      if (!m || m.provider === "aws") return;
      setGroupChoice(m); setType(m.provider === "github" ? "git" : m.provider); setConnectorId(m.connectorId);
      setRepository(m.providerResourceId); setProject(m.providerResourceId); setIssue(""); setJql(""); setPageUrl("");
      setManagedConfluenceResourceId(m.providerResourceId); setSpace(m.kind === "space" ? m.providerResourceId : "");
      setPageId(m.kind === "page" ? m.providerResourceId : m.kind === "page-tree" ? m.providerResourceId.slice(5) : "");
      setChildren(m.kind === "page-tree"); setPreviewSelection("");
    }}/>}
    <label>Source type<select disabled={!!source} value={type} onChange={(event) => {
      const value = event.target.value;
      if (value === "collection" || value === "quick-notes" || value === "confluence" || value === "jira" || value === "git") setType(value);
    }}><option value="collection">Collection</option><option value="quick-notes">Quick Notes</option>
      <option value="confluence">Confluence</option><option value="jira">Jira</option><option value="git">Git repository</option></select></label>
    <label>Source name<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
    {type === "collection" && <label>Collection<select required value={collectionId} onChange={(event) => setCollectionId(event.target.value)}>
      <option value="">Select collection</option>{collections.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
    {type === "quick-notes" && <fieldset><legend>Select notes</legend>{notes.map((item) => <label key={item.id}>
      <input type="checkbox" checked={noteIds.includes(item.id)} onChange={(event) => {
        const checked = event.target.checked;
        setNoteIds((current) => checked ? [...current, item.id] : current.filter((id) => id !== item.id));
      }} />{item.title}</label>)}</fieldset>}
    {(type === "confluence" || type === "jira" || type === "git") && <label>Connector<select required value={connectorId}
      onChange={(event) => {
        setConnectorId(event.target.value);
        if (type === "git") setRepository("");
      }}><option value="">Select connector</option>
      {options.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}
    {(pickExactConfluence || (managed && type === "jira") || repositoryPicker) &&
      <label>{type === "git" && !managed ? "Repository" : enrolledConfluence ? "Verified Confluence resource" : "Shared resource"}<select required value={type === "confluence" ? managedConfluenceResourceId : type === "jira" ? project : repository}
        onChange={(event) => {
          if (type === "confluence") setManagedConfluenceResourceId(event.target.value);
          else if (type === "jira") setProject(event.target.value);
          else setRepository(event.target.value);
        }}><option value="">Select shared resource</option>{selectedConnector?.resources
          .filter((resource) => type !== "confluence" || ["space", "page", "page-tree"].includes(resource.kind))
          .map((resource) =>
          <option key={resource.id} value={resource.providerResourceId}>{resource.name}</option>)}</select></label>}
    {type === "confluence" && <>{!pickExactConfluence && <><label>Page URL<input type="url" value={pageUrl} onChange={(event) => setPageUrl(event.target.value)} /></label>
      <label>Space<input value={space} onChange={(event) => setSpace(event.target.value)} /></label>
      <label>Page ID<input value={pageId} onChange={(event) => setPageId(event.target.value)} /></label></>}
      {!pickExactConfluence && <label><input type="checkbox" checked={children} onChange={(event) => setChildren(event.target.checked)} />Include child pages</label>}</>}
    {type === "jira" && <>{!managed && <><label>Project<input required value={project} onChange={(event) => setProject(event.target.value)} /></label>
      <label>Issue<input value={issue} onChange={(event) => setIssue(event.target.value)} /></label>
      <label>JQL<input value={jql} onChange={(event) => setJql(event.target.value)} /></label></>}
      <label>Issue type<input value={issueType} onChange={(event) => setIssueType(event.target.value)} /></label></>}
    {type === "git" && <>{!repositoryPicker && <label>Repository<input required value={repository} onChange={(event) => setRepository(event.target.value)} /></label>}
      <label>Branch, tag or commit<input required value={branch} onChange={(event) => setBranch(event.target.value)} /></label>
      <p>Use <code>refs/tags/</code> before a tag name.</p>
      <label>Directory<input value={directory} onChange={(event) => setDirectory(event.target.value)} /></label>
      <label>File paths, comma-separated<input value={files} onChange={(event) => setFiles(event.target.value)} /></label>
      <label>Extensions, comma-separated<input value={extensions} onChange={(event) => setExtensions(event.target.value)} /></label>
</>}
    <button type="button" className="secondary" onClick={() => setPreviewSelection(selectionKey)}>Preview selection</button>
    {previewSelection === selectionKey && <SourcePreview key={selectionKey} client={client} workspaceId={workspaceId} input={selection} />}
    {(!source || permission.visible) && <button disabled={save.isPending || (!!source && !permission.allowed) || (type === "quick-notes" && !noteIds.length)}>
      {source ? "Update source" : "Create source"}</button>}
    {source && permission.visible && <button type="button" disabled={!permission.allowed || sync.isPending}
      onClick={() => sync.mutate()}>Synchronize saved source</button>}
    {source?.type === "confluence" && source.syncStatus === "syncing"
      ? <p role="status">More pages remain. Synchronize the saved source to continue.</p>
      : sync.data && <p role={sync.data.outcome === "failed" || sync.data.outcome === "partial" ? "alert" : "status"}>{
      sync.data.outcome === "failed" || sync.data.outcome === "partial" ? sync.data.job?.error?.message : sync.data.outcome === "unchanged"
        ? "Source unchanged; no new snapshot or job." : sync.data.outcome === "recovered"
          ? "Source recovered; ingestion job queued."
          : "Snapshots created; ingestion job queued."
    }</p>}
    <ErrorMessage error={permission.error || save.error || sync.error} />
    {source && <SnapshotHistory client={client} workspaceId={workspaceId} sourceId={source.id} />}
  </form>;
}

function IngestionJobs({ client, workspaceId, userId, sourceId }: {
  client: AgentContextApiClient; workspaceId: string; userId: string; sourceId: string;
}) {
  const queryClient = useQueryClient();
  const permission = useResourceUpdate(client, workspaceId, userId, "knowledge-source", sourceId);
  const jobs = useQuery({ queryKey: ["sources", workspaceId, "jobs"], queryFn: () => client.listIngestionJobs(workspaceId),
    refetchInterval: 1000, refetchIntervalInBackground: true });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sources", workspaceId, "jobs"] });
  const mutation = useMutation({
    mutationFn: async ({ action, jobId }: { action: "run" | "retry" | "cancel"; jobId: string }) => {
      await permission.require();
      if (action === "run") return client.runIngestionJob(workspaceId, jobId);
      if (action === "retry") return client.retryIngestionJob(workspaceId, jobId);
      return client.cancelIngestionJob(workspaceId, jobId);
    }, onSettled: refresh
  });
  if (jobs.error) return <ErrorMessage error={jobs.error} />;
  return <section><h4>Ingestion jobs</h4>
    <p>Extraction is simulated and does not publish knowledge.</p>
    {jobs.data?.filter((job) => job.sourceId === sourceId).map((job) => <article className="card" key={job.id}>
      <p>{job.status} · {job.currentStage} · {job.progress}% · attempt {job.attempt}</p>
      {job.error && <p role="alert">{job.error.message}</p>}
      {permission.visible && (job.status === "queued" || job.status === "running") && <button type="button"
        disabled={!permission.allowed || (mutation.isPending && !(job.status === "running" &&
          mutation.variables?.action === "run" && mutation.variables.jobId === job.id))}
        onClick={() => mutation.mutate({ action: job.status === "queued" ? "run" : "cancel", jobId: job.id })}>
        {job.status === "queued" ? "Run ingestion" : "Cancel ingestion"}</button>}
      {permission.visible && (job.status === "failed" || job.status === "cancelled") && <button type="button"
        disabled={!permission.allowed || mutation.isPending} onClick={() => mutation.mutate({ action: "retry", jobId: job.id })}>Retry ingestion</button>}
      {job.status === "completed" && <IngestionResult client={client} workspaceId={workspaceId} jobId={job.id} />}
    </article>)}
    <ErrorMessage error={permission.error || mutation.error} />
  </section>;
}

function IngestionResult({ client, workspaceId, jobId }: { client: AgentContextApiClient; workspaceId: string; jobId: string }) {
  const result = useQuery({ queryKey: ["sources", workspaceId, "output", jobId], queryFn: () => client.getIngestionOutput(workspaceId, jobId),
    refetchInterval: 1000, refetchIntervalInBackground: true });
  if (result.error) return <ErrorMessage error={result.error} />;
  if (!result.data) return <p>Loading ingestion output...</p>;
  return <div><h5>Candidate claims (unverified)</h5>
    {result.data.claims.map((claim, index) => <p key={`${claim.snapshotId}-${index}`}>{claim.statement} (snapshot {claim.snapshotId})</p>)}
    {result.data.entities.map((entity) => <p key={entity.name}>Entity: {entity.name}</p>)}
    {result.data.contradictions.map((item) => <p key={item.description}>Contradiction: {item.description}</p>)}
    {result.data.gaps.map((gap) => <p key={gap}>Gap: {gap}</p>)}
    {result.data.questions.map((question) => <p key={question}>Question: {question}</p>)}
  </div>;
}

function SourcePreview({ client, workspaceId, input }: {
  client: AgentContextApiClient; workspaceId: string; input: SourceInput;
}) {
  const result = useQuery({ queryKey: ["sources", workspaceId, "preview", JSON.stringify(input)],
    queryFn: () => client.previewSource(workspaceId, input), refetchInterval: 1000, refetchIntervalInBackground: true });
  if (result.error) return <ErrorMessage error={result.error} />;
  if (!result.data) return <p>Loading preview...</p>;
  return <section><h5>Selection preview</h5><p>External content is synthetic; no service is contacted.</p>
    {result.data.failures.map((failure) => <p role="alert" key={failure}>{failure}</p>)}
    {result.data.items.length === 0 && <p>No accessible content in this selection.</p>}
    {result.data.items.map((item) => <article key={item.externalResourceId}><h6>{item.title}</h6>
      <p>{item.sourceLocator}</p><pre>{item.content}</pre></article>)}
  </section>;
}

function SnapshotHistory({ client, workspaceId, sourceId }: { client: AgentContextApiClient; workspaceId: string; sourceId: string }) {
  const result = useQuery({ queryKey: ["sources", workspaceId, "snapshots", sourceId],
    queryFn: () => client.listSourceSnapshots(workspaceId, sourceId), refetchInterval: 1000, refetchIntervalInBackground: true });
  if (result.error) return <ErrorMessage error={result.error} />;
  return <section><h5>Accessible snapshot history</h5>
    {result.data?.length === 0 && <p>No snapshots yet.</p>}
    {result.data?.map((snapshot) => <article key={snapshot.id}><h6>{snapshot.title}</h6>
      <p>{snapshot.sourceLocator} · {snapshot.capturedAt} · {snapshot.contentHash}</p>
      {snapshot.externalRevision && <p>Source revision <code>{snapshot.externalRevision}</code></p>}
      <pre>{snapshot.content}</pre></article>)}
  </section>;
}
