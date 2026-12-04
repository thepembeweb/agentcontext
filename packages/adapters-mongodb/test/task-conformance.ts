import { expect } from "vitest";
import { occurrenceKey, taskVersionId } from "@agentcontext/domain";
import type { NotificationProgress, TaskNotificationRepository, TriggerRepository } from "@agentcontext/ports";
import { event, initial, owner } from "./task-fixture";
import { timestamp } from "./fixtures";

export async function taskRepositoryConformance(unit: <T>(op: (repo: TriggerRepository) => Promise<T>) => Promise<T>) {
  const id = "parity", row = initial(id);
  row.task!.creationKey = "parity-confirmation";
  const destination = { kind: "conversation" as const, conversationId: "chat" };
  row.task!.versions[0]!.configuration.notificationPolicy = { kind: "first_match",destination };
  row.task!.versions[0]!.configuration.stopRule = { kind: "after_match" };
  expect(await unit(repo => repo.commit(row,0,event("create-parity",id),() => true))).toBe(true);
  const duplicate = initial("another-task");
  duplicate.task!.creationKey = row.task!.creationKey;
  expect(await unit(repo => repo.commit(duplicate,0,event("duplicate-confirmation","another-task"),() => true))).toBe(false);
  const standalone = structuredClone(row);
  delete standalone.task;
  standalone.definition.id = row.task!.creationKey;
  expect(await unit(repo => repo.commit(standalone,0,event("standalone",standalone.definition.id),() => true))).toBe(true);
  const occurrenceId = "occ-1", runId = "run-1", executionId = "execution-1", taskVersion = taskVersionId(id,1);
  await unit(async repo => {
    const next = repo.task(id)!;
    next.definition.revision++;
    next.occurrences.push({ triggerId: next.definition.id,id: occurrenceId,version: 1,key: occurrenceKey(next.definition,"manual:one"),
      dueAt: timestamp,status: "dispatched",executionId,reason: null });
    next.task!.runs.push({ id: runId,source: "manual",dueAt: timestamp,createdAt: timestamp,taskVersionId: taskVersion,occurrenceId });
    expect(await repo.commit(next,1,{ ...event("reserve-parity",id),action: "task:run-now" },() => true)).toBe(true);
  });
  await unit(async repo => {
    const next = repo.task(id)!, n = "notification-1";
    next.definition.revision++; next.definition.status = "completed"; next.definition.nextDue = null;
    next.task!.monitoring = { states: { [taskVersion]: { taskVersionId: taskVersion,previous: {},definitive: "match",episodeId: "episode",
      firstMatchAt: timestamp,lastEvaluationAt: timestamp,lastIntentAt: timestamp,lastNotificationId: n } },
      evaluations: { [runId]: { verdict: "match",reason: "PREDICATE_MATCH",evaluatedAt: timestamp,predicates: [],evidence: [],
        transition: "entered_match",episodeId: "episode",notificationId: n } },
      intents: [{ id: n,workspaceId: row.definition.workspaceId,organisationId: row.definition.organisationId,
        generation: 1,recipientId: row.definition.ownerId,agentProfileId: row.versions[0]!.input.agentProfileId,taskId: id,
        taskVersionId: taskVersion,taskRunId: runId,occurrenceId,executionId,destination,
        evidence: [],verdict: "match",content: "Checkout matched",createdAt: timestamp }] };
    expect(await repo.commit(next,2,{ ...event("settle-parity",id),action: "task:complete" },() => true)).toBe(true);
  });
  await unit(async repo => {
    const saved = repo.task(id)!;
    expect(saved.definition.status).toBe("completed");
    expect(saved.task!.monitoring!.intents).toHaveLength(1);
    saved.definition.revision++;
    saved.task!.versions[0]!.configuration.instructions = "Changed after confirmation";
    expect(await repo.commit(saved,3,event("substitute",id),() => true)).toBe(false);
    expect(repo.task(id)!.definition.revision).toBe(3);
  });
}

export async function notificationConformance(unit: <T>(op: (repo: TaskNotificationRepository) => Promise<T>) => Promise<T>,
  terminal: "delivered" | "blocked" = "delivered") {
  const live = () => true;
  const id = "notification-1", conversationId = "chat";
  const audit = (action: "notification:conversation_create" | "notification:attempt" | "notification:deliver" | "notification:read" |
    "notification:conversation_delete" | "notification:deny",resource: string) => ({ ...event(action.replace(":","-"),resource),resourceType: "task-notification",action } as const);
  const progress: NotificationProgress = { revision: 1,delivery: { id: "delivery-1",notificationId: id,status: "delivering",
    attempts: 1,lastAttemptAt: timestamp,nextAttemptAt: null,reason: null,reference: null,
    history: [{ at: timestamp,status: "delivering",reason: null }] },readAt: null,retryAfterElapsed: null };
  const message = { id: "message-1",kind: "task_notification" as const,conversationId,notificationId: id,createdAt: timestamp };
  await unit(async repo => {
    const conversation = { organisationId: owner.organisationId,workspaceId: owner.workspaceId,ownerId: owner.ownerId,id: conversationId,createdAt: timestamp };
    expect(await repo.createConversation(conversation,audit("notification:conversation_create",conversationId),live)).toBe(true);
    expect(await repo.commit(progress,0,audit("notification:attempt",id),live)).toBe(true);
    expect(await repo.insertMessage(message,live)).toBe(message.id);
    expect(repo.messages(conversationId)).toEqual([]);
  });
  if (terminal === "blocked") {
    await unit(async repo => {
      const next = repo.get(id)!;
      next.revision++; next.delivery.status = "blocked"; next.delivery.reason = "DESTINATION_UNAVAILABLE";
      expect(await repo.commit(next,1,audit("notification:deny",id),live)).toBe(true);
    });
    await unit(async repo => {
      expect(repo.get(id)?.delivery.status).toBe("blocked");
      expect(repo.stagedMessage(conversationId,id)).toBeNull();
      expect(repo.messages(conversationId)).toEqual([]);
    });
    return;
  }
  await unit(async repo => {
    expect(await repo.insertMessage(message,live)).toBe(message.id);
    expect(repo.stagedMessage(conversationId,id)).toEqual(message);
    const next = repo.get(id)!;
    next.revision++; next.delivery.status = "delivered"; next.delivery.reference = message.id;
    next.delivery.history.push({ at: timestamp,status: "delivered",reason: null });
    expect(await repo.commit(next,1,audit("notification:deliver",id),live)).toBe(true);
  });
  await unit(async repo => {
    expect(repo.messages(conversationId)).toEqual([message]);
    expect(repo.get(id)?.readAt).toBeNull();
    const next = repo.get(id)!;
    next.revision++; next.readAt = timestamp;
    expect(await repo.commit(next,2,audit("notification:read",id),live)).toBe(true);
  });
  await unit(async repo => {
    expect(repo.get(id)?.readAt).toBe(timestamp);
    expect(await repo.deleteConversation(conversationId,audit("notification:conversation_delete",conversationId),live)).toBe(true);
    expect(repo.messages(conversationId)).toEqual([]);
  });
}
