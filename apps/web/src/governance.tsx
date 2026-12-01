import { ConnectorRestrictions } from "./connector-restrictions";
import { ModeMigration } from "./mode-migration";
import { governancePages } from "./governance-access";
import { useCurrentRead } from "./current-connector-read";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { AuditEventDto, CreateGrantInput, CreateWorkspaceInput, PublicationPolicyDto, UpdateMemberInput, UserDto } from "@agentcontext/contracts";
import { Dialog, ErrorMessage, TemporaryPassword } from "./ui";

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];
type User = Awaited<ReturnType<AgentContextApiClient["currentUser"]>>;
type Role = Parameters<AgentContextApiClient["addMember"]>[1]["role"];
type WorkspaceType = Parameters<AgentContextApiClient["createWorkspace"]>[0]["type"];
type ConnectorAccessMode = Workspace["connectorAccessMode"];
type GrantAction = Parameters<AgentContextApiClient["evaluatePermission"]>[1]["action"];

interface PanelProps {
  client: AgentContextApiClient;
  workspace: Workspace | undefined;
}

export function OrganisationPanel({ client, user }: { client: AgentContextApiClient; user: User }) {
  const queryClient = useQueryClient();
  const owner = user.organisationRole === "organisation-owner";
  const policy = useCurrentRead(["organisation", "connector-policy"], owner, signal => client.getOrganisationConnectorPolicy(signal));
  const publicationPolicy = useQuery({ queryKey: ["organisation", "publication-policy"],
    queryFn: () => client.getOrganisationPublicationPolicy(), enabled: owner, refetchInterval: 1000, refetchIntervalInBackground: true });
  const updatePublicationPolicy = useMutation({
    mutationFn: (previous: boolean) => client.updateOrganisationPublicationPolicy(!previous, previous),
    onSuccess: async () => { await queryClient.invalidateQueries(); }
  });
  const update = useMutation({
    mutationFn: (previous: boolean) => client.updateOrganisationConnectorPolicy(!previous, previous),
    onSuccess: async () => {
      await Promise.all(["sources", "refinery"].map((key) => queryClient.cancelQueries({ queryKey: [key] })));
      for (const key of ["sources", "refinery"]) queryClient.removeQueries({ queryKey: [key] });
      await queryClient.invalidateQueries();
    }
  });
  return <section><h2>Organisation</h2><p>Organisation ID: {user.organisationId}</p><p>Your role: {user.organisationRole}</p>
    {owner && <div className="card"><h3>Independent connector policy</h3>
      <p>Blocking Independent connectors preserves existing configuration but prevents external source use and access to derived content.</p>
      {policy.isLoading && <p>Loading connector policy...</p>}
      {policy.data && <>
        <p>Independent connectors: {policy.data.allowIndependentConnectors ? "allowed" : "blocked"}</p>
        <button type="button" disabled={update.isPending || policy.isFetching}
          onClick={() => { if (policy.data) update.mutate(policy.data.allowIndependentConnectors); }}>
          {policy.data.allowIndependentConnectors ? "Block independent connectors" : "Allow independent connectors"}
        </button>
      </>}
      <ErrorMessage error={policy.error || update.error} />
    </div>}
    {owner && <div className="card"><h3>Publication review policy</h3>
      <p>This restriction overrides workspace settings when enabled.</p>
      {publicationPolicy.isLoading && <p>Loading publication policy...</p>}
      {publicationPolicy.data && <>
        <p>Independent review: {publicationPolicy.data.requireIndependentReview ? "required" : "workspace choice"}</p>
        <button type="button" disabled={updatePublicationPolicy.isPending || publicationPolicy.isFetching}
          onClick={() => updatePublicationPolicy.mutate(publicationPolicy.data.requireIndependentReview)}>
          {publicationPolicy.data.requireIndependentReview ? "Allow workspace choice" : "Require independent review"}
        </button>
      </>}
      <ErrorMessage error={publicationPolicy.error || updatePublicationPolicy.error} />
    </div>}
    {owner && <ConnectorRestrictions client={client}/>}
    {owner && <OrganisationConnectors client={client} />}
  </section>;
}

function OrganisationConnectors({ client }: { client: AgentContextApiClient }) {
  const queryClient = useQueryClient();
  const connectors = useQuery({ queryKey: ["organisation", "connectors"], queryFn: () => client.listOrganisationConnectors(),
    refetchInterval: 1000, refetchIntervalInBackground: true });
  const workspaces = useQuery({ queryKey: ["organisation", "share-workspaces"], queryFn: () => client.listWorkspaces(),
    refetchInterval: 1000, refetchIntervalInBackground: true });
  const [name, setName] = useState("");
  const [accountLabel, setAccountLabel] = useState("");
  const [provider, setProvider] = useState<"github" | "jira" | "confluence">("github");
  const create = useMutation({
    mutationFn: () => client.createOrganisationConnector({ name, provider, configuration: { accountLabel } }),
    onSuccess: async () => { setName(""); setAccountLabel(""); await queryClient.invalidateQueries({ queryKey: ["organisation", "connectors"] }); }
  });
  return <section className="card"><h3>Organisation connectors</h3>
    <p>These connections and their resources are synthetic. Sharing does not grant organisation administrators workspace resource access.</p>
    <form className="stack" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
      <label>Organisation connector name<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Organisation connector provider<select value={provider} onChange={(event) => {
        const value = event.target.value;
        if (value === "github" || value === "jira" || value === "confluence") setProvider(value);
      }}><option value="github">GitHub</option><option value="jira">Jira</option><option value="confluence">Confluence</option></select></label>
      <label>Organisation account label<input maxLength={200} value={accountLabel} onChange={(event) => setAccountLabel(event.target.value)} /></label>
      <button disabled={create.isPending}>Create organisation connector</button><ErrorMessage error={create.error} />
    </form>
    <ErrorMessage error={connectors.error || workspaces.error} />
    {connectors.data?.map((connector) => <OrganisationConnectorCard key={connector.id} client={client} connector={connector}
      workspaces={(workspaces.data ?? []).filter((workspace) => workspace.connectorAccessMode === "managed" && workspace.status === "active")} />)}
  </section>;
}

