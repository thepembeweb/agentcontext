import type { AuditEvent, TriggerDefinition, TriggerOccurrence, TriggerSchedulePhase, TriggerVersion } from "@agentcontext/domain";
export interface TriggerState {
  definition: TriggerDefinition;
  versions: TriggerVersion[];
  occurrences: TriggerOccurrence[];
  scheduleHistory?: { phases: TriggerSchedulePhase[]; knownFrom: string };
}
export interface TriggerRepository {
  all(): TriggerDefinition[];
  get(id: string): TriggerState | null;
  commit(next: TriggerState, expected: number, event: AuditEvent, current: () => boolean): Promise<boolean>;
}
