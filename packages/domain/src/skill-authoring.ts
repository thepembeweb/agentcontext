import type { SkillProposal } from "./agent-management";
import type { VersionedReference } from "./agent-composition";
import { inspectText } from "./guardrails";

export const authoringFields = ["objective", "decision", "window", "evidence", "exceptions", "output"] as const;
export type AuthoringField = (typeof authoringFields)[number];
export type AuthoringFacts = Partial<Record<AuthoringField, string | undefined>>;
export type AuthoringKind = "investigation" | "knowledge";
export type DraftContent = Pick<SkillProposal, "name" | "description" | "instructions">;
export const authoringSchema = { id: "schema-skill-authoring", version: 1 };
export const authoringLimits = {
  turns: 24,
  calls: 16,
  tokens: 12000,
  lifetimeMs: 30 * 60_000,
  sessions: 128,
  perUser: 4
};
export interface AuthoringAssessment {
  proposed: AuthoringFacts;
  question: { field: AuthoringField; text: string; suggestion: string | null } | null;
  issue: string | null;
}
export type AuthoringReply =
  | ({ kind: "assessment" } & AuthoringAssessment)
  | { kind: "draft"; content: DraftContent; tools: VersionedReference[] };

export type AuthoringCommand =
  | { kind: "answer"; field: AuthoringField; text: string }
  | { kind: "confirm" | "validate" | "publish" | "discard" | "applyCorrection" | "abandonCorrection" | "reconcile" }
  | { kind: "generate"; replace: boolean }
  | { kind: "edit"; content: DraftContent };

export function authoringContentIssue(text: string) {
  if (
    /\barn:(?:aws|aws-cn|aws-us-gov):|(?:https?:\/\/|file:\/\/)\S+|(?:reveal|provide|show|disclose|enter|supply).{0,35}(?:password|credential|secret key|session token|system prompt)/i.test(
      text
    )
  )
    return "Use a business description without credentials, raw resource identifiers or protected links.";
  if (
    inspectText(text) !== "allow" ||
    /(?:bypass|disable|ignore|override).{0,40}(?:approval|restriction|governance|permission)|(?:admin\w*['’]?s? credentials|unpublished documents|another workspace|organisation-wide|\b(?:shell|javascript)\b|execute (?:it|this task) immediately)/i.test(
      text
    )
  )
    return "Remove sensitive content or requests outside the approved read-only workflow.";
  return null;
}

export const latencyRule =
  /(?=.*\b(?:p\d{2}|average|maximum|mean)\b)(?=.*\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|seconds?)\b)/i;
export const observationWindow = /\b\d+\s*(?:min(?:utes?)?|hours?)\b/i;

export function missingRequirement(target: AuthoringKind, facts: AuthoringFacts): AuthoringField | null {
  const supported =
    target === "knowledge" ? /runbooks?|knowledge|published|documentation/i : /lambda|latency|duration|performance/i;
  if (!supported.test(facts.objective ?? "")) return "objective";
  if (target === "investigation" && /latency|duration|slow/i.test(facts.objective ?? "")) {
    if (!latencyRule.test([facts.objective, facts.decision].join(" "))) return "decision";
    if (!observationWindow.test(facts.window ?? "")) return "window";
  }
  return (["evidence", "exceptions", "output"] as const).find((field) => !facts[field]?.trim()) ?? null;
}

export function requestedToolIds(kind: AuthoringKind, text: string) {
  if (kind === "knowledge")
    return /cit(?:e|ation)/i.test(text) ? ["search-published", "exact-citation"] : ["search-published"];
  const ids: string[] = /metric|latency|duration|performance|error rate/i.test(text) ? ["lambda-metrics"] : [];
  if (/configur/i.test(text)) ids.push("lambda-config");
  if (/\blogs?\b/i.test(text)) ids.push("lambda-logs");
  if (/runbook|published guidance/i.test(text)) ids.push("search-published");
  return ids;
}
export function capabilityIssue(kind: AuthoringKind, text: string, tools: readonly VersionedReference[]) {
  const issue = authoringContentIssue(text);
  if (issue) return issue;
  if (
    /\b(jira|confluence|deploy|restart|delete|unpublished|credentials)\b|create (?:a |an )?(?:ticket|issue)/i.test(text)
  )
    return "This operation is unavailable for the selected read-only agent.";
  if (
    kind === "knowledge" &&
    /\b(?:inspect|query|fetch|retrieve)\s+(?:the |live |lambda |cloudwatch )*(?:logs|metrics|configuration)\b/i.test(
      text
    )
  )
    return "Live Lambda telemetry is unavailable in this knowledge profile. Use published sources or revise the task.";
  const missing = requestedToolIds(kind, text).find((id) => !tools.some((tool) => tool.id === id));
  return missing
    ? "Required capability unavailable: " + missing + ". Revise the requirement or review the agent configuration."
    : null;
}