function OrganisationConnectorCard({ client, connector, workspaces }: {
  client: AgentContextApiClient; connector: Awaited<ReturnType<AgentContextApiClient["listOrganisationConnectors"]>>[number]; workspaces: Workspace[];
}) {
  const queryClient = useQueryClient();
  const [workspaceId, setWorkspaceId] = useState("");
  const [resourceIds, setResourceIds] = useState<string[]>([]);
  const [expectedRevision, setExpectedRevision] = useState<number | null>(null);
  const current = connector.shares.find((item) => item.workspaceId === workspaceId);
  const save = useMutation({
    mutationFn: ({ status, resources }: { status: "active" | "revoked"; resources: string[] }) => client.saveOrganisationConnectorShare(connector.id, {
      workspaceId, resourceIds: resources, status, expectedRevision
    }),
    onSuccess: async (saved) => {
      setExpectedRevision(saved.revision);
      setResourceIds(saved.resourceIds);
      await Promise.all(["sources", "refinery"].map((key) => queryClient.cancelQueries({ queryKey: [key] })));
      for (const key of ["sources", "refinery"]) queryClient.removeQueries({ queryKey: [key] });
      await queryClient.invalidateQueries({ queryKey: ["organisation", "connectors"] });
    }
  });
  return <article className="card"><h4>{connector.name} ({connector.provider})</h4>
    <label>Share workspace<select disabled={save.isPending} value={workspaceId} onChange={(event) => {
      const selected = event.target.value;
      setWorkspaceId(selected);
      const share = connector.shares.find((item) => item.workspaceId === selected);
      setResourceIds(share?.resourceIds ?? []);
      setExpectedRevision(share?.revision ?? null);
    }}><option value="">Select workspace</option>{workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    {workspaceId && <><fieldset><legend>Shared read resources</legend>{connector.resources.map((resource) =>
      <label key={resource.id}><input type="checkbox" checked={resourceIds.includes(resource.id)} onChange={(event) => {
        const checked = event.target.checked;
        setResourceIds((selected) => checked ? [...selected, resource.id] : selected.filter((id) => id !== resource.id));
      }} />{resource.name}</label>)}</fieldset>
      <p>Share status: {current?.status ?? "not shared"}</p>
      {(current?.revision ?? null) !== expectedRevision && <p role="alert">Share changed. Reload it before saving.</p>}
      <button className="secondary" disabled={save.isPending} onClick={() => {
        setResourceIds(current?.resourceIds ?? []); setExpectedRevision(current?.revision ?? null); save.reset();
      }}>Reload share</button>
      <button disabled={!resourceIds.length || save.isPending} onClick={() => save.mutate({ status: "active", resources: resourceIds })}>Save connector share</button>
      {current?.status === "active" && <button className="secondary" disabled={save.isPending}
        onClick={() => save.mutate({ status: "revoked", resources: current.resourceIds })}>Revoke connector share</button>}
    </>}
    <ErrorMessage error={save.error} />
  </article>;
}

function useRefresh() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries();
}

export function OverviewPanel({ client, workspaces, workspace, user, navigate }: {
  client: AgentContextApiClient; workspaces: Workspace[]; workspace: Workspace | undefined; user: User; navigate: (view: string) => void;
}) {
  const owner = user.organisationRole === "organisation-owner";
  const overview = useQuery({ queryKey: ["governance-overview"], queryFn: () => client.governanceOverview(), enabled: owner });
  const audit = useQuery({
    queryKey: ["audit-recent"], queryFn: () => client.listAuditEvents({ offset: 0, limit: 5 }), enabled: owner
  });
  const members = useQuery({
    queryKey: ["members", workspace?.id], queryFn: () => client.listMembers(workspace!.id), enabled: owner && !!workspace
  });
  return <>
    <div className="page-heading"><div><p className="eyebrow">YOUR ORGANISATION</p><h2>Platform overview</h2>
      <p>Access, workspaces and activity across your organisation.</p></div></div>
    <div className="metric-grid">
      <article className="metric"><span>Accessible workspaces</span><strong>{workspaces.length}</strong></article>
      <article className="metric"><span>Agent workspaces</span><strong>{workspaces.filter((item) => item.type === "agent").length}</strong></article>
      <article className="metric"><span>Knowledge workspaces</span><strong>{workspaces.filter((item) => item.type === "knowledge").length}</strong></article>
      {overview.data && <article className="metric"><span>Active users</span><strong>{overview.data.activeUsers}</strong></article>}
    </div>
    <ErrorMessage error={overview.error} />
    <div className="panel-grid">
      <section className="card"><h3>Accessible workspaces</h3>
        {workspaces.length === 0 ? <p>No workspaces are available to this account.</p> :
          <ul className="clean-list">{workspaces.map((item) => <li key={item.id}><strong>{item.name}</strong><span>{item.type} · {item.status}{!item.access.canAccessResources ? " · Admin only" : ""}</span></li>)}</ul>}
      </section>
      <section className="card"><h3>Recent activity</h3>
        {!owner ? <p>Organisation audit activity is available to organisation owners.</p> : audit.isLoading ? <p>Loading activity...</p> :
          audit.data?.items.length ? <ul className="clean-list">{audit.data.items.map((event) =>
            <li key={event.id}><strong>{event.action}</strong><span>{event.outcome} · {new Date(event.timestamp).toLocaleString()}</span></li>)}</ul> :
            audit.data ? <p>No audit activity yet.</p> : null}
        <ErrorMessage error={audit.error} />
      </section>
      <section className="card"><h3>Workspace membership</h3>
        {!workspace ? <p>Select a workspace to see membership.</p> : !owner ?
          <p>Workspace owners can manage membership from the Memberships page.</p> : <>
            <p>{workspace.name}</p>
            {members.isLoading && <p>Loading members...</p>}
            <ErrorMessage error={members.error} />
            {members.data && <p>{members.data.length} members</p>}
          </>}
      </section>
    </div>
    <div className="pillar-grid">
      <article className="card"><h3>Knowledge</h3><p>Organise collections and search published knowledge.</p></article>
      <article className="card"><h3>Agents</h3><p>Manage agent profiles and inspect their executions.</p></article>
      <article className="card"><h3>Governance</h3><p>Manage membership and inspect access and audit activity.</p></article>
    </div>
    <section className="card"><h3>Quick actions</h3><div className="actions">
      <button className="secondary" onClick={() => navigate("Agents")}>View agents</button>
      {owner && <button className="secondary" onClick={() => navigate("Workspaces")}>Manage workspaces</button>}
      {owner && <button className="secondary" onClick={() => navigate("Users")}>Manage users</button>}
    </div></section>
  </>;
}

