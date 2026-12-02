import { taskLimits, taskMonitoringLimits, type AuditEvent, type ConversationNotificationMessage, type NotificationConversation } from "@agentcontext/domain";
import type { NotificationProgress, TaskNotificationRepository } from "@agentcontext/ports";

export class InMemoryTaskNotifications implements TaskNotificationRepository {
  private readonly progress = new Map<string, NotificationProgress>();
  private readonly conversations = new Map<string, { info: NotificationConversation; messages: Map<string, ConversationNotificationMessage> }>();
  constructor(private readonly audited: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}

  get(id: string) { return structuredClone(this.progress.get(id) ?? null); }
  commit(next: NotificationProgress, expected: number, event: AuditEvent, current: () => boolean) {
    const row = structuredClone(next);
    return this.audited(event, () => {
      const id = row.delivery.notificationId;
      if (!current() || (this.progress.get(id)?.revision ?? 0) !== expected || row.revision !== expected + 1) return false;
      this.progress.set(id, row);
      return true;
    });
  }
  conversation(id: string) { return structuredClone(this.conversations.get(id)?.info ?? null); }
  createConversation(conversation: NotificationConversation, event: AuditEvent, current: () => boolean) {
    const info = structuredClone(conversation);
    return this.audited(event, () => {
      if (!current() || this.conversations.has(info.id) || this.conversations.size >= taskMonitoringLimits.conversations ||
          [...this.conversations.values()].filter(row => row.info.organisationId === info.organisationId && row.info.ownerId === info.ownerId)
            .length >= taskLimits.perOwner) return false;
      this.conversations.set(info.id, { info, messages: new Map() });
      return true;
    });
  }
  deleteConversation(id: string, event: AuditEvent, current: () => boolean) {
    return this.audited(event, () => current() && this.conversations.delete(id));
  }
  messages(id: string) { return structuredClone([...(this.conversations.get(id)?.messages.values() ?? [])]); }
  async insertMessage(message: ConversationNotificationMessage, current: () => boolean) {
    const row = this.conversations.get(message.conversationId);
    if (!current() || !row) return null;
    const existing = row.messages.get(message.notificationId);
    if (existing) return existing.id;
    row.messages.set(message.notificationId, structuredClone(message));
    return message.id;
  }
}
