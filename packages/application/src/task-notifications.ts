import { quietHoursEnd, taskMonitoringLimits, taskVersionId, type AgentTaskConfiguration, type ConversationNotificationMessage, type NotificationDelivery,
  type NotificationIntent, type TaskInteractionOrigin, type TaskNotification } from "@agentcontext/domain";
import type { NotificationProgress, TaskNotificationRepository, TriggerRepository } from "@agentcontext/ports";
import type { TriggerVersion } from "@agentcontext/domain";
import type { AuditInput, AuditService } from "./audit";
import type { ExecutionService } from "./execution-service";
import type { TriggerAuthority } from "./trigger-authority";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";
import { monitoringAccessUnavailable } from "./task-monitoring";

type Current = () => boolean;
type Scope = { organisationId: string; workspaceId: string; recipientId: string };
type Filter = { after?: string | undefined; taskId?: string | undefined; status?: NotificationDelivery["status"] | undefined; unread?: "true" | "false" | undefined };
const unavailable = () => new PlatformNotFoundError("Notification or destination unavailable");
const conflict = () => new PlatformConflictError("Notification changed or capacity reached");
const iso = (time: number) => new Date(time).toISOString();
const final = (status: NotificationDelivery["status"]) => ["delivered", "blocked", "failed"].includes(status);
const pageOf = <T extends { id: string }>(items: T[], after?: string) => {
  const cursor = after ? items.findIndex(item => item.id === after) : -1;
  if (after && cursor === -1) throw unavailable();
  const next = cursor + 1 + taskMonitoringLimits.page;
  return { items: items.slice(cursor + 1, next), next: items.length > next ? items[next - 1]!.id : null };
};

export function pendingTaskNotification(n: NotificationIntent): NotificationProgress {
  return { revision: 0, readAt: null, retryAfterElapsed: null, delivery: {
    id: "delivery-" + n.id, notificationId: n.id, status: "pending", attempts: 0, nextAttemptAt: null,
    lastAttemptAt: null, reference: null, reason: null, history: [{ at: n.createdAt, status: "pending", reason: null }]
  } };
}

export class TaskNotifications {
  private processing = false;
  private lastBatchId: string | undefined;
  private readonly revoked = new Set<string>();
  private authorityRevision = 0;
  constructor(private readonly d: { repo: TaskNotificationRepository; tasks: TriggerRepository; auth: Pick<TriggerAuthority,"access"|"interactionAccess"> & Partial<Pick<TriggerAuthority,"prepare">>; executions?: ExecutionService;
    authorize?: (intent: NotificationIntent, current: Current) => Promise<Current>;
    expiresAfterMs?: number;
    atomicDelivery?: boolean;
    audit: AuditService; generation: number; current: Current; now: () => number; elapsed: () => number; nextId: () => string; wake: () => void;
    authorityContinuous(intent: NotificationIntent, pin: TriggerVersion): boolean }) {}

  /** Sample scoped authority synchronously after a governance write, before a restoring write can run. */
  authorityChanged() {
    if (!this.d.current()) return;
    this.authorityRevision++;
    let invalidated = false;
    for (const intent of this.intents()) {
      if (final(this.progress(intent).delivery.status) || this.revoked.has(intent.id)) continue;
      let allowed = false;
      try { allowed = !this.denial(intent, this.source(intent).pin); } catch { /* Invalid authority fails closed. */ }
      if (!allowed) {
        this.revoked.add(intent.id);
        invalidated = true;
      }
    }
    if (invalidated) this.d.wake();
  }

  private conversation(scope: Scope, id: string) {
    const destination = this.d.repo.conversation(id);
    return !!destination && destination.organisationId === scope.organisationId && destination.workspaceId === scope.workspaceId && destination.ownerId === scope.recipientId;
  }

  configurationGuard(actor: RequestActor, ws: string, config: AgentTaskConfiguration) {
    const policy = config.notificationPolicy;
    if (policy.kind === "none" || policy.destination.kind !== "conversation") return this.d.current;
    const { conversationId } = policy.destination;
    const scope = { organisationId: actor.organisationId, workspaceId: ws, recipientId: actor.principalId };
    const origin = this.d.repo.conversation(conversationId)?.origin;
    const current = () => this.d.current() && this.conversation(scope, conversationId) &&
      (!origin || (origin.generation === this.d.generation && origin.agentProfileId === config.trigger.agentProfileId));
    if (!current()) throw unavailable();
    return current;
  }