export function GovernanceOverview({ client, user, workspace, navigate }: PanelProps & { user: User; navigate: (page: string) => void }) {
  const owner = user.organisationRole === "organisation-owner";
  const pages = governancePages(workspace, owner);
  const overview = useCurrentRead(["governance-overview"], owner, () => client.governanceOverview());
  const events = useCurrentRead(["audit-recent"], owner, signal => client.listAuditEvents({ offset: 0, limit: 8 }, signal));
  return <section><h2>Governance overview</h2><p>{workspace?.name ?? user.organisationId}</p>
    <div className="actions">{Object.entries(pages).filter(([, allowed]) => allowed).map(([page]) =>
      <button type="button" className="secondary" key={page} onClick={() => navigate(page)}>Open {page}</button>)}
      {(owner || workspace?.access.canAccessResources) && <button type="button" className="secondary"
        onClick={() => navigate(workspace?.type === "agent" ? "AWS connectors" : workspace?.access.canAccessResources ? "Knowledge Sources" : "Organisation")}>Manage connectors</button>}</div>
    {user.organisationRole !== "organisation-owner" ? <p>Organisation-level governance is available to organisation owners.</p> : <>
      {overview.isLoading && <p>Loading governance...</p>}<ErrorMessage error={overview.error} />
      {overview.data && <div className="metric-grid">
        <article className="metric"><span>Active users</span><strong>{overview.data.activeUsers}</strong></article>
        <article className="metric"><span>Workspaces</span><strong>{overview.data.workspaceCount}</strong></article>
        <article className="metric"><span>Memberships</span><strong>{overview.data.membershipCount}</strong></article>
        <article className="metric"><span>Resource grants</span><strong>{overview.data.grantCount}</strong></article>
        <article className="metric"><span>Permission denials</span><strong>{overview.data.permissionDenials}</strong></article>
      </div>}
      <div className="card"><h3>Recent administrative activity</h3><ErrorMessage error={events.error} />
        {events.isLoading && <p>Loading activity...</p>}
        {events.data?.items.length === 0 && <p>No audit activity yet.</p>}
        {events.data && <ul className="clean-list">{events.data.items.map((event) =>
          <li key={event.id}><strong>{event.action}</strong><span>{event.outcome} · {new Date(event.timestamp).toLocaleString()}</span></li>)}</ul>}
      </div>
    </>}
  </section>;
}

export function WorkspacesPanel({ client, workspaces, workspace, onSelect, canCreate }: PanelProps & {
  workspaces: Workspace[]; onSelect: (id: string) => void; canCreate: boolean;
}) {
  const refresh = useRefresh();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [type, setType] = useState<WorkspaceType>("agent");
  const [connectorAccessMode, setConnectorAccessMode] = useState<ConnectorAccessMode>("managed");
  const create = useMutation({
    mutationFn: () => client.createWorkspace({ name, description, type, connectorAccessMode }),
    onSuccess: async (created) => { setCreating(false); setName(""); setDescription(""); setConnectorAccessMode("managed"); onSelect(created.id); await refresh(); }
  });
  return <section><div className="page-heading"><div><h2>Workspaces</h2><p>Manage workspace metadata and access.</p></div>
    {canCreate && <button onClick={() => setCreating(true)}>Create workspace</button>}</div>
    <div className="table-wrap"><table><thead><tr><th>Name</th><th>Type</th><th>Status</th><th>Access</th><th /></tr></thead>
      <tbody>{workspaces.map((item) => <tr key={item.id}><td>{item.name}</td><td>{item.type}</td><td>{item.status}</td>
        <td>{item.access.membershipRole ? `Member: ${item.access.membershipRole}` : "Admin only"}</td>
        <td><button className="quiet" onClick={() => onSelect(item.id)}>{workspace?.id === item.id ? "Selected" : "Select"}</button></td></tr>)}</tbody></table></div>
    {workspace && <WorkspaceSettings key={workspace.id} client={client} workspace={workspace} />}
    {creating && <Dialog title="Create workspace" onClose={() => setCreating(false)}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
        <label>Workspace name<input value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} /></label>
        <label>Description<textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} /></label>
        <label>Workspace type<select value={type} onChange={(event) => setType(CreateWorkspaceInput.shape.type.parse(event.target.value))}>
          <option value="agent">Agent</option><option value="knowledge">Knowledge</option></select></label>
        <label>Connector access mode<select value={connectorAccessMode}
          onChange={(event) => setConnectorAccessMode(CreateWorkspaceInput.shape.connectorAccessMode.unwrap().parse(event.target.value))}>
          <option value="managed">Managed</option><option value="independent">Independent</option></select></label>
        <p>Managed uses organisation-shared connectors. Independent uses workspace-owned simulated connectors.</p>
        <ErrorMessage error={create.error} /><button disabled={create.isPending}>Create workspace</button>
      </form>
    </Dialog>}
  </section>;
}

