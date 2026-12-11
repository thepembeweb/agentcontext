import GitHubManagementPanel, { readGitHubReturn } from "./github-management";
import { readAtlassianReturn } from "./atlassian-return";
import { QueryClient, QueryClientProvider, useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from "react";
import { AgentContextApiClient, AgentContextApiError } from "@agentcontext/api-client";
import { AgentArchetype } from "@agentcontext/contracts";
import { ErrorMessage } from "./ui";
import { sessionWriteKey } from "./realm-write";
import { protectedReadAgeMs } from "./current-connector-read";
import { governancePages } from "./governance-access";
import "./styles.css";
import type { Selection, ScoutHandoff } from "./builder-fields";
import { useBuilderPublication } from "./builder-publication";
import { readCitationLink } from "./citation-link";
import { readTaskLink } from "./task-links";
const ScenarioLab = import.meta.env.VITE_RUNTIME_MODE === "live" ? null : lazy(() => import("./scenario-lab"));
const QaDevui = import.meta.env.DEV && import.meta.env.VITE_QA_DEVUI === true
  ? lazy(() => import("./qa-devui/panel")) : null;
const SkillAuthoring = lazy(() => import("./skill-authoring"));
const AgentBuilder = lazy(() => import("./agent-builder"));

const Artifacts = lazy(() => import("./artifacts"));
const Scouts = lazy(() => import("./scouts"));
const Triggers = lazy(() => import("./triggers"));
const TaskManagement = lazy(() => import("./task-management").then(m => ({ default: m.TaskManagement })));
const TaskDetails = lazy(() => import("./task-management").then(m => ({ default: m.TaskDetails })));
const TaskExecution = lazy(() => import("./task-management").then(m => ({ default: m.TaskExecution })));
const NotificationEntry = lazy(() => import("./task-notifications").then(m => ({ default: m.NotificationEntry })));
const NotificationCentre = lazy(() => import("./task-notifications").then(m => ({ default: m.NotificationCentre })));
const NotificationDetails = lazy(() => import("./task-notifications").then(m => ({ default: m.NotificationDetails })));
const PrivateNotificationConversation = lazy(() => import("./task-notifications").then(m => ({ default: m.PrivateNotificationConversation })));
const AgentEvals = lazy(() => import("./agent-evals"));
const TraceExplorer = lazy(() => import("./trace-explorer"));
const ToolPolicies = lazy(() => import("./tool-policies"));
const ApprovalInbox = lazy(() => import("./operation-review").then(m => ({ default: m.ApprovalInbox })));

const ExecutionExperience = lazy(()=>import("./execution-experience"));
const ManagementPages = lazy(() => import("./agent-management"));
const AgentConnectors = lazy(() => import("./agent-connectors"));
const AtlassianManagement = lazy(() => import("./atlassian-management"));
const AuditPanel = lazy(() => import("./governance").then((module) => ({ default: module.AuditPanel })));
const GovernanceOverview = lazy(() => import("./governance").then((module) => ({ default: module.GovernanceOverview })));
const MembersPanel = lazy(() => import("./governance").then((module) => ({ default: module.MembersPanel })));
const OrganisationPanel = lazy(() => import("./governance").then((module) => ({ default: module.OrganisationPanel })));
const OverviewPanel = lazy(() => import("./governance").then((module) => ({ default: module.OverviewPanel })));
const PermissionsPanel = lazy(() => import("./governance").then((module) => ({ default: module.PermissionsPanel })));
const ResourceAccessPanel = lazy(() => import("./governance").then((module) => ({ default: module.ResourceAccessPanel })));
const UsersPanel = lazy(() => import("./governance").then((module) => ({ default: module.UsersPanel })));
const WorkspacesPanel = lazy(() => import("./governance").then((module) => ({ default: module.WorkspacesPanel })));
const CollectionsPanel = lazy(() => import("./knowledge").then((module) => ({ default: module.CollectionsPanel })));
const KnowledgeOverviewPanel = lazy(() => import("./knowledge-workspace").then((module) => ({ default: module.KnowledgeOverviewPanel })));
const KnowledgeGraphPanel = lazy(() => import("./knowledge-workspace").then((module) => ({ default: module.KnowledgeGraphPanel })));
const QuickNotesPanel = lazy(() => import("./quick-notes").then((module) => ({ default: module.QuickNotesPanel })));
const SourceManagementPanel = lazy(() => import("./source-management").then((module) => ({ default: module.SourceManagementPanel })));
const RefineryPanel = lazy(() => import("./refinery").then((module) => ({ default: module.RefineryPanel })));
const SearchPanel = lazy(() => import("./search").then((module) => ({ default: module.SearchPanel })));
const EvaluationsPanel = lazy(() => import("./evaluations").then((module) => ({ default: module.EvaluationsPanel })));

const initialGitHubReturn = readGitHubReturn();
let initialAtlassianReturn = readAtlassianReturn();

interface AppProps { runtimeMode: "mock" | "simulated" | "live" }
type User = Awaited<ReturnType<AgentContextApiClient["currentUser"]>>;
export type SessionTransition = (signal: AbortSignal) => Promise<{
  message?: string;
  email?: string;
  recover?: SessionTransition;
}>;
type SessionHandoff = { message?: string; email?: string; verifySession?: true };
let nextRealmId = 0;
function createRealm() {
  return {
    id: ++nextRealmId,
    client: new AgentContextApiClient(),
    queries: new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 1000 }, mutations: { retry: false } }
    })
  };
}

