import { describe, expect, it } from "vitest";
import { assessScout, scoutWindow, type ScoutEvidence, type ScoutVersion } from "./scout";

const version: ScoutVersion = { archetype: { id: "scout", version: 1 }, version: 1, triggerVersion: 4,
  agentProfileId: "profile", agentProfileVersionId: "version", occurrenceOffset: 0,
  target: { connectorId: "connector", resourceId: "machine", region: "east" }, metric: "temperature", unit: "C",
  lookbackMinutes: 15, minSamples: 2, baseline: 10, rule: { id: "hot", kind: "threshold", comparator: "gte", threshold: 12 } };
const window = scoutWindow("2026-01-01T00:05:00.000Z", 15);
const origin = { id: "observation", occurrenceId: "occurrence", executionId: "execution", scoutId: "scout", window, dueAt: window.end,
  completedAt: "2026-01-01T00:20:00.000Z", acceptedAt: "2026-01-02T00:00:00.000Z" };
const sample: ScoutEvidence = { target: version.target, window, metric: "temperature", unit: "C", observedAt: window.end,
  value: 12, samples: 3, complete: true, refs: ["result-1"] };
describe("Scout window and assessment", () => {
  it("derives UTC bounds from the original due instant across midnight, even after late completion", () => {
    expect(window).toEqual({ start: "2025-12-31T23:50:00.000Z", end: "2026-01-01T00:05:00.000Z" });
    expect(() => scoutWindow(window.end, 121)).toThrow();
  });
  it.each([["gt", "normal"], ["gte", "anomalous"], ["lt", "normal"], ["lte", "anomalous"]] as const)("defines equality for %s", (comparator, verdict) => {
    expect(assessScout({ ...version, rule: { ...version.rule, comparator } }, origin, sample).assessment.verdict).toBe(verdict);
  });
  it.each([[null, "MISSING_EVIDENCE"], [{ value: 0 }, "RULE_CLEAR"], [{ complete: false }, "INCOMPLETE_EVIDENCE"],
    [{ samples: 1 }, "INCOMPLETE_EVIDENCE"], [{ samples: 121 }, "INVALID_EVIDENCE"], [{ refs: [] }, "MISSING_EVIDENCE"],
    [{ value: null }, "MISSING_EVIDENCE"], [{ value: NaN }, "INVALID_EVIDENCE"], [{ value: Infinity }, "INVALID_EVIDENCE"],
    [{ unit: "K" }, "INCOMPATIBLE_EVIDENCE"], [{ window: scoutWindow(origin.completedAt, 15) }, "INCOMPATIBLE_EVIDENCE"],
    [{ observedAt: "2026-01-01T00:06:00" }, "INVALID_EVIDENCE"], [{ metric: "pressure" }, "INCOMPATIBLE_EVIDENCE"],
    [{ target: { ...version.target, resourceId: "another-machine" } }, "INCOMPATIBLE_EVIDENCE"]
  ] as const)("classifies evidence %j", (patch, reason) => {
    const reading = assessScout(version, origin, patch && { ...sample, ...patch, refs: [...("refs" in patch ? patch.refs : sample.refs)] });
    expect(reading.assessment.reason).toBe(reason);
    if (reason !== "RULE_CLEAR") expect(reading.assessment.verdict).toBe("indeterminate");
  });
  it.each([["absolute-deviation", 0, "RULE_MATCH"], ["absolute-deviation", null, "MISSING_BASELINE"],
    ["percentage-deviation", 0, "ZERO_BASELINE"], ["percentage-deviation", 10, "RULE_MATCH"]] as const)(
    "compares %s with baseline %s", (kind, baseline, reason) => {
      expect(assessScout({ ...version, baseline, rule: { ...version.rule, kind } }, origin, sample).assessment.reason).toBe(reason);
    });
});
