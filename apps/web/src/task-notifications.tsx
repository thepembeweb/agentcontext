import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AgentContextApiClient } from "@agentcontext/api-client";
import { deliveryStatuses } from "@agentcontext/contracts";
import { useCurrentRead } from "./current-connector-read";
import { taskHref, type TaskLink } from "./task-links";
import { accessDenied, statusText, useTaskAgents, type TaskWorkspace } from "./task-management";
import { useCommand } from "./triggers";

type Notification = Awaited<ReturnType<AgentContextApiClient["getTaskNotification"]>>;
type Filters = Parameters<AgentContextApiClient["listTaskNotifications"]>[1];
const unreadKey = (ws: string) => ["task-notification-unread", ws];

export function NotificationEntry({ client, ws, open, active }: { client: AgentContextApiClient; ws?: string | undefined; open(): void; active: boolean }) {
  const read = useCurrentRead(unreadKey(ws ?? ""), !!ws, signal => client.listTaskNotifications(ws!, {}, signal));
  const count = read.data?.unread;
  return <button type="button" className="secondary notification-entry" onClick={open} aria-current={active ? "page" : undefined}
    aria-label={count === undefined ? "Notifications" : `Notifications, ${count} unread`}>
    Notifications{count !== undefined && <span className="notification-count" aria-hidden="true">{count}</span>}
  </button>;
}

function NotificationState({ loading, error, subject }: { loading: boolean; error: unknown; subject: string }) {
  return <p role="status">{loading ? `Loading ${subject.toLowerCase()}…` :
    accessDenied(error) ? `Access denied for ${subject.toLowerCase()}.` : `${subject} unavailable.`}</p>;
}

function usePagination() {
  const [pages, setPages] = useState<string[]>([]);
  return { after: pages.at(-1), previous: pages.length > 0,
    back: () => setPages(current => current.slice(0, -1)), next: (cursor: string) => setPages(current => [...current, cursor]),
    reset: () => setPages([]) };
}

function Pagination({ pages, next }: { pages: ReturnType<typeof usePagination>; next?: string | null | undefined }) {
  return (pages.previous || next) && <nav className="actions" aria-label="Notification pages">
    <button type="button" className="secondary" disabled={!pages.previous} onClick={pages.back}>Previous page</button>
    <button type="button" className="secondary" disabled={!next} onClick={() => { if (next) pages.next(next); }}>Next page</button>
  </nav>;
}

function DeliveryStatus({ value }: { value: Notification["delivery"]["status"] }) {
  return <span className="task-status" data-status={value}>{statusText(value)}</span>;
}

function SourceLinks({ notification }: { notification: Notification }) {
  const { workspaceId: ws, generation, taskId, taskRunId, executionId } = notification;
  return <div className="actions" aria-label="Notification source">
    <a href={taskHref({ kind: "task", ws, generation, id: taskId })}>Inspect task</a>
    <a href={taskHref({ kind: "task", ws, generation, id: taskId, run: taskRunId })}>Inspect task run</a>
    <a href={taskHref({ kind: "execution", ws, generation, id: executionId })}>Inspect execution</a>
  </div>;
}

