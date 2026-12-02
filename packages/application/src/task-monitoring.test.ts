import { describe, expect, it } from "vitest";
import { quietHoursEnd, type TaskMetricObservation } from "@agentcontext/domain";
import { evaluateTaskCondition } from "./task-monitoring";

const at = "2026-01-01T00:15:00.000Z";
const sample: TaskMetricObservation = { metric: "lambda.duration.p95", value: 500, evidence: { source: "browser-replay", ref: "replay",
  invocationId: null, resourceId: "arn:aws:lambda:eu-west-1:000000000000:function:checkout", region: "eu-west-1", window: null, observedAt: at } };
const threshold = { kind: "threshold", metric: sample.metric, unit: "ms", operator: "gt", value: 500 } as const;
const absent = { ...threshold, metric: "lambda.errorRate", unit: "ratio", value: 0.02 } as const;
const evidence = { observations: [sample], report: [] };

describe("task condition evaluation", () => {
  it.each([["gt", "no-match"], ["gte", "match"], ["lt", "no-match"], ["lte", "match"], ["eq", "match"]] as const)(
    "evaluates %s at the exact threshold", (operator, verdict) => {
      expect(evaluateTaskCondition({ ...threshold, operator }, evidence, at)).toMatchObject({ verdict, evidence: [sample.evidence] });
    });

  it("uses three-valued logic and never substitutes zero for missing or ambiguous samples", () => {
    const yes = { ...threshold, value: 499 };
    expect(evaluateTaskCondition({ kind: "all", predicates: [yes, absent] }, evidence, at).verdict).toBe("indeterminate");
    expect(evaluateTaskCondition({ kind: "all", predicates: [threshold, absent] }, evidence, at).verdict).toBe("no-match");
    expect(evaluateTaskCondition({ kind: "any", predicates: [yes, absent] }, evidence, at).verdict).toBe("match");
    expect(evaluateTaskCondition({ kind: "any", predicates: [threshold, absent] }, evidence, at).verdict).toBe("indeterminate");
    expect(evaluateTaskCondition(threshold, { ...evidence, observations: [sample, sample] }, at)).toMatchObject({ verdict: "indeterminate" });
    expect(evaluateTaskCondition(yes, evidence, at, "EXECUTION_CANCELLED")).toMatchObject({ verdict: "indeterminate", evidence: [] });
  });
});

describe("quiet hours", () => {
  const end = (timeZone: string, start: string, finish: string, now: string) => {
    const next = quietHoursEnd({ timeZone, start, end: finish }, Date.parse(now));
    return next === null ? null : new Date(next).toISOString();
  };
  it("defers from the inclusive start through the overnight window", () => {
    expect(end("Africa/Johannesburg", "22:00", "07:00", "2026-01-01T19:59:59Z")).toBeNull();
    expect(end("Africa/Johannesburg", "22:00", "07:00", "2026-01-01T20:00:00Z")).toBe("2026-01-02T05:00:00.000Z");
    expect(end("Africa/Johannesburg", "22:00", "07:00", "2026-01-02T05:00:00Z")).toBeNull();
  });
  it("uses the first eligible real instant across spring and fall DST changes", () => {
    expect(end("America/New_York", "22:00", "02:30", "2026-03-08T06:55:00Z")).toBe("2026-03-08T07:00:00.000Z");
    expect(end("America/New_York", "00:00", "01:30", "2026-11-01T04:55:00Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(end("America/New_York", "00:00", "01:30", "2026-11-01T06:05:00Z")).toBe("2026-11-01T06:30:00.000Z");
  });
});
