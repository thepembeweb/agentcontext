import { TriggerScheduleDto, type AgentTaskConfigurationDto } from "@agentcontext/contracts";

export type TaskConfiguration = ReturnType<typeof AgentTaskConfigurationDto.parse>;
type Schedule = TaskConfiguration["trigger"]["schedule"];
type Calendar = Extract<Schedule, { kind: "calendar" }>;
export type CalendarSuggestion = { kind: "calendar"; localTime: string; timeZone: string; weekday?: Calendar["weekday"] };
export type ScheduleSuggestion = Exclude<Schedule, Calendar> | CalendarSuggestion;

const days = "sundays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?";
const calendar = new RegExp(`\\b(?:every\\s+(weekday(?:s)?|morning|day|${days})|(weekdays|daily))\\b`, "iu");
const weekdayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const zonePattern = /\b(?:UTC|[A-Za-z][A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+)\b/u;
const timePattern = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?(?![\d:])/iu;
const interval = /\b(?:hourly|every\s+(?:(?:an?|one)\s+hour|\d+\s+(?:minutes?|hours?)))\b/iu;
const oneTime = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z\b/u;
const webhook = /\b(?:on|via|by)\s+(?:an?\s+)?(?:authenticated\s+)?(?:demo\s+)?webhook\b/iu;
const future = /\b(?:schedule[ds]?|recurr\w*|regularly|repeat(?:ed|ing)?|every|weekday(?:s)?|daily|hourly|weekly|monthly|tomorrow|next\s+(?:week|month|sun\w*|mon\w*|tue\w*|wed\w*|thu\w*|fri\w*|sat\w*)|later|remind|watch|monitor|set up (?:a|an) task)\b/iu;
const notification = /\b(?:notify|alert|remind|email|send me|message me|tell me when|report to (?:teams|slack)|(?:teams|slack) message)\b/iu;
const conditional = /\b(?:threshold|exceeds?|above\s+\d|below\s+\d|when(?:ever)?\s+(?:checkout|the |it |p95\b|errors?\b|latency\b|duration\b)|if\s+(?:checkout|the |it |p95\b|errors?\b|latency\b|duration\b)|until\b)\b/iu;
const unavailableAgents = /\b(?:github|jira|pull requests?|ci runs?|deploy(?:ment|ments)?|write access)\b/iu;
const editTask = /\b(?:change|edit|update|inspect|show|open|view|pause|resume|cancel|run)\b.*\b(?:this|the|my|existing)\s+task\b/iu;

function localTime(text: string): string | undefined {
  const match = timePattern.exec(text);
  if (!match) return undefined;
  const h = Number(match[1]), m = Number(match[2] ?? "0"), meridiem = match[3]?.toLowerCase();
  if (m > 59 || h > 23 || (meridiem && (h < 1 || h > 12))) return undefined;
  const hour = meridiem ? h % 12 + (meridiem.startsWith("p") ? 12 : 0) : h;
  return `${String(hour).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function scheduleSuggestion(text: string): ScheduleSuggestion | undefined {
  if (webhook.test(text)) return { kind: "webhook" };
  const at = oneTime.exec(text)?.[0];
  if (at && TriggerScheduleDto.safeParse({ kind: "once", at }).success) return { kind: "once", at };
  const elapsed = interval.exec(text)?.[0];
  if (elapsed) {
    const minutes = Number(/\d+/u.exec(elapsed)?.[0] ?? 1) * (/hour/iu.test(elapsed) ? 60 : 1);
    if (minutes === 15 || minutes === 60) return { kind: "interval", minutes };
    return undefined;
  }
  const recurrence = calendar.exec(text);
  if (!recurrence) return undefined;
  const day = (recurrence[1] ?? recurrence[2] ?? "").toLowerCase();
  const weekday = day.startsWith("weekday") ? "weekdays" : weekdayNames.indexOf(day.slice(0, 3));
  return { kind: "calendar", localTime: localTime(text) ?? "", timeZone: zonePattern.exec(text)?.[0] ?? "",
    ...(weekday !== -1 && { weekday }) };
}

export type TaskIntent = { kind: "immediate" } | { kind: "unsupported"; message: string } |
  { kind: "existing"; localTime: string | undefined } |
  { kind: "proposal"; procedure: string; schedule: ScheduleSuggestion | undefined };

export function taskIntent(text: string, investigator: boolean): TaskIntent {
  if (editTask.test(text)) return { kind: "existing", localTime: localTime(text) };
  if (/^(?:what|why|which|does|did|is|are|was|were|where)\b/iu.test(text)) return { kind: "immediate" };
  const schedule = scheduleSuggestion(text);
  const condition = conditional.test(text), delivery = notification.test(text);
  if (!schedule && !future.test(text) && !delivery && !/\b(?:monitor|watch)\b/iu.test(text)) return { kind: "immediate" };
  if (condition || delivery) return { kind: "unsupported", message: `${condition && delivery ? "Conditional monitoring and notification delivery are" :
    condition ? "Conditional monitoring is" : "Notification delivery is"} unavailable. You can ask for an unconditional Lambda investigation on a supported schedule.` };
  if (!investigator || unavailableAgents.test(text)) return { kind: "unsupported",
    message: "Scheduled work is available for read-only Lambda Insights investigations. This request has no eligible task capability." };

  // Remove a leading or trailing schedule clause, keeping the user's procedure text intact.
  const clause = [calendar.exec(text), interval.exec(text), webhook.exec(text), oneTime.exec(text)]
    .filter(match => match !== null).sort((a, b) => a.index - b.index)[0];
  let procedure = text.trim();
  if (clause?.index === 0) {
    const separator = text.indexOf(",", clause[0].length);
    if (separator >= 0) procedure = text.slice(separator + 1).trim();
  } else if (clause && !/[,;]\s*\w/u.test(text.slice(clause.index))) {
    procedure = text.slice(0, clause.index).trim();
  }
  if (/^(?:check|review|investigate|inspect|run)\b[\s\w-]*\s+regularly[.!]?$/iu.test(procedure)) {
    procedure = procedure.replace(/\s+regularly[.!]?$/iu, "");
  }
  if (!/\b(?:check|review|investigate|inspect|summari[sz]e|analyse|analyze|compare|report|look at)\b/iu.test(procedure)) procedure = "";
  return { kind: "proposal", procedure, schedule };
}

export function clarifySchedule(text: string, current: ScheduleSuggestion | undefined): ScheduleSuggestion | undefined {
  const proposed = scheduleSuggestion(text);
  if (proposed?.kind === "calendar" && current?.kind === "calendar") return { ...proposed,
    localTime: proposed.localTime || current.localTime, timeZone: proposed.timeZone || current.timeZone };
  if (proposed) return proposed;
  if (current?.kind !== "calendar") return undefined;
  const zone = zonePattern.exec(text)?.[0], time = localTime(text);
  if (zone || time) return { ...current, timeZone: zone ?? current.timeZone, localTime: time ?? current.localTime };
  return undefined;
}

export function lambdaTaskQuestion(procedure: string, resource: string) {
  const target = resource.split(":").at(-1)!;
  if (/\b(?:configuration|memory|timeout|settings)\b/iu.test(procedure)) return `What is the configuration of ${target}?`;
  if (/\b(?:errors?|failures?)\b/iu.test(procedure)) return `What errors have occurred in ${target}?`;
  if (/\bthrottl\w*\b/iu.test(procedure)) return `How has throttling changed for ${target}?`;
  if (/\b(?:latency|duration|performance)\b/iu.test(procedure)) return `How has duration changed for ${target}?`;
  return "";
}
