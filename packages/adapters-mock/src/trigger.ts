import { taskTriggerId, taskVersionId, triggerLimits, type AuditEvent } from "@agentcontext/domain";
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
      if ((previous?.definition.revision ?? 0) !== expected || row.definition.revision !== expected + 1 ||
          (!previous && this.rows.size >= triggerLimits.definitions) || row.versions.length > triggerLimits.versions ||
          row.occurrences.length > triggerLimits.occurrences || !current()) return false;
      if (row.versions.length !== row.definition.version || row.versions.at(-1)?.version !== row.definition.version ||
          (previous && (row.versions.length < previous.versions.length || row.versions.length > previous.versions.length + 1 ||
            previous.versions.some((v, i) => JSON.stringify(v) !== JSON.stringify(row.versions[i]))))) return false;
      const task = row.task, oldTask = previous?.task;
      const monitoring = task?.monitoring, prior = oldTask?.monitoring;
      if ((prior && !monitoring) || (monitoring && (
        Object.keys(monitoring.states).length > row.versions.length || Object.keys(monitoring.evaluations).length > row.occurrences.length ||
        monitoring.intents.length > row.occurrences.length || new Set(monitoring.intents.map(n => n.id)).size !== monitoring.intents.length ||
        prior?.intents.some((n, i) => JSON.stringify(n) !== JSON.stringify(monitoring.intents[i])) ||
        (prior && Object.entries(prior.evaluations).some(([id, result]) => JSON.stringify(result) !== JSON.stringify(monitoring.evaluations[id]))) ||
        monitoring.intents.some(n => monitoring.evaluations[n.taskRunId]?.notificationId !== n.id ||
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
      this.rows.set(id, row);
      return true;
    });
  }
}
