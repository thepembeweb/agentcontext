import { expect, it } from "vitest";
import { nextTriggerDue } from "./trigger";
it("skips a missing local time and chooses only the first repeated local time", () => {
  const schedule = { kind: "calendar", timeZone: "America/New_York", localTime: "02:30" } as const;
  expect(nextTriggerDue(schedule, Date.parse("2025-03-09T00:00Z"))).toBe("2025-03-10T06:30:00.000Z");
  expect(nextTriggerDue({ ...schedule, localTime: "01:30" }, Date.parse("2025-11-02T00:00Z"))).toBe("2025-11-02T05:30:00.000Z");
  expect(nextTriggerDue({ ...schedule, localTime: "01:30" }, Date.parse("2025-11-02T05:30Z"))).toBe("2025-11-03T06:30:00.000Z");
  expect(nextTriggerDue({ ...schedule, weekday: 0 }, Date.parse("2025-03-09T00:00Z"))).toBe("2025-03-16T06:30:00.000Z");
});
it("preserves interval phase over missed runs and finishes one-time schedules", () => {
  expect(nextTriggerDue({ kind: "interval", minutes: 15 }, 900_001, 0)).toBe(new Date(1_800_000).toISOString());
  expect(nextTriggerDue({ kind: "once", at: new Date(1000).toISOString() }, 1000)).toBeNull();
});

it("uses the local weekday and skips Saturday and Sunday", () => {
  const schedule = { kind: "calendar", timeZone: "Africa/Johannesburg", localTime: "08:00", weekday: "weekdays" } as const;
  expect(nextTriggerDue(schedule, Date.parse("2026-01-16T05:59:59.999Z"))).toBe("2026-01-16T06:00:00.000Z");
  expect(nextTriggerDue(schedule, Date.parse("2026-01-16T06:00:00.000Z"))).toBe("2026-01-19T06:00:00.000Z");
});