  private async access(actor: RequestActor, ws: string, session: Current) {
    const access = await this.d.auth.access(actor, ws);
    const current = () => session() && this.d.current() && access();
    if (!current()) throw unavailable();
    return current;
  }

  private intents(scope?: Scope) {
    return this.d.tasks.taskSummaries().flatMap(({ definition, id }) => {
      if (scope && (definition.organisationId !== scope.organisationId || definition.workspaceId !== scope.workspaceId ||
          definition.ownerId !== scope.recipientId)) return [];
      return this.d.tasks.task(id)?.task?.monitoring?.intents ?? [];
    });
  }

  private source(n: NotificationIntent) {
    const row = this.d.tasks.task(n.taskId);
    const v = row?.task?.runs.find(run => run.id === n.taskRunId && run.occurrenceId === n.occurrenceId && run.taskVersionId === n.taskVersionId);
    const o = row?.occurrences.find(occurrence => occurrence.id === n.occurrenceId && occurrence.executionId === n.executionId);
    const pin = o && row?.versions[o.version - 1];
    const config = o && row?.task?.versions[o.version - 1]?.configuration;
    if (!row || !v || !pin || !config || row.definition.generation !== this.d.generation || n.generation !== this.d.generation ||
        taskVersionId(n.taskId, pin.version) !== n.taskVersionId || row.definition.organisationId !== n.organisationId ||
        row.definition.workspaceId !== n.workspaceId || row.definition.ownerId !== n.recipientId) throw unavailable();
    return { row, pin, config };
  }

  private async authority(n: NotificationIntent, source: ReturnType<TaskNotifications["source"]>, session: Current) {
    const actor = { principalId: n.recipientId, organisationId: n.organisationId, requestId: n.id };
    const { row, pin, config } = source;
    const destination = this.configurationGuard(actor, n.workspaceId, config);
    const policy = config.notificationPolicy;
    if (policy.kind === "none" || JSON.stringify(policy.destination) !== JSON.stringify(n.destination)) throw unavailable();
    if (this.d.authorize) return this.d.authorize(n,() => session() && destination());
    if (!this.d.auth.prepare || !this.d.executions) throw unavailable();
    const proof = await this.d.auth.prepare(actor, n.workspaceId, pin.input, pin.version);
    if (JSON.stringify(proof.version) !== JSON.stringify(pin)) throw unavailable();
    const read = await this.d.executions.resultDisclosure(actor, n.workspaceId, n.executionId, "investigation", session);
    return () => session() && destination() && proof.current() && read.current() && row.definition.generation === this.d.generation;
  }

  private progress(n: NotificationIntent): NotificationProgress {
    return this.d.repo.get(n.id) ?? pendingTaskNotification(n);
  }

  private event(scope: Scope, action: AuditInput["action"], id: string, requestId = id,
    outcome: AuditInput["outcome"] = "success", metadata?: AuditInput["metadata"]) {
    return this.d.audit.createEvent({ organisationId: scope.organisationId, workspaceId: scope.workspaceId, actorId: scope.recipientId,
      resourceType: "task-notification", resourceId: id, action, requestId, outcome, ...(metadata && { metadata }) });
  }

  private save(n: NotificationIntent, progress: NotificationProgress, action: AuditInput["action"], guard: Current,
    options: { outcome?: AuditInput["outcome"]; requestId?: string } = {}) {
    const expected = progress.revision;
    const event = this.event(n, action, n.id, options.requestId, options.outcome, { revisionId: n.taskVersionId,
      taskRunId: n.taskRunId, occurrenceId: n.occurrenceId, executionId: n.executionId, notificationId: n.id,
      ...(progress.delivery.reason && { reasonCode: progress.delivery.reason }) });
    return this.d.repo.commit({ ...progress, revision: expected + 1 }, expected, event,
      () => this.d.current() && guard() && !!this.d.tasks.task(n.taskId)?.task?.monitoring?.intents.some(intent => intent.id === n.id));
  }

