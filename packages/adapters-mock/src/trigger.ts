import { triggerLimits, type AuditEvent } from "@agentcontext/domain";
import type { TriggerRepository, TriggerState } from "@agentcontext/ports";
export class InMemoryTriggers implements TriggerRepository {
  private readonly rows = new Map<string, TriggerState>();
  constructor(private readonly audited: (event: AuditEvent, apply: () => boolean) => Promise<boolean>) {}
  all() { return Array.from(this.rows.values(), row => structuredClone(row.definition)); }
  get(id: string) { return structuredClone(this.rows.get(id) ?? null); }
  commit(next: TriggerState, expected: number, event: AuditEvent, current: () => boolean) {
    const row = structuredClone(next);
    return this.audited(event, () => {
      const id = row.definition.id;
      const previous = this.rows.get(id);
      if ((previous?.definition.revision ?? 0) !== expected || row.definition.revision !== expected + 1 ||
          (!previous && this.rows.size >= triggerLimits.definitions) || row.versions.length > triggerLimits.versions ||
          row.occurrences.length > triggerLimits.occurrences || !current()) return false;
      this.rows.set(id, row);
      return true;
    });
  }
}
