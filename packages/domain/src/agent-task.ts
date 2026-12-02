import type { CompositionSnapshot, RequestedExecutionLimits } from "./agent-composition";
import type { ExecutionStatus } from "./execution";
import { triggerLimits, type TriggerDefinition, type TriggerInput } from "./trigger";
import type { TaskCondition, TaskEvaluation, TaskNotificationPolicy, TaskStopRule } from "./task-monitoring";

export const taskStatuses = ["draft", "active", "paused", "blocked", "completed", "cancelled"] as const;
export type TaskStatus = typeof taskStatuses[number];
export const taskOperations = ["pause", "resume", "cancel", "version"] as const;
export type TaskOperation = typeof taskOperations[number];
export const taskSources = ["schedule", "manual", "webhook"] as const;
export type TaskSource = typeof taskSources[number];
export const taskLimits = {
  perOwner: 16, perOrganisation: 64, versions: triggerLimits.versions,
  runs: triggerLimits.occurrences, manualPerMinute: 4, minimumIntervalMinutes: 15
} as const;
export const taskTriggerId = (taskId: string) => "trigger-" + taskId;
export const taskVersionId = (taskId: string, ordinal: number) => taskId + "-v" + ordinal;

export function canChangeTask(status: TaskStatus, operation: TaskOperation): boolean {
  switch (operation) {
    case "pause": return status === "active";
    case "resume":
    case "version": return status === "draft" || status === "paused" || status === "blocked";
    case "cancel": return status !== "completed" && status !== "cancelled";
  }
}

export type TaskTriggerInput = Omit<TriggerInput, "monitoring" | "investigation"> & {
  investigation: NonNullable<TriggerInput["investigation"]>;
};
export interface AgentTaskConfiguration {
  name: string;
  instructions: string;
  trigger: TaskTriggerInput;
  condition: TaskCondition;
  notificationPolicy: TaskNotificationPolicy;
  stopRule: TaskStopRule;
  requestedBudgets: RequestedExecutionLimits;
}
export interface AgentTask {
  id: string;
  organisationId: string;
  workspaceId: string;
  ownerId: string;
  executionPrincipalId: string;
  triggerId: string;
  currentVersionId: string;
  generation: number;
  revision: number;
  status: TaskStatus;
  reason: TriggerDefinition["reason"] | "ONE_TIME_UNFULFILLED";
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
}
export interface AgentTaskVersion {
  id: string;
  taskId: string;
  ordinal: number;
  triggerId: string;
  triggerVersion: number;
  configuration: AgentTaskConfiguration;
  composition: CompositionSnapshot;
  createdBy: string;
  createdAt: string;
}
export interface TaskRunReservation {
  id: string;
  occurrenceId: string;
  taskVersionId: string;
  source: TaskSource;
  dueAt: string;
  createdAt: string;
}
export interface TaskRun extends TaskRunReservation {
  taskId: string;
  workspaceId: string;
  organisationId: string;
  generation: number;
  triggerId: string;
  triggerVersion: number;
  executionId: string | null;
  status: ExecutionStatus | "preparing" | "skipped" | "blocked";
  startedAt: string | null;
  completedAt: string | null;
  reason: TriggerDefinition["reason"];
  conditionVerdict: TaskEvaluation["verdict"] | null;
  conditionEvaluation?: TaskEvaluation;
}