function WorkspaceSettings({ client, workspace }: { client: AgentContextApiClient; workspace: Workspace }) {
  const refresh = useRefresh();
  const [name, setName] = useState(workspace.name);
  const [description, setDescription] = useState(workspace.description);
  const [requestedMode, setRequestedMode] = useState<ConnectorAccessMode | null>(null);
  const [publicationPolicy, setPublicationPolicy] = useState(workspace.publicationPolicy);
  const [loadedPolicy, setLoadedPolicy] = useState(workspace.publicationPolicy);
  const update = useMutation({
    mutationFn: () => client.updateWorkspace(workspace.id, {
      name, description, ...(requestedMode === null ? {} : { connectorAccessMode: requestedMode })
    }),
    onSuccess: async () => { await refresh(); setRequestedMode(null); }
  });
  const archive = useMutation({ mutationFn: () => client.archiveWorkspace(workspace.id), onSuccess: refresh });
  const updatePublication = useMutation({
    mutationFn: () => client.updateWorkspacePublicationPolicy(workspace.id, { policy: publicationPolicy, expectedPolicy: loadedPolicy }),
    onSuccess: async (result) => { setLoadedPolicy(result.configured); await refresh(); }
  });
  const canUpdate = workspace.access.permissions.includes("workspace:update");
  const canArchive = workspace.access.permissions.includes("workspace:archive");
  return <section className="card"><h3>Workspace settings: {workspace.name}</h3>
    <form className="stack" onSubmit={(event) => { event.preventDefault(); update.mutate(); }}>
      <label>Name<input value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} disabled={!canUpdate} /></label>
      <label>Description<textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1000} disabled={!canUpdate} /></label>
      <label>Connector access mode<select value={requestedMode ?? workspace.connectorAccessMode} disabled={!canUpdate}
        onChange={(event) => setRequestedMode(CreateWorkspaceInput.shape.connectorAccessMode.unwrap().parse(event.target.value))}>
        <option value="managed">Managed</option><option value="independent">Independent</option></select></label>
      <p>Empty workspaces can change mode here. Use a migration review for configured workspaces.</p>
      <div className="actions">{canUpdate && <button disabled={workspace.status === "archived" || update.isPending}>Save workspace</button>}
        {canArchive && <button type="button" className="secondary" disabled={workspace.status === "archived" || archive.isPending}
          onClick={() => { if (window.confirm(`Archive ${workspace.name}?`)) archive.mutate(); }}>Archive workspace</button>}</div>
      <ErrorMessage error={update.error || archive.error} />
    </form>
    {canUpdate && workspace.access.permissions.includes("connector:update") && <ModeMigration key={workspace.id} client={client} workspace={workspace}/>}
    {workspace.type === "knowledge" && <form className="stack" onSubmit={(event) => { event.preventDefault(); updatePublication.mutate(); }}>
      <h4>Publication review policy</h4>
      <p>Effective policy: {workspace.access.effectivePublicationPolicy}.</p>
      <label>Configured publication policy<select value={publicationPolicy}
        disabled={!workspace.access.permissions.includes("workspace:publication-policy:manage")}
        onChange={(event) => setPublicationPolicy(PublicationPolicyDto.parse(event.target.value))}>
        <option value="require-independent-reviewer">Require independent reviewer</option>
        <option value="allow-owner-self-approval">Allow owner self-approval</option>
      </select></label>
      {workspace.access.permissions.includes("workspace:publication-policy:manage") &&
        <button disabled={workspace.status === "archived" || updatePublication.isPending}>Save publication policy</button>}
      <ErrorMessage error={updatePublication.error} />
    </form>}
  </section>;
}

