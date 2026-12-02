import { taskLimits, taskMonitoringLimits, type AuditEvent, type ConversationNotificationMessage, type NotificationConversation } from "@agentcontext/domain";
import type { NotificationProgress, TaskNotificationRepository } from "@agentcontext/ports";

export class InMemoryTaskNotifications implements TaskNotificationRepository {
  private readonly progress = new Map<string, NotificationProgress>();
  private readonly staged = new Map<string, ConversationNotificationMessage>();
  private readonly conversations = new Map<string, { info: NotificationConversation; messages: Map<string, ConversationNotificationMessage> }>();
  constructor(private readonly audited: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}

  get(id: string) { return structuredClone(this.progress.get(id) ?? null); }
  commit(next: NotificationProgress, expected: number, event: AuditEvent, current: () => boolean) {
    const row = structuredClone(next);
    return this.audited(event, () => {
      const id = row.delivery.notificationId;
      const previous = this.progress.get(id);
      if (!current() || (previous?.revision ?? 0) !== expected || row.revision !== expected + 1) return false;
      const terminal = previous && ["delivered", "blocked", "failed"].includes(previous.delivery.status);
      if (terminal && JSON.stringify(previous.delivery) !== JSON.stringify(row.delivery)) return false;
      const staged = this.staged.get(id);
      if (!terminal && row.delivery.status === "delivered") {
        if (previous?.delivery.status !== "delivering") return false;
        if (staged) {
          const destination = this.conversations.get(staged.conversationId);
          if (!destination || staged.id !== row.delivery.reference) return false;
          destination.messages.set(id, staged);
        } else if (row.delivery.reference !== id) return false;
      }
      if (["delivered", "blocked", "failed"].includes(row.delivery.status)) this.staged.delete(id);
      this.progress.set(id, row);
      return true;
    });
  }
  conversation(id: string) { return structuredClone(this.conversations.get(id)?.info ?? null); }
  interaction(org: string, ws: string, owner: string, profile: string, generation: number) {
    for (const { info } of this.conversations.values()) {
      if (info.organisationId === org && info.workspaceId === ws && info.ownerId === owner &&
          info.origin?.agentProfileId === profile && info.origin.generation === generation) return structuredClone(info);
    }
    return null;
  }
  createConversation(conversation: NotificationConversation, event: AuditEvent, current: () => boolean) {
    const info = structuredClone(conversation);
    return this.audited(event, () => {
      if (!current() || (info.origin && this.interaction(info.organisationId, info.workspaceId, info.ownerId, info.origin.agentProfileId, info.origin.generation)) || this.conversations.has(info.id) || this.conversations.size >= taskMonitoringLimits.conversations ||
          [...this.conversations.values()].filter(row => row.info.organisationId === info.organisationId && row.info.ownerId === info.ownerId)
            .length >= taskLimits.perOwner) return false;
      this.conversations.set(info.id, { info, messages: new Map() });
      return true;
    });
  }
  deleteConversation(id: string, event: AuditEvent, current: () => boolean) {
    return this.audited(event, () => {
      if (!current() || !this.conversations.delete(id)) return false;
      for (const [notificationId, row] of this.staged) if (row.conversationId === id) this.staged.delete(notificationId);
      return true;
    });
  }
  messages(id: string) { return structuredClone([...(this.conversations.get(id)?.messages.values() ?? [])]); }
  stagedMessage(conversationId: string, notificationId: string) {
    const row = this.staged.get(notificationId);
    return row?.conversationId === conversationId ? structuredClone(row) : null;
  }
  async insertMessage(message: ConversationNotificationMessage, current: () => boolean) {
    if (!current() || !this.conversations.has(message.conversationId) ||
        this.progress.get(message.notificationId)?.delivery.status !== "delivering") return null;
    const existing = this.staged.get(message.notificationId);
    if (existing) return existing.conversationId === message.conversationId ? existing.id : null;
    this.staged.set(message.notificationId, structuredClone(message));
    return message.id;
  }
}