const navigation = [
  { heading: "Platform", items: ["Overview"] },
  { heading: "Knowledge", items: ["Knowledge", "Collections", "Quick Notes", "Knowledge Sources", "Knowledge Refinery", "Search", "Knowledge Evaluations", "Graph Explorer"] },
  { heading: "Agents", items: ["Agents", "Agent Catalog", "AWS connectors", "My Agents", "Tasks", "Executions", "Trace Explorer", "Skills", "Tools", "Agent Builder", "Scouts", "Triggers", "Artifacts"] },
  { heading: "Governance", items: ["Governance", "Users", "Workspaces", "Memberships", "Roles and permissions", "Resource access", "Tool Policies", "Approval Inbox", "Agent Evals", "Audit logs", "Usage"] },
  { heading: "Settings", items: ["Profile", "Organisation", "Workspace settings", "Atlassian", ...(ScenarioLab ? ["Demo environment"] : [])] }
];
const implemented = new Set(["Overview", "Knowledge", "Collections", "Quick Notes", "Knowledge Sources", "Knowledge Refinery", "Agents", "Governance", "Tool Policies", "Approval Inbox", "Users", "Workspaces", "Memberships",
  "Roles and permissions", "Resource access", "Audit logs", "Profile", "Workspace settings", "Atlassian", "Demo environment", "Organisation", "Search",
  "Skill Authoring", "Agent Builder", "Agent Catalog", "AWS connectors", "Skills", "Tools", "My Agents", "Executions", "Trace Explorer", "Agent Evals", "Knowledge Evaluations", "Graph Explorer", "Triggers", "Scouts", "Artifacts", "Tasks", "Notifications", "Task execution"]);

export default function App({ runtimeMode }: AppProps) {
  const [realm, setRealm] = useState<ReturnType<typeof createRealm> | null>(createRealm);
  const currentRealm = useRef(realm);
  const transition = useRef<AbortController>(null);
  const retrying = useRef(false);
  const [recovery, setRecovery] = useState<Awaited<ReturnType<SessionTransition>>>();
  const [handoff, setHandoff] = useState<SessionHandoff>();

  useEffect(() => () => transition.current?.abort(), []);

  function installRealm(next: typeof realm) {
    const previous = currentRealm.current;
    currentRealm.current = next;
    if (previous) {
      previous.client.dispose();
      void previous.queries.cancelQueries();
      previous.queries.clear();
    }
    setRealm(next);
  }

  function replaceRealm(expected: NonNullable<typeof realm>, nextHandoff?: SessionHandoff) {
    if (currentRealm.current !== expected) return;
    setHandoff(nextHandoff);
    installRealm(createRealm());
  }

  async function runTransition(operation: SessionTransition, controller: AbortController) {
    if (retrying.current || controller.signal.aborted) return;
    retrying.current = true;
    setRecovery(undefined);
    try {
      const result = await operation(controller.signal);
      if (transition.current !== controller || controller.signal.aborted) return;
      if (result.recover) setRecovery(result);
      else {
        transition.current = null;
        setHandoff(result);
        installRealm(createRealm());
      }
    } finally { retrying.current = false; }
  }

  function beginTransition(expected: NonNullable<typeof realm>, operation: SessionTransition) {
    if (currentRealm.current !== expected || transition.current ||
        expected.queries.isMutating({ mutationKey: sessionWriteKey })) return;
    const controller = new AbortController();
    transition.current = controller;
    window.history.replaceState(null, "", window.location.pathname);
    installRealm(null);
    void runTransition(operation, controller);
  }

  if (!realm) return QaDevui && <main className="auth-page">
    <section className="auth-card" aria-label="Session transition">
      <p role="status">{recovery?.message ?? "Switching session…"}</p>
      {recovery?.recover && <button type="button" onClick={() => {
        const controller = transition.current;
        if (controller && recovery.recover) void runTransition(recovery.recover, controller);
      }}>Retry sign out</button>}
    </section>
  </main>;

  realm.client.onSessionInvalidated = () => replaceRealm(realm);
  return <QueryClientProvider key={realm.id} client={realm.queries}>
    <SessionApp runtimeMode={runtimeMode} client={realm.client} replaceRealm={() => replaceRealm(realm)}
      replaceScenarioRealm={message => {
        if (currentRealm.current !== realm) return;
        window.history.replaceState(null, "", window.location.pathname);
        replaceRealm(realm, message ? { message, verifySession: true } : undefined);
      }} handoff={handoff} beginTransition={QaDevui ? operation => beginTransition(realm, operation) : undefined} />
  </QueryClientProvider>;
}

