import type { AuditEvent, TriggerDefinition, TriggerOccurrence, TriggerVersion } from "@agentcontext/domain";
export interface TriggerState {
  definition: TriggerDefinition;
  versions: TriggerVersion[];
  occurrences: TriggerOccurrence[];
}
export interface TriggerRepository {
  all(): TriggerDefinition[];
  get(id: string): TriggerState | null;
  commit(next: TriggerState, expected: number, event: AuditEvent, current: () => boolean): Promise<boolean>;
}
