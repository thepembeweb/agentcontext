import type { AuditEvent, TriggerDefinition, TriggerState } from "@agentcontext/domain";
export type { TaskState, TriggerState } from "@agentcontext/domain";
export interface TriggerRepository {
  all(): TriggerDefinition[];
  get(id: string): TriggerState | null;
  task(id: string): TriggerState | null;
  taskSummaries(): { definition: TriggerDefinition; id: string; creationKey: string }[];
  commit(next: TriggerState, expected: number, event: AuditEvent, current: () => boolean): Promise<boolean>;
}
