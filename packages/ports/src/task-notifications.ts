import type { AuditEvent, ConversationNotificationMessage, NotificationConversation, NotificationDelivery } from "@agentcontext/domain";

export interface NotificationProgress {
  revision: number;
  delivery: NotificationDelivery;
  readAt: string | null;
  retryAfterElapsed: number | null;
}
export interface TaskNotificationRepository {
  get(id: string): NotificationProgress | null;
  commit(next: NotificationProgress, expected: number, event: AuditEvent, current: () => boolean): Promise<boolean>;
  conversation(id: string): NotificationConversation | null;
  interaction(organisationId: string, workspaceId: string, ownerId: string, agentProfileId: string, generation: number): NotificationConversation | null;
  createConversation(conversation: NotificationConversation, event: AuditEvent, current: () => boolean): Promise<boolean>;
  deleteConversation(id: string, event: AuditEvent, current: () => boolean): Promise<boolean>;
  messages(id: string): ConversationNotificationMessage[];
  stagedMessage(conversationId: string, notificationId: string): ConversationNotificationMessage | null;
  /** Reserve the message identity. The delivered-state commit publishes it. */
  insertMessage(message: ConversationNotificationMessage, current: () => boolean): Promise<string | null>;
}
