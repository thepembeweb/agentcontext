import type { CompositionSnapshot } from "./agent-composition";
import type { ConnectorTarget } from "./connector-governance";

export const triggerStatuses = ["active", "paused", "blocked", "completed", "cancelled"] as const;
export const occurrenceStatuses = ["preparing", "dispatched", "skipped", "blocked"] as const;
export const triggerReasons = ["AUTHORITY_UNAVAILABLE", "ADMISSION_INPUT_REJECTED", "ACTIVE_EXECUTION", "CONFIGURATION_CHANGED", "HISTORY_FULL"] as const;
export const triggerLimits = { definitions: 128, versions: 32, occurrences: 256, perTick: 16, bindings: 32 } as const;
export type TriggerSchedule =
  | { kind: "webhook" }
  | { kind: "once"; at: string }
  | { kind: "interval"; minutes: 15 | 60 }
  | { kind: "calendar"; timeZone: string; localTime: string; weekday?: number | "weekdays" | undefined };
export interface TriggerInput {
  agentProfileId: string;
  agentProfileVersionId: string;
  selectionRevision: number;
  consentIds: string[];
  investigation?: { question: string } | undefined;
  monitoring?: import('./lambda-scout').LambdaMonitoring | undefined;
  schedule: TriggerSchedule;
}
export interface TriggerConsent extends ConnectorTarget {
  connectorId: string;
  consentId: string;
  credentialVersion: number;
  delegationId: string | null;
}
export interface TriggerVersion {
  version: number;
  composition: CompositionSnapshot;
  input: TriggerInput;
  bindings: TriggerConsent[];
}
export interface TriggerDefinition {
  id: string;
  organisationId: string;
  workspaceId: string;
  generation: number;
  ownerId: string;
  principalId: string;
  revision: number;
  version: number;
  status: typeof triggerStatuses[number];
  reason: typeof triggerReasons[number] | null;
  createdAt: string;
  updatedAt: string;
  nextDue: string | null;
  lastOccurrence: string | null;
}
export interface TriggerOccurrence {
  id: string;
  key: string;
  triggerId: string;
  version: number;
  dueAt: string;
  status: typeof occurrenceStatuses[number];
  reason: TriggerDefinition["reason"];
  executionId: string | null;
}
/** An active monitoring schedule, committed with the lifecycle change that sets its first due instant. */
export interface TriggerSchedulePhase {
  version: number;
  firstDue: string;
  closedAt: string | null;
}
export const occurrenceExecutionId = (occurrenceId: string) => "execution-" + occurrenceId;
export const taskOccurrenceRunId = (occurrenceId: string) => "task-run-" + occurrenceId;
export function occurrenceKey(t: TriggerDefinition, identity: string) {
  return JSON.stringify([t.organisationId, t.workspaceId, t.generation, t.id, t.version, identity]);
}

const day = 86_400_000;
function calendarNext(schedule: Extract<TriggerSchedule, { kind: "calendar" }>, after: number) {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone: schedule.timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const local = (instant: number) => {
    const p = Object.fromEntries(format.formatToParts(instant).map(v => [v.type, Number(v.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  };
  const [hour, minute] = schedule.localTime.split(":").map(Number);
  const start = Math.floor(local(after) / day) * day + hour! * 3_600_000 + minute! * 60_000;
  for (let i = 0; i <= 15; i++) {
    const wall = start + i * day;
    const weekday = new Date(wall).getUTCDay();
    if (schedule.weekday === "weekdays" ? weekday === 0 || weekday === 6 :
      schedule.weekday !== undefined && weekday !== schedule.weekday) continue;
    const offsets = [wall - day, wall, wall + day].map(sample => local(sample) - sample);
    const candidates = offsets.map(offset => wall - offset).filter(instant => local(instant) === wall);
    const first = Math.min(...candidates);
    if (Number.isFinite(first) && first > after) return first;
  }
  throw new RangeError("No supported calendar occurrence");
}
export function nextTriggerDue(schedule: TriggerSchedule, after: number, anchor = after): string | null {
  if (schedule.kind === "webhook") return null;
  if (schedule.kind === "once") return Date.parse(schedule.at) > after ? new Date(schedule.at).toISOString() : null;
  if (schedule.kind === "calendar") return new Date(calendarNext(schedule, after)).toISOString();
  const step = schedule.minutes * 60_000;
  return new Date(anchor + (Math.floor((after - anchor) / step) + 1) * step).toISOString();
}
