import { taskLimits, taskMonitoringLimits, type AuditEvent, type ConversationNotificationMessage,
  type NotificationConversation, type NotificationIntent } from "@agentcontext/domain";
import type { NotificationProgress, TaskNotificationRepository } from "@agentcontext/ports";
import type { TransactionContext } from "./transaction";
import { appendAudit } from "./records";
import { decode, fingerprint, type Row } from "./schema";
import { fail } from "./errors";
import { captureTaskOwner, fenceTaskCapacity, type TaskOwner } from "./task-triggers";

const terminal = (status: NotificationProgress["delivery"]["status"]) => ["delivered","blocked","failed"].includes(status);

/** Within a fenced owner transaction. Conversation messages hold references only. */
export class MongoTaskNotifications implements TaskNotificationRepository {
  private readonly expiries = new Map<string,string>();
  private readonly progress = new Map<string, NotificationProgress>();
  private readonly conversations = new Map<string, NotificationConversation>();
  private readonly inserted = new Map<string, Row<"task_messages">>();
  private constructor(private readonly tx: TransactionContext, private readonly owner: TaskOwner) {}

  static async due(tx: TransactionContext, now: string) {
    const [doc] = await tx.collection("task_deliveries").page({ dueAt: { $type: "string",$lte: now } },{ dueAt: 1,id: 1 },1,"due_task_delivery");
    return doc ? decode("task_deliveries",doc) : null;
  }

  /** Reserve a due item in the same transaction as the condition and intent. */
  static async stage(tx: TransactionContext, intent: NotificationIntent, value: NotificationProgress, expiresAt: string) {
    const owner = captureTaskOwner({ organisationId: intent.organisationId,workspaceId: intent.workspaceId,
      ownerId: intent.recipientId,generation: intent.generation });
    if (value.delivery.status !== "pending" || value.delivery.notificationId !== intent.id || value.readAt !== null) fail("invalid_input");
    await tx.collection("task_deliveries").insertOne(decode("task_deliveries",{
      ...owner,schemaVersion: 1,id: intent.id,revision: 1,delivery: value.delivery,readAt: null,expiresAt,dueAt: intent.createdAt }));
  }

