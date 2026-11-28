import { describe, it, expect } from "vitest";
import { cursorSequence, executionCursor, executionReplayLimit, executionRetention } from "@agentcontext/domain/execution";
import { ExecutionJournal } from "./execution-journal";

const at = "2026-01-01T00:00:00.000Z";
describe("execution activity journal", () => {
  it("orders equal timestamps and drains appends committed between replay pages", () => {
    const journal = new ExecutionJournal("run", 2);
    journal.record("queued", at);
    for (let i = 1; i <= executionReplayLimit; i++) journal.record("checkpoint", at, i);
    const first = journal.page(0)!;
    expect(first.events).toHaveLength(executionReplayLimit);
    expect(first.more).toBe(true);
    expect(first.events[0]?.sequence).toBe(1);
    expect(journal.page(0)).toEqual(first);
    journal.record("succeeded", at);
    const end = journal.page(first.events.at(-1)!.sequence)!;
    expect(end.events.map((e) => e.type)).toEqual(["checkpoint", "succeeded"]);
    expect(end.more).toBe(false);
    const all = [...first.events, ...end.events];
    expect(new Set(all.map((e) => e.eventId)).size).toBe(all.length);
    expect(all.map((e) => e.sequence)).toEqual(Array.from({ length: all.length }, (_, i) => i + 1));
    expect(journal.page(all.length)?.events).toEqual([]);
    expect(journal.page(all.length + 1)).toBeNull();
    first.events.length = 0;
    expect(journal.page(0)?.events).toHaveLength(executionReplayLimit);
  });
  it("signals a lost prefix, preserving immutable identities and the current terminal tail", () => {
    const journal = new ExecutionJournal("one", 4);
    for (let i = 0; i <= executionRetention; i++) journal.record("checkpoint", at);
    journal.record("cancelled", at);
    expect(journal.page(1)).toMatchObject({ reset: true, floor: 2, more: true });
    expect(journal.page(2)).toMatchObject({ reset: false, floor: 2 });
    expect(journal.page(executionRetention + 1)?.events[0]?.type).toBe("cancelled");
  });
  it("rejects cursor aliases, other generations and other executions", () => {
    const id = "run.with.dots",
      cursor = executionCursor(id, 3, 20);
    expect(cursorSequence(cursor, id, 3)).toBe(20);
    for (const invalid of ["3.020." + id, "3.-1." + id, "3.9007199254740992." + id, "3.20.other", "2.20." + id]) {
      expect(cursorSequence(invalid, id, 3)).toBeNull();
    }
  });
  it("reports sequence exhaustion without reusing an event ID", () => {
    const journal = new ExecutionJournal("one", 1);
    journal.record("queued", at);
    const entries = Reflect.get(journal, "entries");
    entries[0].sequence = Number.MAX_SAFE_INTEGER;
    journal.record("checkpoint", at);
    expect(journal.page(0)).toBeNull();
    expect(entries).toHaveLength(1);
  });
});