export function MembersPanel({ client, workspace }: PanelProps) {
  const refresh = useRefresh();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [inviting, setInviting] = useState(false);
  const [secret, setSecret] = useState("");
  const [inviteError, setInviteError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const canRead = !!workspace?.access.permissions.includes("membership:read");
  const canInvite = !!workspace?.access.permissions.includes("membership:invite");
  const canUpdate = !!workspace?.access.permissions.includes("membership:update");
  const canRemove = !!workspace?.access.permissions.includes("membership:remove");
  const members = useQuery({
    queryKey: ["members", workspace?.id], queryFn: () => client.listMembers(workspace!.id), enabled: canRead
  });
  const change = useMutation({
    mutationFn: ({ memberId, nextRole }: { memberId: string; nextRole: Role }) => client.updateMember(workspace!.id, memberId, { role: nextRole }),
    onSuccess: refresh
  });
  const remove = useMutation({ mutationFn: (id: string) => client.removeMember(workspace!.id, id), onSuccess: refresh });
  async function invite(event: FormEvent) {
    event.preventDefault();
    if (!workspace) return;
    setBusy(true); setInviteError(null);
    try {
      const result = await client.addMember(workspace.id, { email, role });
      setInviting(false); setEmail("");
      if (result.temporaryPassword) setSecret(result.temporaryPassword);
      await refresh();
    } catch (error) { setInviteError(error); } finally { setBusy(false); }
  }
  return <section><div className="page-heading"><div><h2>Memberships</h2><p>Manage membership for {workspace?.name ?? "the selected workspace"}.</p></div>
    {workspace && canInvite && <button onClick={() => setInviting(true)} disabled={workspace.status === "archived"}>Invite member</button>}</div>
    {!workspace && <p>Select a workspace to manage members.</p>}
    {workspace && !canRead && <p>Membership administration is not available for your role.</p>}
    {members.isLoading && canRead && <p>Loading members...</p>}<ErrorMessage error={members.error || change.error || remove.error} />
    {members.data && <div className="table-wrap"><table><thead><tr><th>User</th><th>Email</th><th>Role</th><th>Status</th><th /></tr></thead>
      <tbody>{members.data.map(({ membership, user }) => <tr key={membership.id}><td>{user.displayName}</td><td>{user.email}</td>
        <td><select aria-label={`Role for ${user.displayName}`} value={membership.role} disabled={!canUpdate || workspace?.status === "archived" || change.isPending}
          onChange={(event) => {
            const nextRole = UpdateMemberInput.shape.role.parse(event.target.value);
            if (window.confirm(`Change ${user.displayName}'s workspace role to ${nextRole}?`)) change.mutate({ memberId: membership.id, nextRole });
          }}>{UpdateMemberInput.shape.role.options.map((value) => <option key={value} value={value}>{value}</option>)}</select></td>
        <td>{user.status}</td><td>{canRemove && <button className="quiet" disabled={workspace?.status === "archived" || remove.isPending}
          onClick={() => { if (window.confirm(`Remove ${user.displayName} from this workspace?`)) remove.mutate(membership.id); }}>Remove</button>}</td></tr>)}</tbody></table></div>}
    {inviting && <Dialog title="Invite member" onClose={() => { setInviting(false); setInviteError(null); }}>
      <form className="stack" onSubmit={(event) => { void invite(event); }}>
        <p>Existing accounts keep their credentials. New accounts receive a temporary password.</p>
        <label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
        <label>Workspace role<select value={role} onChange={(event) => setRole(UpdateMemberInput.shape.role.parse(event.target.value))}>
          {UpdateMemberInput.shape.role.options.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
        <ErrorMessage error={inviteError} /><button disabled={busy}>Add member</button>
      </form>
    </Dialog>}
    {secret && <TemporaryPassword password={secret} onClose={() => setSecret("")} />}
  </section>;
}

export function UsersPanel({ client, workspace, currentUser }: PanelProps & { currentUser: User }) {
  const refresh = useRefresh();
  const [search, setSearch] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [displayName, setDisplayName] = useState("");
  const users = useQuery({ queryKey: ["users"], queryFn: () => client.listUsers(), enabled: currentUser.organisationRole === "organisation-owner" });
  const members = useQuery({
    queryKey: ["members", workspace?.id], queryFn: () => client.listMembers(workspace!.id),
    enabled: !!workspace && currentUser.organisationRole === "organisation-owner"
  });
  const update = useMutation({
    mutationFn: ({ id, status }: { id: string; status: "active" | "suspended" | "disabled" }) => client.updateUser(id, { status }),
    onSuccess: refresh
  });
  const revoke = useMutation({ mutationFn: (id: string) => client.revokeUserSessions(id), onSuccess: refresh });
  const roleChange = useMutation({
    mutationFn: ({ id, organisationRole }: { id: string; organisationRole: User["organisationRole"] }) =>
      client.updateUser(id, { organisationRole }),
    onSuccess: refresh
  });
  const edit = useMutation({
    mutationFn: () => client.updateUser(editing!.id, { displayName }),
    onSuccess: async () => { setEditing(null); await refresh(); }
  });
  async function resetCredentials(id: string) {
    if (!window.confirm("Reset this user's credentials and revoke their sessions?")) return;
    setBusy(true); setError(null);
    try { setSecret((await client.resetUserCredentials(id)).temporaryPassword); await refresh(); }
    catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  const filtered = users.data?.filter((user) => `${user.displayName} ${user.email}`.toLowerCase().includes(search.toLowerCase()));
  return <section><h2>Users</h2><p>Organisation accounts. Add or invite users from Memberships.</p>
    {currentUser.organisationRole !== "organisation-owner" ? <p>Organisation user management requires an organisation owner.</p> : <>
      <label className="search-label">Search users<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <ErrorMessage error={users.error || members.error || update.error || revoke.error || roleChange.error || error} />
      {users.isLoading && <p>Loading users...</p>}
      {filtered && <div className="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Status</th><th>Organisation role</th>
        <th>Selected workspace</th><th>Actions</th></tr></thead><tbody>
        {filtered.map((user) => <tr key={user.id}><td>{user.displayName}</td><td>{user.email}</td><td>{user.status}</td>
          <td><select aria-label={`Organisation role for ${user.displayName}`} value={user.organisationRole} disabled={roleChange.isPending}
            onChange={(event) => {
              const organisationRole = UserDto.shape.organisationRole.parse(event.target.value);
              if (window.confirm(`Change ${user.displayName}'s organisation role to ${organisationRole}?`)) roleChange.mutate({ id: user.id, organisationRole });
            }}>{UserDto.shape.organisationRole.options.map((role) => <option value={role} key={role}>{role}</option>)}</select></td>
          <td>{!workspace ? "No workspace selected" : members.isLoading ? "Loading..." : members.error ? "Unavailable" :
            members.data?.find((item) => item.user.id === user.id)?.membership.role ?? "Not a member"}</td>
          <td><div className="actions">
            <button className="quiet" onClick={() => { setEditing(user); setDisplayName(user.displayName); }}>Edit profile</button>
            <button className="quiet" disabled={update.isPending} onClick={() => {
              const status = user.status === "suspended" || user.status === "disabled" ? "active" : "suspended";
              if (window.confirm(`Set ${user.displayName}'s status to ${status}?`)) update.mutate({ id: user.id, status });
            }}>{user.status === "suspended" || user.status === "disabled" ? "Activate" : "Suspend"}</button>
            <button className="quiet" disabled={update.isPending || user.status === "disabled"} onClick={() => {
              if (window.confirm(`Disable ${user.displayName}?`)) update.mutate({ id: user.id, status: "disabled" });
            }}>Disable</button>
            <button className="quiet" disabled={revoke.isPending} onClick={() => {
              if (window.confirm(`Revoke sessions for ${user.displayName}?`)) revoke.mutate(user.id);
            }}>Revoke sessions</button>
            <button className="quiet" disabled={busy} onClick={() => { void resetCredentials(user.id); }}>Reset credentials</button>
          </div></td></tr>)}</tbody></table></div>}
    </>}
    {editing && <Dialog title="Edit user profile" onClose={() => setEditing(null)}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); edit.mutate(); }}>
        <p>{editing.email}</p><label>Display name<input value={displayName} onChange={(event) => setDisplayName(event.target.value)} required maxLength={100} /></label>
        <ErrorMessage error={edit.error} /><button disabled={edit.isPending}>Save profile</button>
      </form>
    </Dialog>}
    {secret && <TemporaryPassword password={secret} onClose={() => setSecret("")} />}
  </section>;
}