  private status(progress: NotificationProgress, status: NotificationDelivery["status"], now: string,
    patch: Partial<NotificationDelivery> = {}): NotificationProgress {
    const delivery: NotificationDelivery = { ...progress.delivery, status, nextAttemptAt: null, reason: null, ...patch };
    delivery.history = [...delivery.history, { at: now, status, reason: delivery.reason }].slice(-(taskMonitoringLimits.attempts * 2 + 2));
    return { ...progress, delivery };
  }

  private denial(n: NotificationIntent, pin: TriggerVersion): NotificationDelivery["reason"] {
    if (n.destination.kind === "conversation" && !this.conversation(n, n.destination.conversationId)) return "DESTINATION_UNAVAILABLE";
    const task = this.d.tasks.task(n.taskId)?.definition;
    if (this.revoked.has(n.id) || !task || task.status === "cancelled" || task.reason === "AUTHORITY_UNAVAILABLE" ||
        !this.d.authorityContinuous(n, pin)) return "AUTHORITY_UNAVAILABLE";
    return null;
  }

  private async deliver(n: NotificationIntent, progress: NotificationProgress) {
    const source = this.source(n), { config } = source;
    const policy = config.notificationPolicy;
    if (policy.kind === "none") throw unavailable();
    const at = this.d.now(), now = iso(at);
    const revision = this.authorityRevision;
    if (this.d.expiresAfterMs !== undefined && at >= Date.parse(n.createdAt) + this.d.expiresAfterMs) {
      await this.save(n,this.status(progress,"failed",now,{ reason: "DELIVERY_EXPIRED" }),"notification:failure",this.d.current,
        { outcome: "failure" });
      return;
    }
    const blocked = async () => {
      if (!this.d.current()) return;
      const reason = this.denial(n, source.pin);
      // An unrelated write can stale an async proof. Retry against the new state.
      if (!reason && revision !== this.authorityRevision) return;
      this.revoked.add(n.id);
      await this.save(n, this.status(progress, "blocked", now, { reason: reason ?? "AUTHORITY_UNAVAILABLE" }),
        "notification:deny", this.d.current, { outcome: "denied" });
      if (final(this.progress(n).delivery.status)) this.revoked.delete(n.id);
    };
    const current = () => this.d.current() && !this.denial(n, source.pin);
    if (!current()) { await blocked(); return; }
    const guard = await this.authority(n, source, current).catch(error => {
      if (!monitoringAccessUnavailable(error)) throw error;
      return () => false;
    });
    if (!guard()) { await blocked(); return; }

    const deferred = policy.quietHours && quietHoursEnd(policy.quietHours, at);
    if (deferred && progress.delivery.status !== "delivering") {
      if (progress.delivery.status !== "deferred" || progress.delivery.nextAttemptAt !== iso(deferred)) {
        await this.save(n, this.status(progress, "deferred", now, { nextAttemptAt: iso(deferred) }), "notification:defer", guard);
      }
      return;
    }

    if (progress.delivery.status !== "delivering") {
      const starting = this.status(progress, "delivering", now, { attempts: progress.delivery.attempts + 1, lastAttemptAt: now });
      if (!await this.save(n, starting, "notification:attempt", guard)) return;
      progress = { ...starting, revision: starting.revision + 1, retryAfterElapsed: null };
    }
    let reference: string | null;
    try {
      if (!guard()) { await blocked(); return; }
      reference = n.destination.kind === "collection" ? n.id : this.d.repo.stagedMessage(n.destination.conversationId, n.id)?.id ??
        await this.d.repo.insertMessage({ id: "message-" + n.id, kind: "task_notification", conversationId: n.destination.conversationId,
          notificationId: n.id, createdAt: now }, guard);
    } catch (error) {
      if (this.d.atomicDelivery) throw error;
      if (!guard()) { await blocked(); return; }
      const exhausted = progress.delivery.attempts >= taskMonitoringLimits.attempts;
      // A recoverable insert may already exist. The adapter can return its stable receipt even on the last attempt.
      const inserted = n.destination.kind === "conversation" && this.d.repo.stagedMessage(n.destination.conversationId, n.id);
      if (inserted) reference = inserted.id;
      else {
        const delay = Math.min(taskMonitoringLimits.maxRetryMs, taskMonitoringLimits.retryMs * 2 ** (progress.delivery.attempts - 1));
        const retry = this.status(progress, exhausted ? "failed" : "retry_scheduled", now, { reason: "DELIVERY_UNAVAILABLE",
          nextAttemptAt: exhausted ? null : iso(at + delay) });
        await this.save(n, { ...retry, retryAfterElapsed: exhausted ? null : this.d.elapsed() + delay }, "notification:failure", guard, { outcome: "failure" });
        return;
      }
    }
    if (!reference || !guard()) { await blocked(); return; }
    await this.save(n, this.status(progress, "delivered", now, { reference }), "notification:deliver", guard);
  }

