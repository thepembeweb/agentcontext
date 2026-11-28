import {
  executionCursor,
  executionReplayLimit,
  executionRetention,
  type ExecutionActivity,
  type ExecutionEvent
} from "@agentcontext/domain/execution";

/** One bounded ring per execution. A lost prefix is explicit, including on first inspection. */
export class ExecutionJournal {
  private entries: ExecutionEvent[] = [];
  private overflow = false;
  constructor(
    private readonly executionId: string,
    private readonly generation: number
  ) {}
  record(type: ExecutionActivity, occurredAt: string, ordinal: number | null = null) {
    const sequence = (this.entries.at(-1)?.sequence ?? 0) + 1;
    if (!Number.isSafeInteger(sequence)) {
      this.overflow = true;
      return;
    }
    this.entries.push({
      type,
      occurredAt,
      ordinal,
      sequence,
      executionId: this.executionId,
      generation: this.generation,
      eventId: executionCursor(this.executionId, this.generation, sequence)
    });
    if (this.entries.length > executionRetention) this.entries.shift();
  }
  page(after: number) {
    const head = this.entries.at(-1)?.sequence ?? 0;
    const floor = (this.entries[0]?.sequence ?? 1) - 1;
    if (this.overflow || after > head) return null;
    const events = this.entries.filter((e) => e.sequence > Math.max(after, floor)).slice(0, executionReplayLimit);
    return { events: structuredClone(events), reset: after < floor, floor, more: (events.at(-1)?.sequence ?? after) < head };
  }
}