export function NotificationCentre({ initialTask, ...props }: TaskWorkspace & { initialTask?: string | undefined }) {
  const { client, ws } = props;
  const [filters, setFilters] = useState<Filters>({ taskId: initialTask });
  const pages = usePagination();
  const inbox = useCurrentRead(["task-inbox", ws, filters.taskId ?? "", filters.unread ?? "", filters.status ?? "", pages.after ?? ""], true,
    signal => client.listTaskNotifications(ws, { ...filters, after: pages.after }, signal));
  const tasks = useCurrentRead(["notification-source-tasks", ws], true, signal => client.listTasks(ws, signal));
  const sources = new Map(tasks.data?.map(task => [task.id, task.version?.configuration.name]));
  const agents = useTaskAgents(props);
  const filter = (update: Filters) => { setFilters(current => ({ ...current, ...update })); pages.reset(); };
  const empty = pages.previous ? "No notifications on this page." : filters.status || filters.taskId || filters.unread === "false" ?
    "No notifications match these filters." : filters.unread === "true" ? "No unread notifications." : "You have no notifications in this workspace.";

  return <section className="stack">
    <div className="page-heading"><div><h2>Notifications</h2><p>Task notifications addressed to you in this workspace.</p></div></div>
    <fieldset className="card task-filters">
      <legend>Filter notifications</legend>
      <label>Read state<select value={filters.unread ?? ""} onChange={e => filter({ unread: e.target.value === "" ? undefined : e.target.value === "true" ? "true" : "false" })}>
        <option value="">All notifications</option><option value="true">Unread</option><option value="false">Read</option>
      </select></label>
      <label>Delivery status<select value={filters.status ?? ""} onChange={e => filter({ status: e.target.value as Filters["status"] || undefined })}>
        <option value="">All delivery statuses</option>{deliveryStatuses.map(status => <option key={status} value={status}>{statusText(status)}</option>)}
      </select></label>
      <label>Source task<select value={filters.taskId ?? ""} onChange={e => filter({ taskId: e.target.value || undefined })}>
        <option value="">All tasks</option>
        {filters.taskId && !sources.has(filters.taskId) && <option value={filters.taskId}>Selected task</option>}
        {[...sources].map(([id, name]) => <option key={id} value={id}>{name ?? "Task configuration unavailable"}</option>)}
      </select></label>
      <button className="secondary" type="button" onClick={() => { setFilters({}); pages.reset(); }}>Reset filters</button>
    </fieldset>
    {!inbox.data ? <NotificationState loading={inbox.isPending} error={inbox.error} subject="Notifications" /> :
      inbox.data.items.length === 0 ? <p role="status">{empty}</p> :
        <ul className="clean-list notification-list" aria-label="Workspace notifications">{inbox.data.items.map(notification => <li key={notification.id}>
          <article className="card stack">
            <div className="actions"><DeliveryStatus value={notification.delivery.status} /><span>{notification.readAt ? "Read" : "Unread"}</span></div>
            <h3><a href={taskHref({ kind: "notification", ws, generation: notification.generation, id: notification.id })}>
              {notification.content}
            </a></h3>
            <p>{sources.get(notification.taskId) ?? "Source task unavailable"} · {agents.get(notification.agentProfileId) ?? "Source agent unavailable"}</p>
            <time dateTime={notification.createdAt}>{notification.createdAt}</time>
          </article>
        </li>)}</ul>}
    <Pagination pages={pages} next={inbox.data?.next} />
  </section>;
}

export function NotificationDetails({ link, ...props }: TaskWorkspace & { link: Extract<TaskLink, { kind: "notification" }> }) {
  const { client, ws } = props;
  const { id, generation } = link;
  const cache = useQueryClient();
  const read = useCurrentRead(["task-notification", ws, id, String(generation)], true, async signal => {
    const notification = await client.getTaskNotification(ws, id, signal);
    return notification.generation === generation ? notification : null;
  });
  const command = useCommand(() => {
    void read.refetch();
    void cache.invalidateQueries({ queryKey: unreadKey(ws) });
  }, "Read state could not be confirmed. Check the refreshed notification.");
  const n = read.data;
  const source = useCurrentRead(["notification-task", ws, n?.taskId ?? ""], !!n, signal => client.getTask(ws, n!.taskId, signal));
  const agents = useTaskAgents(props);
  const sourceName = source.data?.generation === generation ? source.data.version?.configuration.name : undefined;

  return <section className="stack">
    <div><a href={taskHref({ kind: "inbox", ws })}>Back to Notifications</a></div>
    <h2>Notification details</h2>
    {!n ? <NotificationState loading={read.isPending} error={read.error} subject="Notification" /> : <>
      <article className="card stack">
        <h3>{n.content}</h3>
        <div className="actions">
          <DeliveryStatus value={n.delivery.status} />
          <span role="status">{n.readAt ? "Read" : "Unread"}</span>
          {!n.readAt && <button type="button" disabled={command.busy} onClick={() => {
            if (read.isCurrent()) void command.submit(signal => client.markTaskNotificationRead(ws, id, signal));
          }}>{command.busy ? "Marking read…" : "Mark read"}</button>}
        </div>
        {command.error && !n.readAt && <p role="alert">{command.error}</p>}
        <dl className="task-details">
          <dt>Source task</dt><dd>{sourceName ?? "Source task unavailable"} · {n.taskId}</dd>
          <dt>Source agent</dt><dd>{agents.get(n.agentProfileId) ?? "Source agent unavailable"}</dd>
          <dt>Task version</dt><dd>{n.taskVersionId}</dd>
          <dt>Task run</dt><dd>{n.taskRunId}</dd>
          <dt>Execution</dt><dd>{n.executionId}</dd>
          <dt>Created (UTC)</dt><dd>{n.createdAt}</dd>
          <dt>Destination</dt><dd>{n.destination.kind === "collection" ? "Notification collection" :
            <a href={taskHref({ kind: "conversation", ws, id: n.destination.conversationId })}>Open private notification conversation</a>}</dd>
          {n.evidence.length > 0 && <><dt>Evidence</dt><dd><ul className="clean-list">
            {n.evidence.map((item, index) => <li key={index}>
              {item.source === "browser-replay" ? "Browser replay" : "Simulated tool evidence"} · {item.ref} · {item.observedAt}
            </li>)}
          </ul></dd></>}
        </dl>
        <SourceLinks notification={n} />
      </article>
      <section className="card stack" aria-label="Delivery history">
        <h3>Delivery history</h3>
        <p>Delivery status is tracked separately from the task lifecycle.</p>
        <dl className="task-details">
          <dt>Status</dt><dd><DeliveryStatus value={n.delivery.status} /></dd>
          <dt>Attempts</dt><dd>{n.delivery.attempts}</dd>
          <dt>Last attempt (UTC)</dt><dd>{n.delivery.lastAttemptAt ?? "—"}</dd>
          <dt>Next eligible attempt (UTC)</dt><dd>{n.delivery.nextAttemptAt ?? "—"}</dd>
          <dt>Reason</dt><dd>{n.delivery.reason ? statusText(n.delivery.reason.toLowerCase()) : "—"}</dd>
        </dl>
        {n.delivery.status === "deferred" && <p>Delivery is deferred until the quiet period ends.</p>}
        {n.delivery.status === "retry_scheduled" && <p>An automatic retry is scheduled.</p>}
        {(n.delivery.status === "blocked" || n.delivery.status === "failed") && <p>Delivery ended with status {n.delivery.status}.</p>}
        {n.delivery.history.length === 0 ? <p>No delivery transitions recorded yet.</p> :
          <ol>{n.delivery.history.map((entry, index) => <li key={index}>
            <time dateTime={entry.at}>{entry.at}</time> · {statusText(entry.status)}{entry.reason && ` · ${statusText(entry.reason.toLowerCase())}`}
          </li>)}</ol>}
      </section>
    </>}
  </section>;
}