export function PermissionsPanel({ client, workspace }: PanelProps) {
  const canManage = !!workspace?.access.permissions.includes("permission:manage");
  const permissions = useQuery({ queryKey: ["permissions", workspace?.id], queryFn: () => client.getPermissions(workspace!.id), enabled: canManage });
  const roles = ["owner", "editor", "viewer"] as const;
  const all = permissions.data ? [...new Set(roles.flatMap((role) => permissions.data[role]))].sort() : [];
  return <section><h2>Roles and permissions</h2><p>Workspace roles are distinct from organisation-owner administration. Resource grants can override resource access.</p>
    {!workspace && <p>Select a workspace.</p>}
    {workspace && !canManage && <p>Permission management is not available for your role.</p>}<ErrorMessage error={permissions.error} />
    {canManage && permissions.isLoading && <p>Loading permissions...</p>}
    {permissions.data && <div className="table-wrap"><table><thead><tr><th>Permission</th><th>Description</th>{roles.map((role) => <th key={role}>{role}</th>)}</tr></thead>
      <tbody>{all.map((permission) => <tr key={permission}><td>{permission}</td><td>{permission.replaceAll(":", " · ")}</td>{roles.map((role) =>
        <td key={role}>{permissions.data[role].includes(permission) ? "Allowed" : "—"}</td>)}</tr>)}</tbody></table></div>}
  </section>;
}