  static async open(tx: TransactionContext, owner: TaskOwner, time: { now(): number; elapsed(): number }) {
    const scope = captureTaskOwner(owner);
    const repo = new MongoTaskNotifications(tx,scope);
    const conversations = await tx.collection("task_conversations").page({ ...scope,deleted: false },{ id: 1 },taskLimits.perOwner + 1);
    if (conversations.length > taskLimits.perOwner) fail("invalid_record");
    for (const doc of conversations) {
      const { id,value } = decode("task_conversations",doc);
      repo.conversations.set(id,{ id,organisationId: value.organisationId,workspaceId: value.workspaceId,ownerId: value.ownerId,
        createdAt: value.createdAt,...(value.origin && { origin: value.origin }) });
    }
    for (const collection of ["task_deliveries","task_messages"] as const) {
      let cursor: string | undefined;
      let count = 0;
      for (;;) {
        const docs = await tx.collection(collection).page({ ...scope,...(cursor && { id: { $gt: cursor } }) },{ id: 1 },128);
        count += docs.length;
        if (count > taskLimits.perOwner * taskLimits.runs) fail("invalid_record");
        for (const doc of docs) {
          if (collection === "task_messages") {
            const row = decode(collection,doc);
            cursor = row.id;
            repo.inserted.set(row.id,row);
          } else {
            const row = decode(collection,doc), due = row.delivery.nextAttemptAt;
            cursor = row.id;
            if (row.expiresAt) repo.expiries.set(row.id,row.expiresAt);
            repo.progress.set(row.id,{ revision: row.revision,delivery: row.delivery,readAt: row.readAt,
              retryAfterElapsed: row.delivery.status === "retry_scheduled" && due ?
                time.elapsed() + Math.max(0,Date.parse(due) - time.now()) : null });
          }
        }
        if (docs.length < 128) break;
      }
    }
    return repo;
  }
  get(id: string) { return structuredClone(this.progress.get(id) ?? null); }
  conversation(id: string) { return structuredClone(this.conversations.get(id) ?? null); }
  interaction(org: string, workspace: string, owner: string, profile: string, generation: number) {
    if (org !== this.owner.organisationId || workspace !== this.owner.workspaceId || owner !== this.owner.ownerId ||
        generation !== this.owner.generation) return null;
    return structuredClone([...this.conversations.values()].find(c => c.origin?.agentProfileId === profile && c.origin.generation === generation) ?? null);
  }
  private validEvent(event: AuditEvent, id: string) {
    return event.organisationId === this.owner.organisationId && event.workspaceId === this.owner.workspaceId &&
      event.actorId === this.owner.ownerId && event.resourceId === id;
  }
  private async intent(notificationId: string) {
    const doc = await this.tx.collection("task_triggers").findOne({ ...this.owner,"value.task.monitoring.intents.id": notificationId });
    return doc && decode("task_triggers",doc).value.task?.monitoring?.intents.find(n => n.id === notificationId);
  }
  async createConversation(raw: NotificationConversation, audit: AuditEvent, current: () => boolean) {
    const value = structuredClone(raw), event = structuredClone(audit);
    if (!current() || !this.validEvent(event,value.id) || value.organisationId !== this.owner.organisationId ||
        value.workspaceId !== this.owner.workspaceId || value.ownerId !== this.owner.ownerId ||
        value.origin && (value.origin.generation !== this.owner.generation || this.interaction(value.organisationId,value.workspaceId,
          value.ownerId,value.origin.agentProfileId,value.origin.generation)) || this.conversation(value.id) ||
        this.conversations.size >= taskLimits.perOwner) return false;
    // Contend on the same owner/org fence as creation to serialize empty origin and quota checks.
    await fenceTaskCapacity(this.tx,value.organisationId);
    const active = { organisationId: value.organisationId,deleted: false };
    if (await this.tx.collection("task_conversations").count(active,taskMonitoringLimits.conversations) >= taskMonitoringLimits.conversations ||
        await this.tx.collection("task_conversations").count({ ...active,ownerId: value.ownerId },taskLimits.perOwner) >= taskLimits.perOwner) return false;
    await this.tx.collection("task_conversations").insertOne(decode("task_conversations",{
      ...this.owner,id: value.id,schemaVersion: 1,deleted: false,value }));
    await appendAudit(this.tx,event);
    if (!current()) fail("not_found");
    this.conversations.set(value.id,value);
    return true;
  }
  async deleteConversation(id: string, audit: AuditEvent, current: () => boolean) {
    const event = structuredClone(audit);
    if (!current() || !this.validEvent(event,id) || !this.conversations.has(id)) return false;
    if (!(await this.tx.collection("task_conversations").updateOne({ ...this.owner,id,deleted: false },{ $set: { deleted: true } })).modifiedCount)
      fail("conflict");
    await appendAudit(this.tx,event);
    if (!current()) fail("not_found");
    this.conversations.delete(id);
    return true;
  }
  messages(id: string) {
    return this.conversation(id) ? [...this.inserted.values()].filter(m => m.published && m.value.conversationId === id)
      .map(m => structuredClone(m.value)) : [];
  }
  stagedMessage(conversationId: string, notificationId: string) {
    const row = this.inserted.get(notificationId);
    return row && !row.published && this.conversations.has(conversationId) && row.value.conversationId === conversationId ? structuredClone(row.value) : null;
  }
  async insertMessage(raw: ConversationNotificationMessage, current: () => boolean) {
    const value = structuredClone(raw);
    if (!current() || !this.conversations.has(value.conversationId) || this.progress.get(value.notificationId)?.delivery.status !== "delivering") return null;
    const intent = await this.intent(value.notificationId);
    if (intent?.destination.kind !== "conversation" || intent.destination.conversationId !== value.conversationId) return null;
    const prior = this.inserted.get(value.notificationId);
    if (prior) return prior.value.conversationId === value.conversationId ? prior.value.id : null;
    const row = decode("task_messages",{ ...this.owner,schemaVersion: 1,id: value.notificationId,published: false,value });
    await this.tx.collection("task_messages").insertOne(row);
    if (!current()) fail("not_found");
    this.inserted.set(row.id,row);
    return row.value.id;
  }
  async commit(next: NotificationProgress, expected: number, audit: AuditEvent, current: () => boolean) {
    const value = structuredClone(next), event = structuredClone(audit);
    const { delivery,readAt,revision } = value, id = delivery.notificationId;
    const prior = this.progress.get(id), message = this.inserted.get(id);
    if (!current() || !this.validEvent(event,id) || revision !== expected + 1 || (prior?.revision ?? 0) !== expected ||
        prior && terminal(prior.delivery.status) && fingerprint(prior.delivery) !== fingerprint(delivery)) return false;
    const intent = await this.intent(id);
    if (!intent) return false;
    if (delivery.status === "delivered" && prior?.delivery.status !== "delivered") {
      if (prior?.delivery.status !== "delivering") return false;
      if (message) {
        if (intent.destination.kind !== "conversation" || intent.destination.conversationId !== message.value.conversationId ||
            message.value.id !== delivery.reference || !this.conversations.has(message.value.conversationId)) return false;
        // The conversation tombstone and publication contend in the same transaction.
        if (!(await this.tx.collection("task_conversations").updateOne({ ...this.owner,id: message.value.conversationId,
          deleted: false },{ $inc: { publicationFence: 1 } })).matchedCount) fail("conflict");
        await this.tx.collection("task_messages").updateOne({ ...this.owner,id,published: false },{ $set: { published: true } });
        this.inserted.set(id,{ ...message,published: true });
      } else if (intent.destination.kind !== "collection" || delivery.reference !== id) return false;
    }
    const expiresAt = this.expiries.get(id);
    const nextCheck = delivery.nextAttemptAt ?? delivery.lastAttemptAt ?? intent.createdAt;
    const row = decode("task_deliveries",{ ...this.owner,id,schemaVersion: 1,revision,delivery,readAt,
      ...(expiresAt && { expiresAt,...(!terminal(delivery.status) && { dueAt: nextCheck < expiresAt ? nextCheck : expiresAt }) }) });
    if (!prior) await this.tx.collection("task_deliveries").insertOne(row);
    else if (!(await this.tx.collection("task_deliveries").replaceOne({ ...this.owner,id,revision: expected },row)).matchedCount) fail("conflict");
    if (message && !message.published && (delivery.status === "failed" || delivery.status === "blocked")) {
      await this.tx.collection("task_messages").deleteOne({ ...this.owner,id,published: false });
      this.inserted.delete(id);
    }
    await appendAudit(this.tx,event);
    if (!current()) fail("not_found");
    this.progress.set(id,value);
    return true;
  }
}
