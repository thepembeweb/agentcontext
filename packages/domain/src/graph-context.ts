import { anchoredLambdaWindow, lambdaPeriods, maxLambdaDatapoints, maxLambdaWindowMinutes } from "./lambda-tools";
import type { LambdaWindow } from "./lambda-tools";
import type { RequestedExecutionLimits } from "./agent-composition";

type WindowInput = { question: string; incident?: LambdaWindow | undefined; baseline?: LambdaWindow | undefined };

/** A small relative-duration grammar. Unconsumed temporal qualifiers require clarification. */
function requestedDuration(question: string) {
  const numbers: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, fifteen: 15, thirty: 30, sixty: 60, "one hundred twenty": 120 };
  const durations = new Set<number>();
  const normalised = question.toLowerCase()
    .replace(/\bhalf (?:an? )?hour\b/g, "30 minutes")
    .replace(/\b(?:a )?quarter (?:of an? )?hour\b/g, "15 minutes")
    .replace(/\bone hundred and twenty\b/g, "one hundred twenty")
    .replace(/\b(last|past|preceding|previous)\s+(hour|minute)\b/g, "$1 1 $2");
  const duration = /\b(?:(?:last|past|previous|preceding)\s+)?(\d+(?:\.\d+)?|one hundred twenty|fifteen|thirty|sixty|two|one|an?)\s*-?\s*(hours?|hrs?|h|minutes?|mins?|m)\b/g;
  const remaining = normalised.replace(duration, (_, quantity: string, unit: string) => {
    durations.add((numbers[quantity] ?? Number(quantity)) * (unit.startsWith("h") ? 60 : 1));
    return " ";
  });
  const qualifier = /\b(?:yesterday|today|tomorrow|since|until|ago|recently|earlier|overnight|noon|midnight|last(?!\s+modifi)|past|previous|preceding|next)\b/;
  const calendar = /\b(?:mornings?|afternoons?|evenings?|nights?|weekends?|quarters?|fortnights?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|jan(?:uary)?|feb(?:ruary)?|march|april|may\s+\d+|june|july|august|september|october|november|december)\b/;
  const unsupportedUnit = /\b(?:years?|months?|weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?)\b/;
  const dateOrTime = /\b(?:in|during)\s+\d{4}\b|\b(?:after|before|during|from)\s+(?:the\s+)?(?:deployment|release|outage|incident)\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}|\b\d{1,2}\s*(?:am|pm)\b/;
  const imprecise = /\b(?:about|approximately|roughly|around|at least|more than|less than|at most)\b|\b\d+\s*(?:to|or|[-\u2013])/;
  const ambiguous = qualifier.test(remaining) || calendar.test(remaining) || unsupportedUnit.test(remaining) ||
    dateOrTime.test(remaining) || (durations.size > 0 && imprecise.test(remaining));
  const minutes = [...durations][0];
  const outOfRange = minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > maxLambdaWindowMinutes);
  return { minutes, invalid: ambiguous || durations.size > 1 || outOfRange };
}

export function investigationWindows(input: WindowInput, anchor: string, compareBaseline: boolean) {
  const requested = requestedDuration(input.question);
  const requestedTimeframe = requested.minutes !== undefined;
  const invalid = (reason: "timeframe" | "alignment") => ({ valid: false as const, reason, requestedTimeframe });
  if (requested.invalid) return invalid("timeframe");

  const relative = requested.minutes !== undefined || !input.incident
    ? anchoredLambdaWindow({ minutes: requested.minutes ?? 15 }, anchor, 300) : undefined;
  if (input.incident && relative && (input.incident.start !== relative.start || input.incident.end !== relative.end)) return invalid("timeframe");
  const incident = input.incident ?? relative!;
  const start = Date.parse(incident.start), end = Date.parse(incident.end);
  const span = end - start;
  if (end > Date.parse(anchor)) return invalid("alignment");
  const baseline = input.baseline ?? { start: new Date(start - span).toISOString(), end: incident.start };
  const baselineStart = Date.parse(baseline.start), baselineEnd = Date.parse(baseline.end);
  if ((compareBaseline || input.baseline) && (baselineEnd > start || baselineEnd - baselineStart !== span)) return invalid("alignment");
  const periodSeconds = lambdaPeriods.find(seconds => {
    const periodMs = seconds * 1000;
    return span % periodMs === 0 && span / periodMs <= maxLambdaDatapoints &&
      start % periodMs === 0 && baselineStart % periodMs === 0;
  });
  if (!periodSeconds) return invalid("alignment");
  return { valid: true as const, requestedTimeframe, incident, baseline, periodSeconds };
}

export function investigationMessages(input: WindowInput & { taskInstructions?: string }, observedAt: string,
  limits: RequestedExecutionLimits, incidentOnly = false): { role: "system" | "user"; text: string }[] {
  const { question, taskInstructions, ...scope } = input;
  const objective = investigationObjective(question);
  const observation = investigationWindows(input, observedAt, objective === "duration");
  const messages: { role: "system" | "user"; text: string }[] = [
    { role: "system", text: JSON.stringify({ scope, observedAt, objective, observation, ...(incidentOnly && { incidentOnly }),
    maxTools: limits.maxToolInvocations, maxSteps: limits.maxSteps }) },
    { role: "user", text: question }
  ];
  if (taskInstructions !== undefined) messages.push({ role: "user", text: taskInstructions });
  return messages;
}
export function investigationObjective(question: string) {
  if (/runbook|published|knowledge/i.test(question)) return "knowledge" as const;
  if (/last modifi(?:ed|cation)|(?:current|configured) reserved concurrency/i.test(question) && !/throttl/i.test(question)) return "configuration" as const;
  if (/throttl|concurren/i.test(question)) return "throttling" as const;
  if (/error|fail|application timeout/i.test(question)) return "errors" as const;
  if (/duration|slower|latency|initializ|cold start/i.test(question)) return "duration" as const;
  if (/config|memory|runtime/i.test(question)) return "configuration" as const;
  if (/telemetry|sufficien|additional evidence|overview/i.test(question)) return "telemetry" as const;
  return "unsupported" as const;
}

export function investigationResourceVisible(question: string, resource: { resourceId: string; region: string }, region?: string) {
  const arns = question.match(/arn:[^\s,?!]+/gu) ?? [];
  const regions = question.match(/\b[a-z]{2}(?:-[a-z]+)+-\d\b/gu) ?? [];
  return (!region || region === resource.region) && regions.every(value => value === resource.region) &&
    arns.every(arn => arn === resource.resourceId);
}
export function knowledgeMessages(input: { question: string }, limits: RequestedExecutionLimits) {
  return [{ role: "system" as const, text: JSON.stringify({ maxSteps: limits.maxSteps, maxTools: limits.maxToolInvocations }) },
  { role: "user" as const, text: input.question }];
}
