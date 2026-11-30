import { scoutLimits, type AuditEvent } from "@agentcontext/domain";
import type { ScoutRepository, ScoutState } from "@agentcontext/ports";

type Outcome = Awaited<ReturnType<ScoutRepository["commit"]>>;
export class InMemoryScouts implements ScoutRepository {
  private readonly rows = new Map<string, ScoutState>();
  constructor(private readonly audited: (events: AuditEvent[], apply: () => boolean) => Promise<boolean>) {}
  get(id: string) { return structuredClone(this.rows.get(id) ?? null); }

  async commit(next: ScoutState, expected: number, events: AuditEvent[], current: () => boolean): Promise<Outcome> {
    const row = structuredClone(next);
    let outcome: Outcome = "unavailable";
    const committed = await this.audited(events, () => {
      const prior = this.rows.get(row.definition.id);
      if (!current()) return false;
      if ((prior?.definition.revision ?? 0) !== expected || row.definition.revision !== expected + 1) {
        outcome = "stale";
        return false;
      }
      if ((!prior && this.rows.size >= scoutLimits.definitions) || row.versions.length > scoutLimits.versions ||
          row.readings.length > scoutLimits.observations || row.episodes.length > scoutLimits.observations ||
          row.intents.length > scoutLimits.observations) {
        outcome = "full";
        return false;
      }
      this.rows.set(row.definition.id, row);
      return true;
    });
    return committed ? "committed" : outcome;
  }
}