function SessionApp({ runtimeMode, client, replaceRealm, replaceScenarioRealm, handoff, beginTransition }: AppProps & {
  client: AgentContextApiClient;
  replaceRealm: () => void;
  replaceScenarioRealm: (message?: string) => void;
  handoff: SessionHandoff | undefined;
  beginTransition: ((operation: SessionTransition) => void) | undefined;
}) {
  const [authoring] = useState(() => new Map<string, import("./skill-authoring").SessionPointer>());
  const [authoringStart,setAuthoringStart] = useState<{ws:string; base:import("./builder-fields").Pin | null; profile?:string}>();
  const gitHubReturn = runtimeMode === "live" ? initialGitHubReturn : null;
  const [atlassianReturn, setAtlassianReturn] = useState(initialAtlassianReturn);
  const [page, setPage] = useState(atlassianReturn ? "Atlassian" : gitHubReturn ? "Organisation" : handoff ? "Overview" : "Agents");
  const [taskHash, setTaskHash] = useState(() => window.location.hash);
  const durableTasks = runtimeMode === "live" && import.meta.env.VITE_ENABLE_DURABLE_TASKS === "true";
  const tasksAvailable = runtimeMode !== "live" || durableTasks;
  const taskLink = tasksAvailable ? readTaskLink(taskHash) : undefined;
  const sourceLink = readCitationLink(taskHash);
  const active = sourceLink ? "Collections" : !taskLink ? page : taskLink.kind === "task" ? "Tasks" : taskLink.kind === "execution" ? "Task execution" : "Notifications";
  useEffect(() => {
    const sync = () => setTaskHash(window.location.hash);
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  function setActive(next: string) {
    if (sourceLink && workspaces.data?.some(item => item.id === sourceLink.id)) setWorkspaceId(sourceLink.id);
    if (readTaskLink(window.location.hash) || readCitationLink(window.location.hash)) {
      window.history.pushState(null, "", window.location.pathname + window.location.search);
      setTaskHash("");
    }
    if (next !== "Knowledge Sources") setSourceEnrollment(undefined);
    if (next === "Collections" && !workspaces.error && selectedWorkspace?.type === "knowledge" &&
      selectedWorkspace.access.canAccessResources) {
      // Returning through a suspended route can reuse the existing Collections observer.
      void cache.invalidateQueries({ queryKey: ["knowledge", selectedWorkspace.id, "collections"], exact: true });
    }
    setPage(next);
  }
  const [runLink, setRunLink] = useState<{ws:string; id:string; after?:string | undefined; reportId?:string | undefined} | null>(null);
  const [launch,setLaunch]=useState<{ws:string;id:string}|null>(null);
  const [template, setTemplate] = useState<{ ws: string; value: Selection }>();
  const [scout, setScout] = useState<{ ws: string; value: ScoutHandoff }>();
  const [reviewedSchedules] = useState(() => new Map<string, ScoutHandoff>());
  const [sourceEnrollment, setSourceEnrollment] = useState<{ workspaceId: string; connectorId: string }>();
  const [workspaceId, setWorkspaceId] = useState(atlassianReturn && "workspace" in atlassianReturn ? atlassianReturn.workspace : "");
  const [email, setEmail] = useState(handoff?.email ?? "");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const verifySession = QaDevui && runtimeMode !== "live" && handoff?.verifySession;
  const user = useQuery({
    queryKey: ["user"], retry: false,
    queryFn: query => verifySession
      ? client.currentUser(AbortSignal.any([query.signal, AbortSignal.timeout(protectedReadAgeMs)]))
      : client.currentUser()
  });
  const cache = useQueryClient();
  const sessionWritePending = useIsMutating({ mutationKey: sessionWriteKey }) > 0;
  function writeSession(mutate: () => void) {
    if (!cache.isMutating({ mutationKey: sessionWriteKey })) mutate();
  }
  const login = useMutation({
    mutationKey: sessionWriteKey,
    mutationFn: () => client.login(email, password),
    onSuccess: () => replaceRealm()
  });
  const changePassword = useMutation({
    mutationKey: sessionWriteKey,
    mutationFn: () => client.changePassword(password, newPassword),
    onSuccess: () => replaceRealm()
  });
  const logout = useMutation({
    mutationKey: sessionWriteKey,
    mutationFn: () => client.logout(),
    onSuccess: () => replaceRealm()
  });
  const workspaces = useQuery({
    queryKey: ["workspaces", user.data?.id], queryFn: () => client.listWorkspaces(),
    refetchInterval: 3000, refetchIntervalInBackground: true,
    enabled: !!user.data && !user.data.mustChangePassword
  });
  const selectedWorkspace = sourceLink ? workspaces.data?.find(w => w.id === sourceLink.id) : workspaces.data?.find((workspace) => workspace.id === (workspaceId || taskLink?.ws))
    ?? workspaces.data?.find((workspace) => workspace.type === "agent") ?? workspaces.data?.[0];
  const publication = useBuilderPublication(user.data?.organisationId, selectedWorkspace?.id);
  const signOut = () => writeSession(logout.mutate);
  function selectWorkspace(id: string) {
    if (workspaces.isError || !workspaces.data?.some(item => item.id === id)) return;
    setLaunch(null);setRunLink(null);setTemplate(undefined);setScout(undefined);
    if (sourceLink) setActive("Collections");
    if (taskLink) setActive(taskLink.kind === "task" || taskLink.kind === "execution" ? "Tasks" : "Notifications");
    setWorkspaceId(id);
  }

  const sessionExpired = user.error instanceof AgentContextApiError && user.error.details.code === "UNAUTHORIZED";
  if (verifySession && !user.data && !sessionExpired) return <main className="auth-page">
    <section className="auth-card" aria-label="Session recovery">
      <h1>Verify the current session</h1>
      <p>{handoff?.message}</p>
      <p role="status">{user.isFetching ? "Checking the current session…" : "The current session is unavailable. Check again when connectivity returns."}</p>
      <button type="button" disabled={user.isFetching} onClick={() => void user.refetch()}>Check current session</button>
    </section>
  </main>;
  if (user.isLoading) return <main className="auth-page">
    <p>Loading session...</p><span className="mode" data-testid="runtime-mode">{runtimeMode} mode</span>
  </main>;
  if (!user.data || sessionExpired || user.data.mustChangePassword) {
    const needsChange = !!user.data && !sessionExpired;
    return <main className="auth-page">
      <section className="auth-card" data-testid="app-ready">
        <div className="brand"><span className="brand-mark">A</span><strong>AgentContext</strong></div>
        <p className="eyebrow">PLATFORM ACCESS</p>
        <h1>{needsChange ? "Change your temporary password" : "Welcome back"}</h1>
        <p>{needsChange ? "Set a new password before accessing your workspace." : "Sign in to your organisation."}</p>
        <span className="mode" data-testid="runtime-mode">{runtimeMode} mode</span>
        {handoff?.message && <p className="notice" role="status">{handoff.message}</p>}
        {runtimeMode === "mock" && <p className="notice">Browser mock mode uses synthetic data. Do not enter real credentials.</p>}
        {!needsChange ? <form className="stack" onSubmit={(event) => { event.preventDefault(); writeSession(login.mutate); }}>
          <label>Email<input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required /></label>
          <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
          <button type="submit" disabled={sessionWritePending}>Sign in</button>
          <ErrorMessage error={login.error} />
          {user.error && !(user.error instanceof AgentContextApiError && user.error.details.code === "UNAUTHORIZED") &&
            <ErrorMessage error={user.error} />}
        </form> : <form className="stack" onSubmit={(event) => { event.preventDefault(); writeSession(changePassword.mutate); }}>
          <label>Current password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
          <label>New password<input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={12} required /></label>
          <button type="submit" disabled={sessionWritePending}>Change password</button>
          <button type="button" className="secondary" disabled={sessionWritePending} onClick={signOut}>Sign out</button>
          <ErrorMessage error={changePassword.error || logout.error} />
        </form>}
      </section>
    </main>;
  }

  const currentUser = user.data;
  const workspace = workspaces.error ? undefined : selectedWorkspace;
  const orgOwner = currentUser.organisationRole === "organisation-owner";
  const pages = governancePages(workspace, orgOwner);
  const available = (item: string) => item === "AWS connectors"
    ? orgOwner || (workspace?.type === "agent" && workspace.access.canAccessResources)
    : item === "Tasks" ? tasksAvailable
    : !Object.hasOwn(pages, item) || pages[item as keyof typeof pages];
  const taskWorkspace = workspace?.type === "agent" && workspace.status === "active" && workspace.access.canAccessResources ? workspace.id : undefined;
  const taskScope = JSON.stringify([currentUser.organisationId, currentUser.id, taskWorkspace]);
  const taskPage = ["Tasks", "Notifications", "Task execution"].includes(active);
  const panels = {
    client, workspace
  };
  return <div className="app-shell" data-testid="app-ready">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">A</span><strong>AgentContext</strong></div>
      <p className="sidebar-caption">WORKSPACE PLATFORM</p>
      <nav aria-label="Main navigation">
        {navigation.map((group) => <div className="nav-group" key={group.heading}>
          <p>{group.heading}</p>
          {group.items.filter(available).map((item) => <button key={item} type="button" className={`nav-item ${active === item ? "selected" : ""}`}
            aria-current={active === item ? "page" : undefined} onClick={() => {setLaunch(null);setRunLink(null);setTemplate(undefined);setScout(undefined);setActive(item);}}>
            <span>{item}</span>{!implemented.has(item) && <span className="planned-label">Planned</span>}
          </button>)}
        </div>)}
      </nav>
    </aside>
    <div className="app-main">
      <header className="topbar">
        <div><p className="topbar-label">Organisation</p><strong>{currentUser.organisationId}</strong></div>
        <div className="topbar-actions">
          <label>Workspace<select value={workspace?.id ?? ""} onChange={event => selectWorkspace(event.target.value)}>
            {!workspace && <option value="">No accessible workspace</option>}
            {workspaces.data?.map((item) => <option key={item.id} value={item.id}>{item.name}{!item.access.canAccessResources ? " (admin only)" : ""}</option>)}
          </select></label>
          {tasksAvailable && <Suspense fallback={null}>
            <NotificationEntry key={taskScope} client={client} ws={taskWorkspace} active={active === "Notifications"} open={() => setActive("Notifications")} />
          </Suspense>}
          <span className="mode" data-testid="runtime-mode">{runtimeMode} mode</span>
          <details className="profile-menu"><summary>{currentUser.displayName}</summary>
            <div className="profile-popover"><p>Signed in as {currentUser.displayName}</p><p>{currentUser.email}</p>
              <button type="button" className="quiet" onClick={() => setActive("Profile")}>Profile</button>
              <button type="button" className="quiet" disabled={sessionWritePending} onClick={signOut}>Sign out</button></div>
          </details>
        </div>
      </header>
      <main className="content" id="main-content">
        <p className="breadcrumbs">AgentContext <span>/</span> {active}</p>
        {runtimeMode === "mock" && <p className="notice">Browser mock mode uses synthetic data. Do not enter real credentials.</p>}
        {handoff?.message && <p className="notice" role="status">{handoff.message}</p>}
        <ErrorMessage error={logout.error || workspaces.error} />
        {workspaces.isLoading && <p>Loading workspaces...</p>}
        <Suspense fallback={<p>Loading workspace panel...</p>}>
        {taskPage && tasksAvailable && (taskWorkspace && (!taskLink || taskLink.ws === taskWorkspace) ? (() => {
          const scope = { client, ws: taskWorkspace };
          const props = { ...scope, mode: runtimeMode === "live" ? "simulated" as const : runtimeMode, durable: durableTasks, owner: currentUser.displayName, storageKey: `agentcontext-task-management/v1/${runtimeMode}/${taskScope}`,
            consent: () => setActive("AWS connectors") };
          if (taskLink?.kind === "task") return <TaskDetails key={taskScope + taskHash} {...props} link={taskLink} back={() => setActive("Tasks")} />;
          if (taskLink?.kind === "notification") return <NotificationDetails key={taskScope + taskHash} {...scope} link={taskLink} />;
          if (taskLink?.kind === "conversation") return <PrivateNotificationConversation key={taskScope + taskHash} {...scope} link={taskLink} openOrigin={id => { setLaunch({ ws: taskWorkspace, id }); setActive("My Agents"); }} />;
          if (taskLink?.kind === "execution") return <TaskExecution key={taskScope + taskHash} {...scope} mode={runtimeMode === "live" ? "durable" : runtimeMode} link={taskLink} />;
          if (active === "Tasks") return <TaskManagement key={taskScope} {...props} />;
          return <NotificationCentre key={taskScope + taskHash} {...scope} initialTask={taskLink?.task} />;
        })() : !workspaces.isLoading && <section className="stack"><h2>{active}</h2>
          <p role="status">{taskLink ? "This link is unavailable in the current workspace." : workspace?.type === "agent" && !workspace.access.canAccessResources ?
            "Access is denied in this workspace." : "Select an available Agent Workspace."}</p>
        </section>)}
        {active === "Overview" && workspaces.data && <OverviewPanel client={client} workspaces={workspaces.data}
          workspace={workspace} user={currentUser} navigate={setActive} />}
        {active === "Knowledge" && <KnowledgeOverviewPanel client={client} workspace={workspace} navigate={setActive} />}
        {active === "Graph Explorer" && <KnowledgeGraphPanel key={workspace?.id} client={client} workspace={workspace} />}
        {active === "Collections" && <CollectionsPanel key={sourceLink ? taskHash : workspace?.id} client={client} workspace={workspace} userId={currentUser.id} source={sourceLink} />}
        {active === "Quick Notes" && <QuickNotesPanel key={workspace?.id} client={client} workspace={workspace} userId={currentUser.id} />}
        {active === "Knowledge Sources" && <SourceManagementPanel key={currentUser.id + "/" + workspace?.id} client={client}
          workspace={workspace} userId={currentUser.id} preferredEnrollment={sourceEnrollment && sourceEnrollment.workspaceId === workspace?.id
            ? sourceEnrollment.connectorId : undefined} />}
        {active === "Knowledge Refinery" && <RefineryPanel key={workspace?.id} client={client} workspace={workspace} />}
        {active === "Search" && <SearchPanel key={workspace?.id} client={client} workspace={workspace} />}
        {active === "Knowledge Evaluations" && <EvaluationsPanel key={workspace?.id} client={client} workspace={workspace} userId={currentUser.id} />}
        {active === "Agents" && <AgentsPanel author={id=>{setAuthoringStart({ws:workspace!.id,base:null,profile:id});setActive("Skill Authoring");}} key={workspace?.id} client={client} workspace={workspace} initial={launch?.ws===workspace?.id?launch?.id:undefined} execute={id=>{setLaunch({ws:workspace!.id,id});setActive("My Agents");}} builder={()=>{setTemplate(undefined);setActive("Agent Builder");}} catalog={()=>setActive("Agent Catalog")} />}
        {["Agent Catalog","Skills","Tools"].includes(active) && <ManagementPages key={active+workspace?.id} client={client} workspace={workspace} page={active} authorSkill={base => {setAuthoringStart({ws:workspace!.id,base});setActive("Skill Authoring");}} guided={v=>{setTemplate({ws:workspace!.id,value:v});setActive("Agent Builder");}} openScouts={()=>setActive("Scouts")}/>}
        {active === "Skill Authoring" && workspace?.type === "agent" && workspace.access.canAccessResources &&
          <SkillAuthoring key={workspace.id} ws={workspace.id} client={client} mode={runtimeMode} pointers={authoring} base={authoringStart?.ws===workspace.id ? authoringStart.base : null} initialProfile={authoringStart?.ws===workspace.id ? authoringStart.profile : undefined}
            library={()=>{setAuthoringStart(undefined);setActive("Skills");}} />}
        {active === "Agent Builder" && (workspace?.type === "agent" && workspace.access.canAccessResources ?
          <AgentBuilder key={workspace.id} ws={workspace.id} client={client} mode={runtimeMode} publication={publication} organisationId={currentUser.organisationId} initial={template?.ws === workspace.id ? template.value : undefined}
            workspace={()=>{setLaunch(null);setActive("Agents");}} openProfile={id=>{setLaunch({ws:workspace.id,id});setActive("Agents");}}
            trace={id=>{setRunLink({ws:workspace.id,id});setActive("Trace Explorer");}}
            scheduling={value=>{setScout({ws:workspace.id,value});setRunLink(null);setActive("Scouts");}}/> : <p>Select an accessible Agent Workspace.</p>)}
        {["My Agents","Executions"].includes(active) && (workspace?.type==="agent" && workspace.access.canAccessResources ? <ExecutionExperience key={workspace.id+active} client={client} ws={workspace.id} mode={runtimeMode} profile={launch?.ws===workspace.id?launch.id:undefined} history={active==="Executions"} evaluate={pages["Agent Evals"] ? run=>{setRunLink({ws:workspace.id,id:run});setActive("Agent Evals");} : undefined} explore={(run,after)=>{setRunLink({ws:workspace.id,id:run,after});setActive("Trace Explorer");}} manage={id=>{setLaunch({ws:workspace.id,id});setActive("Agents");}}
          conversationScope={JSON.stringify([currentUser.organisationId, currentUser.id, workspace.id])} consent={() => setActive("AWS connectors")}/>:<p>Select an accessible Agent Workspace.</p>)}
        {active === "AWS connectors" && available(active) && <AgentConnectors key={currentUser.id + "/" + workspace?.id} client={client} workspace={workspace} workspaces={workspaces.data ?? []} userId={currentUser.id} orgAdmin={currentUser.organisationRole==="organisation-owner"} live={runtimeMode === "live"}/>}
        {active === "Atlassian" && (workspace ? <AtlassianManagement key={currentUser.id + "/" + workspace.id}
          workspace={workspace} client={client} returned={atlassianReturn} navigate={setActive}
          openSources={connectorId => { setSourceEnrollment({ workspaceId: workspace.id, connectorId }); setActive("Knowledge Sources"); }}
          showApprovals={!!pages["Approval Inbox"]} showAudit={!!pages["Audit logs"]}
          consumeReturn={() => { initialAtlassianReturn = null; setAtlassianReturn(null); }} />
          : <section><h2>Atlassian</h2><p>Select a workspace to manage Atlassian enrollments.</p></section>)}
        {active === "Governance" && <GovernanceOverview key={workspace?.id} client={client} user={currentUser} workspace={workspace} navigate={setActive} />}
        {!available(active) && <p>This page requires access in the selected workspace.</p>}
        {active === "Agent Evals" && pages["Agent Evals"] && workspace && <AgentEvals key={workspace.id} client={client} ws={workspace.id} initial={workspace.id===runLink?.ws ? runLink.id : undefined} explore={id=>{setRunLink({ws:workspace.id,id});setActive("Trace Explorer");}}/>}
        {active === "Artifacts" && (workspace?.type === "agent" && workspace.access.canAccessResources ?
          <Artifacts key={currentUser.id + "/" + workspace.id} client={client} ws={workspace.id}
            source={(id, reportId) => { setRunLink({ ws: workspace.id, id, reportId }); setActive(reportId ? "Scouts" : "Trace Explorer"); }}/> :
          <p>Select an accessible Agent Workspace.</p>)}
        {active === "Scouts" && (workspace?.type === "agent" && workspace.access.canAccessResources ?
          <Scouts reviewedSchedules={reviewedSchedules} organisationId={currentUser.organisationId} handoff={scout?.ws === workspace.id ? scout.value : undefined} reportId={runLink?.ws === workspace.id ? runLink.reportId : undefined} initial={runLink?.ws === workspace.id ? runLink.id : undefined} key={currentUser.id + "/" + workspace.id} client={client} ws={workspace.id} mode={runtimeMode}
            trace={id => { setRunLink({ ws: workspace.id, id }); setActive("Trace Explorer"); }}/> : <p>Select an accessible Agent Workspace.</p>)}
        {active === "Triggers" && (workspace?.type === "agent" && workspace.access.canAccessResources ?
          <Triggers key={workspace.id} client={client} ws={workspace.id} openRun={id => { setRunLink({ ws: workspace.id, id }); setActive("Trace Explorer"); }}/> :
          <p>Select an accessible Agent Workspace.</p>)}
        {active === "Trace Explorer" && pages["Trace Explorer"] && workspace && <TraceExplorer key={workspace.id} client={client} ws={workspace.id} initial={workspace.id===runLink?.ws ? runLink : undefined}/>}
        {active === "Tool Policies" && pages["Tool Policies"] && workspace && <ToolPolicies key={workspace.id} client={client} ws={workspace.id}/>}
        {active === "Approval Inbox" && pages["Approval Inbox"] && workspace && <ApprovalInbox key={workspace.id} client={client} ws={workspace.id} audit={pages["Audit logs"]}/>}
        {(active === "Workspaces" || active === "Workspace settings") && <WorkspacesPanel {...panels} workspaces={workspaces.data ?? []}
          onSelect={setWorkspaceId} canCreate={currentUser.organisationRole === "organisation-owner"} />}
        {active === "Workspace settings" && workspace?.connectorAccessMode === "independent" &&
          workspace.access.permissions.includes("connector:update") && <GitHubManagementPanel key={currentUser.id + "/" + workspace.id}
          client={client} workspace={workspace} workspaces={[]} live={runtimeMode === "live"} />}
        {active === "Memberships" && <MembersPanel key={workspace?.id} {...panels} />}
        {active === "Users" && <UsersPanel key={workspace?.id} {...panels} currentUser={currentUser} />}
        {active === "Roles and permissions" && <PermissionsPanel key={workspace?.id} {...panels} />}
        {active === "Resource access" && <ResourceAccessPanel key={workspace?.id} {...panels} />}
        {active === "Audit logs" && available(active) && <AuditPanel key={workspace?.id} client={client} workspace={workspace} workspaces={workspaces.data ?? []} user={currentUser} />}
        {active === "Profile" && <ProfilePanel client={client} user={currentUser} replaceRealm={replaceRealm}
          sessionWritePending={sessionWritePending} writeSession={writeSession} />}
        {active === "Organisation" && <OrganisationPanel client={client} user={currentUser} />}
        {active === "Organisation" && orgOwner && <GitHubManagementPanel key={currentUser.id} client={client}
          workspaces={workspaces.data ?? []} live={runtimeMode === "live"} returned={gitHubReturn} />}
        {active === "Demo environment" && ScenarioLab && <ScenarioLab client={client} workspace={taskWorkspace} user={currentUser}
          replaceRealm={replaceScenarioRealm} signOut={signOut} navigate={setActive} canNavigate={item => !!taskWorkspace && available(item)} />}
        {!implemented.has(active) && <section><h2>{active}</h2><p className="notice">Planned for a later milestone. This feature is not available yet.</p></section>}
        </Suspense>
      </main>
    </div>
    {QaDevui && beginTransition && runtimeMode !== "live" && <Suspense fallback={null}>
      <QaDevui key={currentUser.id} mode={runtimeMode} client={client} user={currentUser} workspace={workspace}
        workspaces={workspaces.isError ? undefined : workspaces.data} selectWorkspace={selectWorkspace}
        sessionWritePending={sessionWritePending} beginTransition={beginTransition} replaceRealm={replaceScenarioRealm}
        agentWorkspace={taskWorkspace} navigate={setActive} canNavigate={item => !!taskWorkspace && available(item)} />
    </Suspense>}
  </div>;
}

function AgentsPanel({ client, workspace, catalog, builder, initial,execute,author }: { author(id:string):void; builder(): void; initial:string|undefined; execute:(id:string)=>void; catalog:()=>void; client: AgentContextApiClient; workspace: Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number] | undefined }) {
  const [name, setName] = useState("");
  const [selected,setSelected] = useState(initial??"");
  const [filter,setFilter] = useState("");
  const [archetype, setArchetype] = useState<(typeof AgentArchetype.options)[number]>("investigator");
  const queryClient = useQueryClient();
  const agents = useQuery({
    queryKey: ["agents", workspace?.id], queryFn: () => client.listAgents(workspace!.id), refetchInterval: 10000,
    enabled: !!workspace && workspace.type === "agent" && workspace.access.canAccessResources
  });
  const create = useMutation({
    mutationFn: () => client.createAgent(workspace!.id, { name, archetype }),
    onSuccess: async () => { setName(""); await queryClient.invalidateQueries({ queryKey: ["agents"] }); }
  });
  function submit(event: FormEvent) { event.preventDefault(); create.mutate(); }
  if (selected) return <ManagementPages page="Agents" teachAgent={author} execute={execute} profileId={selected} client={client} workspace={workspace} back={()=>setSelected("")}/>;
  return <section><div className="page-heading"><div><p className="eyebrow">AGENT WORKSPACE</p><h2>Agents</h2><p>Profiles in {workspace?.name ?? "your selected workspace"}.</p></div></div>
    {workspace?.type === "agent" && workspace.access.canAccessResources ? <>
      {agents.data && !agents.isError && <div className="metric-grid"><div className="metric">Accessible profiles<strong>{agents.data.length}</strong></div>
        <div className="metric">Active profiles<strong>{agents.data.filter(a=>a.status==="active").length}</strong></div>
        <div className="metric">Draft or disabled<strong>{agents.data.filter(a=>a.status!=="active").length}</strong></div></div>}
      {workspace.access.permissions.includes("agent:create") && <button onClick={builder}>Create from template</button>}{" "}
      <button className="secondary" onClick={catalog}>Browse agent catalog</button>
      {workspace.access.permissions.includes("agent:create") && <form className="inline-form card" onSubmit={submit}>
        <label>Agent name<input aria-label="Agent name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Agent name" /></label>
        <label>Agent archetype<select aria-label="Agent archetype" value={archetype} onChange={(event) => setArchetype(AgentArchetype.parse(event.target.value))}>
          {AgentArchetype.options.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
        <button type="submit" disabled={create.isPending}>Create agent</button>
      </form>}
      <ErrorMessage error={create.error || agents.error} />
      {agents.isLoading && <p>Loading agents...</p>}
      <label className="search-label">Find a profile<input value={filter} onChange={e=>setFilter(e.target.value)}/></label>
      {agents.data?.length===0 && <p>No accessible profiles.</p>}
      {agents.data && !agents.isError && <div className="table-wrap"><table><thead><tr><th>Name</th><th>Archetype</th><th>Status</th></tr></thead>
        <tbody>{agents.data.filter(a=>a.name.toLowerCase().includes(filter.toLowerCase())).map((agent) => <tr key={agent.id}><td><button className="quiet" onClick={()=>setSelected(agent.id)}>{agent.name}</button></td><td>{agent.archetype}</td><td>{agent.status}</td></tr>)}</tbody></table></div>}
    </> : <p>{workspace && !workspace.access.canAccessResources
      ? "Administrative access only. Join this workspace to access resources." : "Select an agent workspace."}</p>}
  </section>;
}

function ProfilePanel({ user, client, replaceRealm, sessionWritePending, writeSession }: {
  user: User; client: AgentContextApiClient; replaceRealm(): void; sessionWritePending: boolean; writeSession(mutate: () => void): void;
}) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const queryClient = useQueryClient();
  const profile = useMutation({
    mutationFn: () => client.updateUser(user.id, { displayName }),
    onSuccess: (updated) => queryClient.setQueryData(["user"], updated)
  });
  const password = useMutation({
    mutationKey: sessionWriteKey,
    mutationFn: () => client.changePassword(currentPassword, newPassword),
    onSuccess: () => replaceRealm()
  });
  return <section><h2>Profile</h2><p>{user.email} · {user.organisationRole}</p>
    <div className="panel-grid">
      <form className="card stack" onSubmit={(event) => { event.preventDefault(); profile.mutate(); }}>
        <h3>Display name</h3><label>Display name<input value={displayName} onChange={(event) => setDisplayName(event.target.value)} required maxLength={100} /></label>
        <button disabled={profile.isPending}>Save profile</button><ErrorMessage error={profile.error} />
        {profile.isSuccess && <p role="status">Profile updated.</p>}
      </form>
      <form className="card stack" onSubmit={(event) => { event.preventDefault(); writeSession(password.mutate); }}>
        <h3>Change password</h3><label>Current password<input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label>
        <label>New password<input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={12} required /></label>
        <button disabled={sessionWritePending}>Change password</button><ErrorMessage error={password.error} />
        {password.isSuccess && <p role="status">Password changed.</p>}
      </form>
    </div>
  </section>;
}