  async tick(notificationId?: string): Promise<number | null> {
    if (this.processing || !this.d.current()) return null;
    this.processing = true;
    try {
      const intents = this.intents().filter(intent => notificationId === undefined || intent.id === notificationId);
      const start = intents.findIndex(n => n.id === this.lastBatchId) + 1;
      let next = Infinity, processed = 0;
      for (let offset = 0; offset < intents.length && this.d.current(); offset++) {
        const n = intents[(start + offset) % intents.length]!;
        const progress = this.progress(n);
        if (final(progress.delivery.status)) { this.revoked.delete(n.id); continue; }
        const expired = this.d.expiresAfterMs !== undefined && this.d.now() >= Date.parse(n.createdAt) + this.d.expiresAfterMs;
        const remaining = expired ? 0 : progress.delivery.status === "deferred" && progress.delivery.nextAttemptAt ? Date.parse(progress.delivery.nextAttemptAt) - this.d.now() :
          progress.delivery.status === "retry_scheduled" ? (progress.retryAfterElapsed ?? 0) - this.d.elapsed() : 0;
        if (remaining > 0 && !this.denial(n, this.source(n).pin)) { next = Math.min(next, remaining); continue; }
        if (processed >= taskMonitoringLimits.batch) { next = Math.min(next, 25); break; }
        processed++;
        this.lastBatchId = n.id;
        try { await this.deliver(n, progress); }
        catch (error) {
          if (this.d.atomicDelivery) throw error;
          next = Math.min(next, taskMonitoringLimits.retryMs);
          continue;
        }
        const after = this.progress(n);
        if (!final(after.delivery.status)) next = Math.min(next, Math.max(25, after.delivery.status === "deferred" && after.delivery.nextAttemptAt ?
          Date.parse(after.delivery.nextAttemptAt) - this.d.now() : (after.retryAfterElapsed ?? 0) - this.d.elapsed()));
      }
      return Number.isFinite(next) ? next : null;
    } finally { this.processing = false; }
  }

  private async visible(n: NotificationIntent, access: Current) {
    const source = this.source(n);
    const progress = this.progress(n);
    const disclose = () => access() && this.progress(n).revision === progress.revision && !this.revoked.has(n.id) &&
      (final(progress.delivery.status) || !this.denial(n, source.pin));
    if (!disclose()) throw unavailable();
    const current = await this.authority(n, source, disclose);
    if (!current()) throw unavailable();
    const { delivery, readAt } = progress;
    const data: TaskNotification = { ...n, delivery, readAt,
      ...(delivery.status === "blocked" && { content: "Notification delivery was blocked.", evidence: [] }) };
    return { data, current };
  }

  async list(actor: RequestActor, ws: string, filter: Filter, session: Current) {
    const access = await this.access(actor, ws, session);
    const scope = { organisationId: actor.organisationId, workspaceId: ws, recipientId: actor.principalId };
    const visible = [];
    for (const n of this.intents(scope)) {
      const value = await this.visible(n, access).catch(() => null);
      if (value?.current()) visible.push(value);
    }
    const permitted = visible.filter(v => v.current());
    const all = permitted.map(v => v.data).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    const items = all.filter(n => (!filter.taskId || n.taskId === filter.taskId) && (!filter.status || n.delivery.status === filter.status) &&
      (filter.unread === undefined || (n.readAt === null) === (filter.unread === "true")));
    return { data: { ...pageOf(items, filter.after), unread: all.filter(n => n.readAt === null).length },
      current: () => access() && permitted.every(v => v.current()) };
  }

