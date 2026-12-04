import { hasTaskConfirmation, taskTriggerId, validTriggerTransition, triggerLimits, type AuditEvent } from "@agentcontext/domain";
import type { TriggerRepository, TriggerState } from "@agentcontext/ports";
export class InMemoryTriggers implements TriggerRepository {
  private readonly rows = new Map<string, TriggerState>();
  constructor(private readonly audited: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}
  all() { return Array.from(this.rows.values(), row => structuredClone(row.definition)); }
  get(id: string) { return structuredClone(this.rows.get(id) ?? null); }
  task(id: string) {
    const row = this.rows.get(taskTriggerId(id));
    return row?.task?.id === id ? structuredClone(row) : null;
  }
  taskSummaries() {
    return Array.from(this.rows.values()).flatMap(row => row.task
      ? [{ definition: structuredClone(row.definition), id: row.task.id, creationKey: row.task.creationKey }] : []);
  }
  commit(next: TriggerState, expected: number, event: AuditEvent, current: () => boolean) {
    const row = structuredClone(next);
    return this.audited(event, () => {
      const id = row.definition.id;
      const previous = this.rows.get(id);
      if (!current() || (!previous && (this.rows.size >= triggerLimits.definitions || hasTaskConfirmation(this.rows.values(),row))) ||
          !validTriggerTransition(previous, row, expected)) return false;
      this.rows.set(id, row);
      return true;
    });
  }
}