export function ResourceAccessPanel({ client, workspace }: PanelProps) {
  const refresh = useRefresh();
  const queryClient = useQueryClient();
  const [blocked, setBlocked] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  const [agentResource, setAgentResource] = useState<"agent" | "tool">("agent");
  const [resourceType, setResourceType] = useState<"knowledge-collection" | "knowledge-document" | "quick-note" | "knowledge-source" | "connector">("knowledge-collection");
  const [resourceId, setResourceId] = useState("");
  const [subjectType, setSubjectType] = useState<"user" | "workspace-role">("user");
  const [subjectId, setSubjectId] = useState("");
  const [action, setAction] = useState<GrantAction>(workspace?.type === "knowledge" ? "knowledge:read" : "agent:read");
  const [effect, setEffect] = useState<"allow" | "deny">("deny");
  const [decision, setDecision] = useState<{ allowed: boolean; reasonCode: string } | null>(null);
  const enabled = !blocked && !!workspace && workspace.access.canAccessResources &&
    workspace.access.permissions.includes("permission:manage");
  const workspaceId = workspace?.id;
  const agentWorkspace = workspace?.type === "agent";
  useEffect(() => () => {
    if (!workspaceId || agentWorkspace) return;
    for (const queryKey of [["knowledge", workspaceId], ["quick-notes", workspaceId], ["members", workspaceId], ["grants", workspaceId]]) {
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
    }
  }, [workspaceId, agentWorkspace, queryClient]);
  const interval = agentWorkspace ? false : 1000;
  const catalog = useQuery({queryKey:["management",workspaceId],queryFn:()=>client.getAgentCatalog(workspaceId!),
    enabled:enabled && agentWorkspace && agentResource==="tool",refetchInterval:10000});
  const agents = useQuery({ queryKey: ["agents", workspace?.id], queryFn: () => client.listAgents(workspace!.id), enabled: enabled && agentWorkspace });
  const collections = useQuery({
    queryKey: ["knowledge", workspace?.id, "collections"], queryFn: () => client.listCollections(workspace!.id),
    enabled: enabled && !agentWorkspace, refetchInterval: interval, refetchIntervalInBackground: true
  });
  const documents = useQuery({
    queryKey: ["knowledge", workspace?.id, "documents"], queryFn: () => client.listDocuments(workspace!.id),
    enabled: enabled && !agentWorkspace, refetchInterval: interval, refetchIntervalInBackground: true
  });
  const notes = useQuery({
    queryKey: ["quick-notes", workspace?.id, "list"], queryFn: () => client.listQuickNotes(workspace!.id),
    enabled: enabled && !agentWorkspace, refetchInterval: interval, refetchIntervalInBackground: true
  });
  const sources = useQuery({
    queryKey: ["grants", workspace?.id, "sources"], queryFn: () => client.listSources(workspace!.id),
    enabled: enabled && !agentWorkspace, refetchInterval: interval, refetchIntervalInBackground: true
  });
  const connectors = useQuery({
    queryKey: ["grants", workspace?.id, "connectors"], queryFn: () => client.listConnectors(workspace!.id),
    enabled: enabled && !agentWorkspace, refetchInterval: interval, refetchIntervalInBackground: true
  });
  const members = useQuery({ queryKey: ["members", workspace?.id], queryFn: () => client.listMembers(workspace!.id), enabled,
    refetchInterval: interval, refetchIntervalInBackground: true });
  const grants = useQuery({ queryKey: ["grants", workspace?.id], queryFn: () => client.listResourceGrants(workspace!.id), enabled,
    refetchInterval: interval, refetchIntervalInBackground: true });
  const lostAccess = !agentWorkspace && [collections.error, documents.error, notes.error, sources.error, connectors.error, members.error, grants.error].some((error) =>
    error instanceof AgentContextApiError && (error.details.code === "FORBIDDEN" || error.details.code === "NOT_FOUND"));
  useEffect(() => { if (lostAccess) setBlocked(true); }, [lostAccess]);
  useEffect(() => {
    if (!blocked || !workspaceId) return;
    let active = true;
    setClearing(true);
    setRefreshError(null);
    const clear = async () => {
      const keys = [["knowledge", workspaceId], ["quick-notes", workspaceId], ["members", workspaceId], ["grants", workspaceId]];
      await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
      keys.forEach((queryKey) => queryClient.removeQueries({ queryKey }));
      try {
        await queryClient.invalidateQueries({ queryKey: ["workspaces"] }, { throwOnError: true });
      } catch (error) {
        if (active) setRefreshError(error);
      } finally {
        if (active) setClearing(false);
      }
    };
    void clear();
    return () => { active = false; };
  }, [blocked, workspaceId, queryClient]);
  const type = agentWorkspace ? agentResource : resourceType;
  const tools = !catalog.isError && catalog.data ? [...new Map(catalog.data.tools.map(({definition})=>[definition.id,{id:definition.id,name:definition.name}])).values()] : undefined;
  const resources = type === "tool" ? tools : agentWorkspace ? agents.data?.map((item) => ({ id: item.id, name: item.name })) :
    resourceType === "knowledge-collection" ? collections.data?.map((item) => ({ id: item.id, name: item.name })) :
      resourceType === "knowledge-document" ? documents.data?.map((item) => ({ id: item.id, name: item.title })) :
        resourceType === "quick-note" ? notes.data?.map((item) => ({ id: item.id, name: item.title })) :
          resourceType === "knowledge-source" ? sources.data?.map((item) => ({ id: item.id, name: item.name })) :
            connectors.data?.map((item) => ({ id: item.id, name: item.name }));
  const chosenResource = resources?.some((item) => item.id === resourceId) ? resourceId : resources?.[0]?.id ?? "";
  const chosenSubject = subjectId || (subjectType === "user" ? members.data?.[0]?.user.id : "viewer") || "";
  const create = useMutation({
    mutationFn: () => client.createResourceGrant(workspace!.id, {
      resourceType: type, resourceId: chosenResource, subjectType, subjectId: chosenSubject, actions: [action], effect, expiresAt: null
    }),
    onSuccess: async () => { setDecision(null); await refresh(); }
  });
  const remove = useMutation({ mutationFn: (id: string) => client.deleteResourceGrant(workspace!.id, id), onSuccess: refresh });
  const evaluate = useMutation({
    mutationFn: () => client.evaluatePermission(workspace!.id, { userId: chosenSubject, resourceType: type, resourceId: chosenResource, action }),
    onSuccess: setDecision
  });
  if (blocked || lostAccess) return <section><h2>Resource access</h2>
    <p role="alert">Workspace access changed. Protected content has been cleared.</p>
    <ErrorMessage error={refreshError} />
    <button type="button" disabled={clearing} onClick={() => setBlocked(false)}>Refresh access</button>
  </section>;
  return <section><h2>Resource access</h2><p>Manage grants for accessible agents, tools, collections, documents, quick notes, sources and connectors.</p>
    {!enabled ? <p>Resource access management requires workspace resource access and permission to manage grants.</p> : <>
      <ErrorMessage error={agents.error || (agentResource==="tool" && catalog.error) || collections.error || documents.error || notes.error || sources.error || connectors.error || members.error || grants.error || create.error || remove.error || evaluate.error} />
      {((agentWorkspace ? agents.isLoading : collections.isLoading || documents.isLoading || notes.isLoading || sources.isLoading || connectors.isLoading) || members.isLoading || grants.isLoading) && <p>Loading resource access...</p>}
      {resources && members.data && grants.data && !agents.error && !collections.error && !documents.error && !notes.error && !sources.error && !connectors.error && !members.error && !grants.error && <>
        <form className="card stack" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
          <h3>Add resource grant</h3>
          {agentWorkspace && <label>Resource type<select value={agentResource} onChange={event=>{const tool=event.target.value==="tool";
            setAgentResource(tool?"tool":"agent");setAction(tool?"tool:read":"agent:read");setResourceId("");setDecision(null);
          }}><option value="agent">Agent profile</option><option value="tool">Tool</option></select></label>}
          {!agentWorkspace && <label>Resource type<select value={resourceType} onChange={(event) => {
            const value = event.target.value;
            if (value === "knowledge-collection" || value === "knowledge-document" || value === "quick-note" ||
                value === "knowledge-source" || value === "connector") {
              setResourceType(value); setAction(value === "connector" ? "connector:read" : "knowledge:read"); setResourceId(""); setDecision(null);
            }
          }}><option value="knowledge-collection">Collection</option><option value="knowledge-document">Document</option>
            <option value="quick-note">Quick note</option><option value="knowledge-source">Source</option>
            <option value="connector">Connector</option></select></label>}
          <label>{type==="tool" ? "Tool" : agentWorkspace ? "Agent" : "Resource"}<select value={chosenResource} onChange={(event) => { setResourceId(event.target.value); setDecision(null); }}>
            {!chosenResource && <option value="">No accessible resources</option>}
            {resources.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
          <label>Subject type<select value={subjectType} onChange={(event) => {
            setSubjectType(CreateGrantInput.shape.subjectType.parse(event.target.value)); setSubjectId(""); setDecision(null);
          }}><option value="user">User</option><option value="workspace-role">Workspace role</option></select></label>
          <label>Subject<select value={chosenSubject} onChange={(event) => { setSubjectId(event.target.value); setDecision(null); }}>
            {subjectType === "user" ? members.data.map(({ user }) => <option value={user.id} key={user.id}>{user.displayName}</option>) :
              UpdateMemberInput.shape.role.options.map((role) => <option value={role} key={role}>{role}</option>)}</select></label>
          <label>Action<select value={action} onChange={(event) => { setAction(CreateGrantInput.shape.actions.element.parse(event.target.value)); setDecision(null); }}>
            {CreateGrantInput.shape.actions.element.options.filter((value) => value.startsWith(agentWorkspace ? agentResource+":" : resourceType === "connector" ? "connector:" : "knowledge:")).map((value) => <option key={value}>{value}</option>)}</select></label>
          <label>Effect<select value={effect} onChange={(event) => setEffect(CreateGrantInput.shape.effect.parse(event.target.value))}>
            <option value="deny">Deny</option><option value="allow">Allow</option></select></label>
          <div className="actions"><button disabled={!chosenResource || !chosenSubject || create.isPending}>Add grant</button>
            <button type="button" className="secondary" disabled={!chosenResource || !chosenSubject || subjectType !== "user" || evaluate.isPending}
              onClick={() => evaluate.mutate()}>Evaluate access</button></div>
          {decision && <p role="status">{decision.allowed ? "Allowed" : "Denied"}: {decision.reasonCode}</p>}
        </form>
        <h3>Current grants</h3><div className="table-wrap"><table><thead><tr><th>Resource</th><th>Subject</th><th>Actions</th><th>Effect</th><th /></tr></thead>
          <tbody>{grants.data.map((grant) => <tr key={grant.id}><td>{grant.resourceType}: {resources.find((item) => item.id === grant.resourceId)?.name ?? grant.resourceId}</td>
            <td>{grant.subjectType}: {grant.subjectId}</td><td>{grant.actions.join(", ")}</td><td>{grant.effect}</td>
            <td><button className="quiet" onClick={() => { if (window.confirm("Remove this resource grant?")) remove.mutate(grant.id); }}>Remove</button></td></tr>)}</tbody></table></div>
      </>}
    </>}
  </section>;
}

type AuditFilters = Parameters<AgentContextApiClient["listAuditEvents"]>[0];
export function AuditPanel({ client, workspace, workspaces, user }: PanelProps & { workspaces: Workspace[]; user: User }) {
  const owner = user.organisationRole === "organisation-owner";
  const enabled = owner || !!workspace?.access.permissions.includes("audit:read");
  const [scope, setScope] = useState("");
  const [action, setAction] = useState("");
  const [resourceType, setType] = useState("");
  const [resourceId, setId] = useState("");
  const [outcome, setOutcome] = useState<AuditFilters["outcome"]>();
  const [selected, select] = useState("");
  const [query, setQuery] = useState<AuditFilters>({ offset: 0, limit: 10 });
  const workspaceId = owner ? scope : workspace?.id;
  const events = useCurrentRead(["audit", workspaceId ?? "", JSON.stringify(query)], enabled, signal =>
    client.listAuditEvents({ ...query, ...(workspaceId && { workspaceId }) }, signal));
  const visible = events.data?.items.some(row => row.id === selected);
  const detail = useCurrentRead(["audit-detail", workspaceId ?? "", selected], !!visible && enabled, signal =>
    client.getAuditEvent(selected, workspaceId || undefined, signal));
  function page(offset: number) { select(""); setQuery({ ...query, offset }); }
  return <section><h2>Audit logs</h2><p>Events are held in this process. Restart and reset can remove history. Production durability and tamper resistance are unavailable.</p>
    {enabled && <><form className="inline-form" onSubmit={e => {
      e.preventDefault(); select(""); setQuery({ offset: 0, limit: 10, ...(action && { action }), ...(outcome && { outcome }),
        ...(resourceType && { resourceType }), ...(resourceId && { resourceId }) });
    }}>
      {owner ? <label>Audit scope<select value={scope} onChange={e => { setScope(e.target.value); page(0); }}><option value="">Organisation</option>
        {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label> : <p>Workspace: {workspace?.name}</p>}
      <label>Filter by action<input maxLength={128} value={action} onChange={e => setAction(e.target.value)} placeholder="e.g. approval:consumed"/></label>
      <label>Outcome<select aria-label="Outcome" value={outcome ?? ""} onChange={e => setOutcome(e.target.value ? AuditEventDto.shape.outcome.parse(e.target.value) : undefined)}>
        <option value="">All outcomes</option>{AuditEventDto.shape.outcome.options.map(v => <option key={v}>{v}</option>)}</select></label>
      <label>Resource type<input maxLength={128} value={resourceType} onChange={e => setType(e.target.value)}/></label>
      <label>Resource ID<input maxLength={128} value={resourceId} onChange={e => setId(e.target.value)}/></label><button>Apply filter</button></form>
    <ErrorMessage error={events.error}/>{events.isLoading && <p>Loading audit events…</p>}
    {events.data && <>{!events.data.items.length ? <p>No audit events match the filters.</p> : <div className="table-wrap"><table><thead><tr>
      <th>Timestamp (UTC)</th><th>Actor</th><th>Action</th><th>Resource</th><th>Workspace</th><th>Outcome</th><th>Request ID</th><th>Inspect</th>
    </tr></thead><tbody>{events.data.items.map(row => <tr key={row.id}><td><time dateTime={row.timestamp}>{row.timestamp}</time></td>
      <td>{row.actorId ?? "System"}</td><td>{row.action}</td><td>{row.resourceType} · {row.resourceId ?? "—"}</td>
      <td>{row.workspaceId ?? "Organisation"}</td><td>{row.outcome}</td><td>{row.requestId}</td>
      <td><button className="quiet" onClick={() => select(row.id)}>Details</button></td></tr>)}</tbody></table></div>}
      <div className="actions"><button className="secondary" disabled={!query.offset} onClick={() => page(Math.max(0, query.offset - 10))}>Previous</button>
        <span>{events.data.items.length ? query.offset + 1 : 0}–{Math.min(query.offset + 10, events.data.total)} of {events.data.total}</span>
        <button className="secondary" disabled={query.offset + 10 >= Math.min(events.data.total, 1000001)} onClick={() => page(query.offset + 10)}>Next</button></div></>}
    {visible && <Dialog title="Audit event" onClose={() => select("")}><ErrorMessage error={detail.error}/>
      {detail.data && <><h4>{detail.data.action}</h4><dl className="details">
        {Object.entries(detail.data).filter(([key]) => key !== "metadata" && key !== "action").map(([key, value]) =>
          <div key={key}><dt>{key}</dt><dd>{String(value ?? "—")}</dd></div>)}
        {Object.entries(detail.data.metadata).map(([key, value]) => <div key={key}><dt>{
          key === "correlationId" && detail.data?.resourceType === "approval" ? "Execution ID" :
          key === "correlationId" && detail.data?.action.includes("delegation") ? "Connector grant ID" : key
        }</dt><dd>{String(value)}</dd></div>)}</dl></>}</Dialog>}</>}
  </section>;
}
