import { taskTriggerId, taskVersionId } from "./agent-task";
import { triggerLimits } from "./trigger";
import type { AgentTaskConfiguration, TaskRunReservation } from "./agent-task";
import type { TriggerDefinition, TriggerOccurrence, TriggerSchedulePhase, TriggerVersion } from "./trigger";
import type { NotificationIntent, TaskConditionState, TaskEvaluation } from "./task-monitoring";
/** Consent covers the complete immutable task configuration and its resolved connector authority. */
export interface TaskBackgroundConsent {
  principalId: string;
  taskVersionId: string;
  revision: number;
  authorizationRevision: number;
  reviewedDigest: string;
  connectorAuthority: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  webhookPublicKey?: string | undefined;
}

export interface TaskState {
  backgroundConsent?: TaskBackgroundConsent | undefined;
  id: string;
  creationKey: string;
  activatedOnCreate: boolean;
  draft: boolean;
  unfulfilled: boolean;
  versions: { configuration: AgentTaskConfiguration; createdAt: string }[];
  runs: TaskRunReservation[];
  settled: string[];
  cancelling: string[];
  monitoring?: {
    states: Record<string, TaskConditionState>;
    evaluations: Record<string, TaskEvaluation>;
    intents: NotificationIntent[];
  };
}
export interface TriggerState {
  definition: TriggerDefinition;
  versions: TriggerVersion[];
  occurrences: TriggerOccurrence[];
  scheduleHistory?: { phases: TriggerSchedulePhase[]; knownFrom: string };
  task?: TaskState;
}
/** Repository invariants shared by process-local and transactional persistence. */
export function hasTaskConfirmation(rows: Iterable<TriggerState>, candidate: TriggerState): boolean {
  if (!candidate.task) return false;
  const owner = candidate.definition;
  for (const row of rows) {
    const d = row.definition;
    if (row.task?.creationKey === candidate.task.creationKey && d.organisationId === owner.organisationId &&
        d.workspaceId === owner.workspaceId && d.ownerId === owner.ownerId && d.generation === owner.generation) return true;
  }
  return false;
}

export function validTriggerTransition(previous: TriggerState | undefined, row: TriggerState, expected: number): boolean {
  return (previous?.definition.revision ?? 0) === expected && row.definition.revision === expected + 1 &&
    validStoredTrigger(row,previous);
}

export function validStoredTrigger(row: TriggerState, previous?: TriggerState): boolean {
  const id = row.definition.id;
  if (previous && (previous.definition.organisationId !== row.definition.organisationId ||
      previous.definition.workspaceId !== row.definition.workspaceId || previous.definition.ownerId !== row.definition.ownerId ||
      previous.definition.principalId !== row.definition.principalId || previous.definition.generation !== row.definition.generation ||
      previous.definition.createdAt !== row.definition.createdAt)) return false;
  if (new Set(row.occurrences.map(o => o.key)).size !== row.occurrences.length ||
      new Set(row.occurrences.map(o => o.id)).size !== row.occurrences.length ||
      row.occurrences.some(o => o.triggerId !== id || o.version < 1 || o.version > row.versions.length) ||
      previous?.occurrences.some((old, index) => {
        const next = row.occurrences[index];
        return !next || old.id !== next.id || old.key !== next.key || old.version !== next.version ||
          old.dueAt !== next.dueAt || (old.status !== "preparing" && JSON.stringify(old) !== JSON.stringify(next));
      })) return false;
  if (row.versions.length > triggerLimits.versions ||
      row.occurrences.length > triggerLimits.occurrences) return false;
  if (row.versions.length !== row.definition.version || row.versions.some((v,i) => v.version !== i+1 ||
      v.composition.organisationId !== row.definition.organisationId || v.composition.workspaceId !== row.definition.workspaceId ||
      v.composition.agentProfileId !== v.input.agentProfileId || v.composition.agentProfileVersionId !== v.input.agentProfileVersionId) ||
      (previous && (row.versions.length < previous.versions.length || row.versions.length > previous.versions.length + 1 ||
        previous.versions.some((v, i) => JSON.stringify(v) !== JSON.stringify(row.versions[i]))))) return false;
  const task = row.task, oldTask = previous?.task;
  const monitoring = task?.monitoring, prior = oldTask?.monitoring;
  if ((prior && !monitoring) || (monitoring && (
    Object.keys(monitoring.states).length > row.versions.length || Object.keys(monitoring.evaluations).length > row.occurrences.length ||
    monitoring.intents.length > row.occurrences.length || new Set(monitoring.intents.map(n => n.id)).size !== monitoring.intents.length ||
    prior?.intents.some((n, i) => JSON.stringify(n) !== JSON.stringify(monitoring.intents[i])) ||
    (prior && Object.entries(prior.evaluations).some(([id, result]) => JSON.stringify(result) !== JSON.stringify(monitoring.evaluations[id]))) ||
    monitoring.intents.some(n => n.organisationId !== row.definition.organisationId || n.workspaceId !== row.definition.workspaceId ||
      n.generation !== row.definition.generation || n.recipientId !== row.definition.principalId || n.taskId !== task?.id ||
      !row.occurrences.some(o => o.id === n.occurrenceId && o.executionId === n.executionId) ||
      monitoring.evaluations[n.taskRunId]?.notificationId !== n.id ||
      !task?.runs.some(run => run.id === n.taskRunId && run.taskVersionId === n.taskVersionId && run.occurrenceId === n.occurrenceId))))) return false;
  if ((previous && oldTask?.id !== task?.id) || (task &&
      (id !== taskTriggerId(task.id) || task.versions.length !== row.versions.length ||
      task.versions.some((v, index) => JSON.stringify(v.configuration.trigger) !== JSON.stringify(row.versions[index]?.input)) ||
      task.runs.length !== row.occurrences.length ||
      task.runs.some((run, index) => {
        const occurrence = row.occurrences[index]!;
        return run.occurrenceId !== occurrence.id || run.taskVersionId !== taskVersionId(task.id, occurrence.version) || run.dueAt !== occurrence.dueAt;
      }) ||
      (oldTask && (task.creationKey !== oldTask.creationKey || task.activatedOnCreate !== oldTask.activatedOnCreate ||
        oldTask.versions.some((v, i) => JSON.stringify(v) !== JSON.stringify(task.versions[i])) ||
        oldTask.runs.some((r, i) => JSON.stringify(r) !== JSON.stringify(task.runs[i]))))))) return false;
  return true;
}
