import { deepStrictEqual, equal, match } from "node:assert/strict";
import { test } from "node:test";
import { TriggerScheduleDto } from "@agentcontext/contracts";
import { clarifySchedule, lambdaTaskQuestion, taskIntent } from "./task-intent";

test("routes immediate questions through the existing investigation", () => {
  deepStrictEqual(taskIntent("What is the configuration of checkout?", true), { kind: "immediate" });
  deepStrictEqual(taskIntent("Does checkout regularly exceed its timeout?", true), { kind: "immediate" });
});

test("suggests a weekday schedule and keeps the authored procedure separate from the question", () => {
  const procedure = "review the checkout Lambda configuration and summarise its memory allocation, timeout settings and any missing evidence.";
  const result = taskIntent(`Every weekday at 8 AM, ${procedure}`, true);
  deepStrictEqual(result, { kind: "proposal", procedure, schedule: { kind: "calendar", localTime: "08:00", timeZone: "", weekday: "weekdays" } });
  equal(lambdaTaskQuestion(procedure, "arn:aws:lambda:eu-west-1:000000000000:function:checkout"), "What is the configuration of checkout?");
  if (result.kind !== "proposal") throw new Error("Expected proposal");
  const clarified = clarifySchedule("Use Africa/Johannesburg", result.schedule);
  deepStrictEqual(TriggerScheduleDto.parse(clarified), { kind: "calendar", localTime: "08:00", timeZone: "Africa/Johannesburg", weekday: "weekdays" });
});

test("keeps unclear targets and objectives for the user to specify", () => {
  deepStrictEqual(taskIntent("Check checkout regularly.", true), { kind: "proposal", procedure: "Check checkout", schedule: undefined });
  deepStrictEqual(clarifySchedule("every 15 minutes", undefined), { kind: "interval", minutes: 15 });
  equal(lambdaTaskQuestion("Check checkout", "checkout"), "");
  equal(clarifySchedule("Every 5 minutes", undefined), undefined);
});

test("identifies one-time and webhook tasks with exact supported schedules", () => {
  deepStrictEqual(clarifySchedule("Run at 2026-12-03T06:00:00Z", undefined), { kind: "once", at: "2026-12-03T06:00:00Z" });
  deepStrictEqual(clarifySchedule("On an authenticated demo webhook", undefined), { kind: "webhook" });
});

test("invalid local times and timezones still need clarification", () => {
  const suggestion = clarifySchedule("Every weekday at 25:60 Mars/Olympus", undefined);
  equal(TriggerScheduleDto.safeParse(suggestion).success, false);
  equal(suggestion?.kind === "calendar" && suggestion.localTime, "");
});

test("proposes bounded monitoring and preserves missing schedule and threshold for review", () => {
  const watch = taskIntent("Notify me when checkout Lambda p95 exceeds 500ms", true);
  if (watch.kind !== "proposal") throw new Error("Expected threshold proposal");
  equal(watch.schedule, undefined);
  deepStrictEqual(watch.monitoring, { metric: "lambda.duration.p95", operator: "gt", value: 500, policy: "on_transition", stop: "schedule" });
  const errors = taskIntent("Check checkout Lambda every 15 minutes and notify me when error rate exceeds 2%.", true);
  if (errors.kind !== "proposal") throw new Error("Expected error rate proposal");
  equal(errors.monitoring?.value, 0.02);
  deepStrictEqual(errors.schedule, { kind: "interval", minutes: 15 });
  const stop = taskIntent("Monitor checkout duration hourly and stop after the first match.", true);
  if (stop.kind !== "proposal") throw new Error("Expected clarification");
  equal(stop.monitoring?.stop, "after_match");
  equal(stop.monitoring?.value, undefined);
  const report = taskIntent("Send me a Lambda configuration report every weekday at 8 AM.", true);
  if (report.kind !== "proposal") throw new Error("Expected report");
  equal(report.monitoring?.policy, "recurring_report");
  deepStrictEqual(report.schedule, { kind: "calendar", weekday: "weekdays", timeZone: "", localTime: "08:00" });
});

test("provides a supported alternative for unrecognised conditions and channels", () => {
  const result = taskIntent("Notify me when checkout Lambda p95 exceeds 500ms and sales fall", true);
  if (result.kind !== "unsupported") throw new Error("Expected unavailable capability");
  match(result.message, /outside the scripted examples/u);
  equal(taskIntent("Send me a Teams message when checkout starts failing", true).kind, "unsupported");
  equal(taskIntent("Monitor GitHub CI hourly", true).kind, "unsupported");
  equal(taskIntent("Investigate checkout hourly", false).kind, "unsupported");
});

test("routes modifications to the referenced task without creating a proposal", () => {
  deepStrictEqual(taskIntent("Change this task to run at 9 AM", true), { kind: "existing", localTime: "09:00" });
});