export function OriginatingNotifications({ client, ws, profile, agentName, canInvestigate }: TaskWorkspace & { profile: string; agentName: string; canInvestigate: boolean }) {
  const destination = useCurrentRead(["interaction-destination", ws, profile], true, signal => client.getInteractionDestination(ws, profile, signal));
  const id = destination.data?.id;
  if (!id) return destination.isError ? <p role="status">Notification destination unavailable.</p> : null;
  return <section className="stack originating-notifications" aria-label="Delivered messages in this chat">
    <h3>Notifications in this chat</h3>
    <a href={taskHref({ kind: "inbox", ws })}>Open notification centre</a>
    <ConversationMessages key={id} client={client} ws={ws} id={id} agentName={agentName} />
    {canInvestigate && <button className="secondary" onClick={() => document.getElementById("agent-interaction-question")?.focus()}>Ask a follow-up investigation question</button>}
  </section>;
}

export function PrivateNotificationConversation({ link, openOrigin, ...props }: TaskWorkspace & {
  link: Extract<TaskLink, { kind: "conversation" }>; openOrigin(profile: string): void
}) {
  return <section className="stack">
    <div><a href={taskHref({ kind: "inbox", ws: props.ws })}>Back to Notifications</a></div>
    <h2>Private notification conversation</h2>
    <p>This conversation shows delivered task messages addressed to you.</p>
    <ConversationMessages {...props} id={link.id} openOrigin={openOrigin} />
  </section>;
}

function ConversationMessages({ id, agentName, openOrigin, ...props }: TaskWorkspace & { id: string; agentName?: string; openOrigin?(profile: string): void }) {
  const { client, ws } = props;
  const pages = usePagination();
  const messages = useCurrentRead(["private-task-notifications", ws, id, pages.after ?? ""], true,
    signal => client.listConversationNotifications(ws, id, { after: pages.after }, signal));
  const unique = new Map(messages.data?.items.map(message => [message.notificationId, message]));
  const agents = useTaskAgents(props);
  const origin = messages.data?.origin;
  return <section className="stack">
    {openOrigin && origin && <button type="button" onClick={() => openOrigin(origin.agentProfileId)}>Open originating My Agents conversation</button>}
    {!messages.data ? <NotificationState loading={messages.isPending} error={messages.error} subject="Private notification conversation" /> :
      unique.size === 0 ? <p role="status">No delivered messages on this page.</p> : [...unique.values()].map(message => {
        const { notification: n } = message;
        return <article className="card stack" key={message.notificationId}>
          <h3>{n.content}</h3>
          <p>{agentName ?? agents.get(n.agentProfileId) ?? n.agentProfileId} · Delivered · {message.createdAt}</p>
          <p>Task {n.taskId} · Version {n.taskVersionId} · Run {n.taskRunId}</p>
          <a href={taskHref({ kind: "notification", ws, generation: n.generation, id: n.id })}>Inspect notification and delivery</a>
          <SourceLinks notification={n} />
        </article>;
      })}
    <Pagination pages={pages} next={messages.data?.next} />
  </section>;
}
