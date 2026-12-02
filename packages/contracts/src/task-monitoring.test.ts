import { expect, it } from "vitest";
import { QuietHoursDto, TaskConditionDto, TaskNotificationPolicyDto } from "./task-monitoring";

const threshold = { kind: "threshold", metric: "lambda.duration.p95", operator: "gt", value: 500, unit: "ms" };

it("validates units, finite values, bounded trees and strict fields", () => {
  expect(TaskConditionDto.safeParse(threshold).success).toBe(true);
  const pair = { kind: "all", predicates: [threshold, threshold] };
  expect(TaskConditionDto.safeParse({ kind: "any", predicates: [pair, threshold] }).success).toBe(true);
  for (const input of [{ ...threshold, unit: "ratio" }, { ...threshold, value: Infinity }, { ...threshold, operator: ">" },
    { ...threshold, metric: "lambda.guess" }, { ...threshold, expression: "arbitrary" }, { ...threshold, value: NaN },
    { ...threshold, metric: "lambda.errorRate", unit: "ratio", value: 2 },
    { kind: "any", predicates: [{ kind: "any", predicates: [pair, pair] }, pair] },
    { kind: "all", predicates: Array.from({ length: 5 }, () => pair) }]) {
    expect(TaskConditionDto.safeParse(input).success).toBe(false);
  }
});

it("requires explicit IANA timezone and bounded cooldown", () => {
  expect(QuietHoursDto.safeParse({ timeZone: "Africa/Johannesburg", start: "22:00", end: "07:00" }).success).toBe(true);
  expect(QuietHoursDto.safeParse({ timeZone: "+02:00", start: "22:00", end: "07:00" }).success).toBe(false);
  expect(QuietHoursDto.safeParse({ timeZone: "Africa/Johannesburg", start: "07:00", end: "07:00" }).success).toBe(false);
  expect(TaskNotificationPolicyDto.safeParse({ kind: "on_match", destination: { kind: "collection" }, cooldownMinutes: 0 }).success).toBe(false);
});
