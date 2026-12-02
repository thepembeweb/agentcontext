import type { AgentContextApiClient } from "@agentcontext/api-client";
import { TaskVersionDto } from "@agentcontext/contracts";
import type { TaskOptions } from "./task-configuration";
import type { TaskConfiguration } from "./task-intent";
import { matchesTaskReview, taskReviewChoice, type TaskReviewReceipt } from "./task-review";

export type Task = Awaited<ReturnType<AgentContextApiClient["getTask"]>>;
export const taskPreconditions = (task: Task) => ({
  generation: task.generation, expectedRevision: task.revision, expectedVersionId: task.currentVersionId
});

function monitoringConfiguration(configuration: TaskConfiguration) {
  const { condition, notificationPolicy, stopRule } = configuration;
  return JSON.stringify({ condition, notificationPolicy, stopRule });
}

export function replacementCandidate(task: Task, configuration: TaskConfiguration, explicitMonitoringEdit = false) {
  const body = TaskVersionDto.parse({ ...taskPreconditions(task), configuration, confirmed: true });
  return {
    taskId: task.id, workspaceId: task.workspaceId, organisationId: task.organisationId, ownerId: task.ownerId, status: task.status,
    originalMonitoring: task.version && monitoringConfiguration(task.version.configuration),
    explicitMonitoringEdit, capturedBody: JSON.stringify(body), body
  };
}

type Candidate = ReturnType<typeof replacementCandidate>;
export type ReplacementReview = Candidate & { receipt: TaskReviewReceipt };

export function sameReplacementBase(candidate: Candidate, task: Task) {
  const original = task.version?.configuration;
  return !!original && task.id === candidate.taskId && task.workspaceId === candidate.workspaceId && task.organisationId === candidate.organisationId &&
    task.ownerId === candidate.ownerId && task.generation === candidate.body.generation && task.revision === candidate.body.expectedRevision &&
    task.currentVersionId === candidate.body.expectedVersionId && task.status === candidate.status && task.actions.includes("version") &&
    candidate.originalMonitoring === monitoringConfiguration(original) && candidate.capturedBody === JSON.stringify(candidate.body) &&
    (candidate.explicitMonitoringEdit || candidate.originalMonitoring === monitoringConfiguration(candidate.body.configuration));
}

export function replacementPublication(review: ReplacementReview | undefined, task: Task, options: TaskOptions | undefined) {
  if (!review || !sameReplacementBase(review, task)) return undefined;
  const choice = taskReviewChoice(options, review.body);
  return matchesTaskReview(review.body, review.receipt, choice, task.workspaceId, task.organisationId) ? review.body : undefined;
}
