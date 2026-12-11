import { useState } from "react";
import { AgentContextApiError, type AgentContextApiClient } from "@agentcontext/api-client";
import { AgentTaskDto, TriggerScheduleDto } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { RunInspector } from "./run-inspector";
import { TaskBackgroundConsent } from "./task-background-consent";
import { TaskPanel } from "./task-card";
import { TaskConfigurationDetails, taskConditionLabel, taskNotificationLabel } from "./task-configuration";
import { TaskConversation } from "./task-conversation";
import { taskHref, type TaskLink } from "./task-links";
import type { Task } from "./task-replacement";
import { scheduleLabel } from "./triggers";

export type TaskWorkspace = { client: AgentContextApiClient; ws: string };
type Props = TaskWorkspace & { durable?: boolean; mode: "mock" | "simulated"; owner: string; storageKey: string; consent(): void };
type Status = Task["status"];
const statuses = AgentTaskDto.shape.status.options;
const schedules = TriggerScheduleDto.options.map(schema => schema.shape.kind.value);
const emptyFilters = { text: "", status: "", agent: "", schedule: "", condition: "", delivery: "" };

export function statusText(status: string) {
  const words = status.replaceAll("_", " ").replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function accessDenied(error: unknown) {
  return error instanceof AgentContextApiError && ["FORBIDDEN", "UNAUTHORIZED"].includes(error.details.code);
}

export function useTaskAgents({ client, ws }: TaskWorkspace) {
  const agents = useCurrentRead(["task-agent-names", ws], true, signal => client.listAgents(ws, signal));
  return new Map(agents.data?.map(agent => [agent.id, agent.name]));
}

export function matchesTaskFilters(task: Task, filters: typeof emptyFilters, agentName?: string) {
  const config = task.version?.configuration;
  const query = filters.text.trim().toLowerCase();
  const fields = [task.status, ...(config ? [config.name, agentName ?? config.trigger.agentProfileId,
    scheduleLabel(config.trigger.schedule), taskConditionLabel(config.condition), taskNotificationLabel(config.notificationPolicy),
    task.version!.scope.region, task.version!.scope.resource] : [])];
  return (!query || fields.some(field => field.toLowerCase().includes(query))) &&
    (!filters.status || task.status === filters.status) &&
    (!filters.agent || config?.trigger.agentProfileId === filters.agent) &&
    (!filters.schedule || config?.trigger.schedule.kind === filters.schedule) &&
    (!filters.condition || !!config && (config.condition.kind === "unconditional" ? "unconditional" : "conditional") === filters.condition) &&
    (!filters.delivery || !!config && (config.notificationPolicy.kind === "none" ? "none" : "enabled") === filters.delivery);
}

export function TaskManagement(props: Props) {
  const { client, ws, mode, owner, storageKey, consent } = props;
  const tasks = useCurrentRead(["tasks", ws], true, signal => client.listTasks(ws, signal));
  const agents = useTaskAgents(props);
  const [filters, setFilters] = useState(emptyFilters);
  const visible = tasks.data?.filter(task => matchesTaskFilters(task, filters, agents.get(task.version?.composition.agentProfileId ?? "")));
  const counts = new Map<Status, number>();
  for (const { status } of tasks.data ?? []) counts.set(status, (counts.get(status) ?? 0) + 1);
  const agentIds = [...new Set(tasks.data?.flatMap(task => task.version ? [task.version.composition.agentProfileId] : []))];
  const filter = (key: keyof typeof filters, value: string) => setFilters(current => ({ ...current, [key]: value }));

  return <section className="stack">
    <div className="page-heading"><div>
      <h2>Tasks</h2>
      <p>Manage read-only Lambda Insights tasks you own in this workspace.</p>
      {props.durable ? <p>Calendar schedules use their configured time zone. Execution requires the task owner's background consent.</p> :
        <p>Schedules use virtual demo time. The scheduler runs while the demo runtime is open.</p>}
    </div></div>
    {tasks.data && <TaskConversation client={client} ws={ws} mode={mode} durable={props.durable} consent={consent} storageKey={storageKey} management={{
      committed: reference => { window.location.hash = taskHref({ kind: "task", ws, id: reference.taskId, generation: reference.generation }); }
    }} />}
    {!visible ? <p role="status">{tasks.isPending ? "Loading tasks…" : accessDenied(tasks.error) ? "Access to tasks is denied." : "Task list unavailable."}</p> : <>
      <div className="metric-grid task-metrics" aria-label="Task counts">
        <div className="metric">Visible tasks<strong>{tasks.data?.length}</strong></div>
        {statuses.map(status => <div className="metric" key={status}>{statusText(status)}<strong>{counts.get(status) ?? 0}</strong></div>)}
      </div>
      <fieldset className="card task-filters">
        <legend>Filter tasks</legend>
        <label>Search tasks<input type="search" value={filters.text} onChange={e => filter("text", e.target.value)} /></label>
        <label>Lifecycle status<select value={filters.status} onChange={e => filter("status", e.target.value)}>
          <option value="">All statuses</option>{statuses.map(status => <option key={status} value={status}>{statusText(status)}</option>)}
        </select></label>
        <label>Agent<select value={filters.agent} onChange={e => filter("agent", e.target.value)}>
          <option value="">All agents</option>{agentIds.map(id => <option key={id} value={id}>{agents.get(id) ?? id}</option>)}
        </select></label>
        <label>Schedule type<select value={filters.schedule} onChange={e => filter("schedule", e.target.value)}>
          <option value="">All schedules</option>{schedules.map(kind => <option key={kind} value={kind}>{kind === "once" ? "One time" : statusText(kind)}</option>)}
        </select></label>
        <label>Condition filter<select value={filters.condition} onChange={e => filter("condition", e.target.value)}>
          <option value="">Any condition</option><option value="conditional">Conditional</option><option value="unconditional">Unconditional</option>
        </select></label>
        <label>Notification filter<select value={filters.delivery} onChange={e => filter("delivery", e.target.value)}>
          <option value="">Any delivery</option><option value="enabled">Notifications enabled</option><option value="none">No delivery</option>
        </select></label>
        <button className="secondary" type="button" onClick={() => setFilters(emptyFilters)}>Reset filters</button>
      </fieldset>
      {!visible.length ? <p role="status">{tasks.data?.length ? "No tasks match these filters." : "You have no tasks in this workspace."}</p> :
        <div className="table-wrap" tabIndex={0} role="region" aria-label="Scrollable agent task list">
          <table aria-label="Agent tasks"><thead><tr>
            <th scope="col">Task and agent</th><th scope="col">Status</th><th scope="col">Schedule and timezone</th>
            <th scope="col">Condition and destination</th><th scope="col">Run times (UTC)</th><th scope="col">Owner</th><th scope="col">Actions</th>
          </tr></thead><tbody>{visible.map(task => {
            const config = task.version?.configuration;
            return <tr key={task.id}>
              <td><strong>{config?.name ?? "Task configuration unavailable"}</strong>{config && <small>{agents.get(config.trigger.agentProfileId) ?? config.trigger.agentProfileId}</small>}</td>
              <td><span className="task-status" data-status={task.status}>{statusText(task.status)}</span></td>
              <td>{config ? scheduleLabel(config.trigger.schedule) : "Unavailable"}</td>
              <td>{config ? <>{taskConditionLabel(config.condition)}<small>{taskNotificationLabel(config.notificationPolicy)}</small></> : "Unavailable"}</td>
              <td><small>Next {task.nextRunAt ?? "—"}</small><small>Last {task.lastRunAt ?? "—"}</small></td>
              <td>{owner}</td>
              <td><a href={taskHref({ kind: "task", ws, id: task.id, generation: task.generation })}>Inspect task</a>
                {task.actions.length > 0 && <small>{task.actions.map(action => action === "resume" && task.status === "draft" ? "Activate draft" :
                  action === "version" ? "Publish replacement" : statusText(action)).join(" · ")}</small>}</td>
            </tr>;
          })}</tbody></table>
        </div>}
    </>}
  </section>;
}

export function TaskDetails({ link, back, ...props }: Props & { link: Extract<TaskLink, { kind: "task" }>; back(): void }) {
  const { client, ws, mode, owner } = props;
  const { id, generation } = link;
  const task = useCurrentRead(["task-detail", ws, id, String(generation)], true, async signal => {
    const result = await client.getTask(ws, id, signal);
    return result.generation === generation ? result : null;
  });
  const version = task.data?.version;
  const versions = useCurrentRead(["task-versions", ws, id, String(generation)], !!version && !link.run, signal => client.listTaskVersions(ws, id, signal));
  const options = useCurrentRead(["task-edit-options", ws], !!task.data?.actions.includes("version"), signal => client.getTaskOptions(ws, signal));
  const agents = useTaskAgents(props);
  function refresh() { void task.refetch(); void versions.refetch(); }
  const agentName = (id: string) => agents.get(id) ?? id;
  return <section className="stack">
    <div><button className="quiet" type="button" onClick={back}>Back to Tasks</button></div>
    <h2>{link.run ? "Task run" : "Task details"}</h2>
    {link.run && <a href={taskHref({ kind: "task", ws, id, generation })}>All task details and runs</a>}
    {task.data && <p>Owner {owner} · Revision {task.data.revision}{!props.durable && " · Virtual demo time"}</p>}
    {task.data?.background && !link.run && <TaskBackgroundConsent client={client} ws={ws} task={task.data} current={task.isCurrent} refresh={refresh} />}
    {task.data && version ? <>
      <TaskPanel client={client} ws={ws} mode={mode} agentName={agentName(version.composition.agentProfileId)}
        task={task.data} version={version} current={task.isCurrent} refresh={refresh} options={options.data} optionsCurrent={options.isCurrent}
        readTask={task.readLatest} readOptions={options.readLatest} consent={props.consent} openRun={id => { window.location.hash = taskHref({ kind: "execution", ws, id, generation }); }}
        management={{ selectedRun: link.run }} />
      {!link.run && <section className="card stack" aria-label="Task versions">
        <h3>Immutable versions</h3>
        {!versions.data ? <p role="status">{versions.isPending ? "Loading versions…" : "Version history unavailable."}</p> :
          versions.data.length === 0 ? <p>No visible versions.</p> : versions.data.slice().reverse().map(row => <details key={row.id}>
            <summary>Version {row.ordinal}{row.id === task.data?.currentVersionId ? " · Current" : ""} · {row.createdAt}</summary>
            <h4>{row.configuration.name}</h4>
            <TaskConfigurationDetails {...row} nextRunAt={row.id === task.data?.currentVersionId ? task.data.nextRunAt : null}
              agentName={agentName(row.composition.agentProfileId)} mode={props.durable ? "durable" : mode}
              question={row.configuration.trigger.investigation.question} procedure={row.configuration.instructions} />
          </details>)}
      </section>}
    </> : <p role="status">{task.isPending ? "Checking task access…" : task.data ? `${statusText(task.data.status)} · Task configuration and controls unavailable.` :
      accessDenied(task.error) ? "Access to this task is denied." : "Task unavailable."}</p>}
  </section>;
}

export function TaskExecution({ client, ws, link, mode }: TaskWorkspace & { link: Extract<TaskLink, { kind: "execution" }>; mode: Props["mode"] | "durable" }) {
  const run = useCurrentRead(["task-execution", ws, link.id, String(link.generation)], true, async signal => {
    const { run } = await client.runEvents(ws, link.id, undefined, signal);
    return run.simulationGeneration === link.generation ? run : null;
  });
  return <section className="stack">
    <h2>Task execution evidence</h2>
    {run.data ? <RunInspector client={client} ws={ws} initial={run.data} mode={mode} /> :
      <p role="status">{run.isPending ? "Checking execution access…" : "Execution evidence unavailable."}</p>}
  </section>;
}
