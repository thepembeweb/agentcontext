import type { AgentTaskConfiguration, AuditEvent, TaskRunReservation, TriggerDefinition, TriggerOccurrence, TriggerSchedulePhase, TriggerVersion } from "@agentcontext/domain";
import type { NotificationIntent, TaskConditionState, TaskEvaluation } from "@agentcontext/domain";
export interface TaskState {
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
export interface TriggerRepository {
  all(): TriggerDefinition[];
  get(id: string): TriggerState | null;
  task(id: string): TriggerState | null;
  taskSummaries(): { definition: TriggerDefinition; id: string; creationKey: string }[];
  commit(next: TriggerState, expected: number, event: AuditEvent, current: () => boolean): Promise<boolean>;
}