  async read(actor: RequestActor, ws: string, id: string, session: Current, mark = false) {
    const access = await this.access(actor, ws, session);
    const n = this.intents({ organisationId: actor.organisationId, workspaceId: ws, recipientId: actor.principalId }).find(row => row.id === id);
    if (!n) throw unavailable();
    const value = await this.visible(n, access);
    if (!mark || value.data.readAt) return value;
    const progress = this.progress(n);
    if (progress.readAt) return this.visible(n, access);
    if (!await this.save(n, { ...progress, readAt: iso(this.d.now()) }, "notification:read", value.current, { requestId: actor.requestId })) throw conflict();
    return this.visible(n, access);
  }

  async interactionDestination(actor: RequestActor, ws: string, agentProfileId: string, session: Current) {
    const access = await this.access(actor, ws, session);
    const profile = await this.d.auth.interactionAccess(actor, ws, agentProfileId);
    const find = () => this.d.repo.interaction(actor.organisationId, ws, actor.principalId, agentProfileId, this.d.generation);
    const data = find();
    const current = () => access() && profile() && data?.id === find()?.id;
    if (!current()) throw unavailable();
    return { data, current };
  }

  async createConversation(actor: RequestActor, ws: string, session: Current, origin?: TaskInteractionOrigin) {
    if (origin && origin.generation !== this.d.generation) throw conflict();
    const access = await this.access(actor, ws, session);
    const profile = origin && await this.d.auth.interactionAccess(actor, ws, origin.agentProfileId);
    const current = () => access() && (!profile || profile());
    const existing = origin && this.d.repo.interaction(actor.organisationId, ws, actor.principalId, origin.agentProfileId, origin.generation);
    if (existing) return { data: existing, current: () => current() && !!this.d.repo.conversation(existing.id) };
    const scope = { organisationId: actor.organisationId, workspaceId: ws, recipientId: actor.principalId };
    const data = { id: this.d.nextId(), organisationId: actor.organisationId, workspaceId: ws, ownerId: actor.principalId, createdAt: iso(this.d.now()), ...(origin && { origin }) };
    if (!await this.d.repo.createConversation(data, this.event(scope, "notification:conversation_create", data.id, actor.requestId), current)) {
      // A competing selection may have committed the same unique origin while this operation awaited its transaction.
      const committed = origin && await this.interactionDestination(actor, ws, origin.agentProfileId, session);
      if (committed?.data) return { data: committed.data, current: committed.current };
      throw conflict();
    }
    return { data, current: () => current() && !!this.d.repo.conversation(data.id) };
  }

  async conversationMessages(actor: RequestActor, ws: string, id: string, after: string | undefined, session: Current) {
    const access = await this.access(actor, ws, session);
    const scope = { organisationId: actor.organisationId, workspaceId: ws, recipientId: actor.principalId };
    if (!this.conversation(scope, id)) throw unavailable();
    const origin = this.d.repo.conversation(id)?.origin;
    const profile = origin && await this.d.auth.interactionAccess(actor, ws, origin.agentProfileId);
    const current = () => access() && this.conversation(scope, id) && (!profile || profile());
    if (!current()) throw unavailable();
    const intents = new Map(this.intents(scope).map(n => [n.id, n]));
    const allowed: { message: ConversationNotificationMessage; data: TaskNotification; current: Current }[] = [];
    for (const message of this.d.repo.messages(id)) {
      const n = intents.get(message.notificationId);
      if (!n || n.destination.kind !== "conversation" || n.destination.conversationId !== id) continue;
      const view = await this.visible(n, current).catch(() => null);
      if (view?.current() && view.data.delivery.status === "delivered") allowed.push({ ...view, message });
    }
    const data = allowed.map(({ message, data: notification }) => ({ ...message, notification }));
    return { data: { ...pageOf(data, after), ...(origin && { origin }) }, current: () => current() && allowed.every(v => v.current()) };
  }

  async deleteConversation(actor: RequestActor, ws: string, id: string, session: Current) {
    const access = await this.access(actor, ws, session);
    const scope = { organisationId: actor.organisationId, workspaceId: ws, recipientId: actor.principalId };
    const current = () => access() && this.conversation(scope, id);
    if (!current()) throw unavailable();
    if (!await this.d.repo.deleteConversation(id, this.event(scope, "notification:conversation_delete", id, actor.requestId), current)) throw conflict();
    this.d.wake();
    return { data: { changed: true as const }, current: access };
  }
}
