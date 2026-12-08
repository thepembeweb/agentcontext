import type { AgentContextApiClient } from "@agentcontext/api-client";
import type { QaCase, QaCatalogueEntry, QaFixtureContext, QaJourney } from "@agentcontext/contracts";

export const outcomes = ["not-run", "pass", "fail", "blocked"] as const;
export type Outcome = typeof outcomes[number];
export type Recorded = Exclude<Outcome, "not-run">;
export const outcomeLabel: Record<Outcome, string> = { "not-run": "Not run", pass: "Pass", fail: "Fail", blocked: "Blocked" };
export const maxNotes = 800;
export const maxAttempts = 8;
export const maxCases = 64;

type Workspace = Awaited<ReturnType<AgentContextApiClient["listWorkspaces"]>>[number];

export interface RunContext {
  mode: QaFixtureContext["mode"];
  profile: QaFixtureContext["profileId"];
  version: number;
  generation: number;
  revision: number;
  scenario: QaFixtureContext["scenarioId"];
  actor: string;
  persona: string;
  aliases: string[];
  workspace: string | null;
  workspaceName: string | null;
  workspaceSelection: string | null;
  resourceAccess: boolean;
  workspaceRole: Workspace["access"]["membershipRole"];
  workspaceStatus: Workspace["status"] | null;
  workspacePermissions: readonly Workspace["access"]["permissions"][number][];
}

// Only public synthetic workspace identifiers are kept in results. Other workspaces are checked
// at the point of use, with their application ID and name left in the authorization realm.
export type Provenance = Omit<RunContext, "aliases" | "workspaceName" | "workspaceSelection" | "resourceAccess" | "workspaceRole" | "workspaceStatus" | "workspacePermissions">;

export function provenance(context: RunContext): Provenance {
  const { mode, profile, version, generation, revision, scenario, actor, persona, workspace } = context;
  return { mode, profile, version, generation, revision, scenario, actor, persona, workspace };
}

export interface RunDeps {
  now(): string;
  id(): string;
}

export interface Attempt {
  outcome: Recorded;
  at: string;
  order: number;
  executionOrder: number;
  context: Provenance;
  reason: "initial" | "correction" | "rerun";
  notes: string;
  defect: string;
  privateNotes?: true;
}

export interface ManualRun {
  id: string;
  created: string;
  updated: string;
  initial: Provenance;
  catalogue: string;
  cases: string[];
  journeys: string[];
  nextAttempt: number;
  attempts: Partial<Record<string, Attempt[]>>;
}

export function startRun(context: RunContext, catalogue: string, deps: RunDeps): ManualRun {
  const date = deps.now();
  return { id: deps.id(), created: date, updated: date, initial: provenance(context), catalogue, cases: [], journeys: [], nextAttempt: 1, attempts: {} };
}

export function selectEntry(run: ManualRun, kind: "cases" | "journeys", id: string, deps: RunDeps): ManualRun {
  if (!/^(?:QA-[A-Z]+-\d{3}|UJ-\d{3})$/u.test(id) || run[kind].includes(id) || run[kind].length >= maxCases) return run;
  const hasKind = kind === "cases" ? id.startsWith("QA-") : id.startsWith("UJ-");
  return hasKind ? { ...run, [kind]: [...run[kind], id], updated: deps.now() } : run;
}

export function lastAttempt(run: ManualRun | undefined, key: string) {
  return run?.attempts[key]?.at(-1);
}

function samePin(a: Provenance, b: Provenance) {
  return sameFixture(a, b) && a.revision === b.revision && a.actor === b.actor && a.persona === b.persona && a.workspace === b.workspace;
}

export function sameRunContext(a: RunContext, b: RunContext) {
  return samePin(a, b) && a.workspaceSelection === b.workspaceSelection && a.workspaceName === b.workspaceName &&
    a.resourceAccess === b.resourceAccess && a.workspaceRole === b.workspaceRole && a.workspaceStatus === b.workspaceStatus &&
    a.workspacePermissions.length === b.workspacePermissions.length &&
    a.workspacePermissions.every(permission => b.workspacePermissions.includes(permission));
}

function sameFixture(a: Provenance, b: Provenance) {
  return a.mode === b.mode && a.profile === b.profile && a.version === b.version && a.generation === b.generation && a.scenario === b.scenario;
}

export const stageKey = (id: string, index: number) => id + "/" + (index + 1);

const secretValues = /\b(?:gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:sk|xox[baprs])-[a-z0-9_-]{12,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,})\b/giu;
const credentialLabels = /(?:^|[\s"'{,;])(?:[\w-]*password[\w-]*|passwd|[\w-]*secret[\w-]*|[\w-]*token[\w-]*|[\w-]*cookie[\w-]*|authorization|proxy-authorization|[\w-]*api[-_ ]?key[\w-]*|aws[-_ ]?(?:secret[-_ ]?)?access[-_ ]?key(?:[-_ ]?id)?[\w-]*|(?:github[-_ ]?)?pat|mongodb_uri|database_url|credential(?:s)?|environment variable|provider response)["']?\s*(?::|=|\bis\b)\s*.*$/iu;

export function sanitizeNotes(raw: string) {
  return raw.normalize("NFKC").split(/\r\n|[\r\n\u2028\u2029]/u).map(line => line
    .replace(/\t/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(credentialLabels, " [redacted]")
    .replace(/\bmongodb(?:\+srv)?:\/\/[^\s<>"']+/giu, "[redacted]")
    .replace(/\b(?:bearer|basic)\s+[a-z0-9+/_.=-]{4,}/giu, "[redacted]")
    .replace(/\bsynthetic-demo-password-\d+!/giu, "[redacted]")
    .replace(secretValues, "[redacted]")).join("\n").trim().slice(0, maxNotes);
}

export function safeDefect(value: string) {
  const id = value.trim();
  return /^(?:#[1-9][0-9]{0,9}|[A-Z][A-Z0-9]{1,11}-[1-9][0-9]{0,9})$/u.test(id) ? id : "";
}

export function canCorrectAttempt(previous: Attempt, context: RunContext) {
  return (context.workspaceSelection === null || context.workspace !== null) && samePin(previous.context, context);
}

export function recordAttempt(run: ManualRun, key: string, input: { outcome: Recorded; notes: string; defect: string;
  reason: Attempt["reason"] }, context: RunContext, deps: RunDeps, stageCount?: number): ManualRun {
  const [id, stage] = key.split("/");
  const stageIndex = Number(stage) - 1;
  const selected = stageCount === undefined ? key === id && run.cases.includes(key) :
    id && run.journeys.includes(id) && Number.isInteger(stageIndex) && stageIndex >= 0 &&
      stageIndex < stageCount && key === stageKey(id, stageIndex);
  if (!selected) return run;
  const records = run.attempts[key] ?? [];
  const last = records.at(-1);
  const correction = input.reason === "correction";
  if (records.length >= maxAttempts || !["pass", "fail", "blocked"].includes(input.outcome) ||
      input.notes.length > maxNotes || (input.defect.trim() && !safeDefect(input.defect)) ||
      (last ? input.reason === "initial" : input.reason !== "initial") ||
      (correction && (!last || !canCorrectAttempt(last, context)))) return run;
  const notes = sanitizeNotes(input.notes);
  if (input.outcome !== "pass" && !notes) return run;
  const at = deps.now();
  const attempt: Attempt = { outcome: input.outcome, notes, defect: safeDefect(input.defect), reason: input.reason,
    at, order: run.nextAttempt,
    ...(correction && last
      ? { context: last.context, executionOrder: last.executionOrder }
      : { context: provenance(context), executionOrder: run.nextAttempt }) };
  return { ...run, updated: at, nextAttempt: run.nextAttempt + 1, attempts: { ...run.attempts, [key]: [...records, attempt] } };
}

export function summarize(run: ManualRun) {
  const counts = { "not-run": 0, pass: 0, fail: 0, blocked: 0 };
  for (const id of run.cases) counts[lastAttempt(run, id)?.outcome ?? "not-run"]++;
  const recorded = counts.pass + counts.fail + counts.blocked;
  return { ...counts, selected: run.cases.length, recorded, progress: run.cases.length ? recorded / run.cases.length : null };
}

function orderedStagePasses(stages: (Attempt | undefined)[], journey: QaJourney, fixture: Provenance | undefined) {
  return stages.every((result, index) => {
    const previous = stages[index - 1];
    return result?.outcome === "pass" && journey.modes.includes(result.context.mode) &&
      (journey.scenarios.length > 1 || !!fixture && sameFixture(fixture, result.context)) &&
      (!previous || result.executionOrder > previous.executionOrder);
  });
}

export function precedingStagesPassed(run: ManualRun, journey: QaJourney, index: number, context: RunContext | undefined) {
  const stages = journey.stages.slice(0, index).map((_, stage) => lastAttempt(run, stageKey(journey.id, stage)));
  return orderedStagePasses(stages, journey, context);
}

export function journeyProgress(run: ManualRun, journey: QaJourney) {
  const stages = journey.stages.map((_, index) => lastAttempt(run, stageKey(journey.id, index)));
  const first = stages[0];
  const recorded = stages.filter(Boolean).length;
  const passed = stages.filter(result => result?.outcome === "pass").length;
  const complete = journey.status === "Fully executable" && !!first && orderedStagePasses(stages, journey, first.context);
  return { recorded, passed, complete };
}

export function filterCases(cases: QaCase[], options: { query: string; feature: string; priority: string;
  runtime: string; persona: string; outcome: string }, run: ManualRun | undefined) {
  const query = options.query.trim().toLowerCase();
  return cases.filter(entry => (entry.id + " " + entry.title).toLowerCase().includes(query) &&
    (!options.feature || options.feature === entry.feature) && (!options.priority || options.priority === entry.priority) &&
    (!options.runtime || (options.runtime === "outside" ? !entry.modes.length : entry.modes.some(mode => mode === options.runtime))) &&
    (!options.persona || entry.personaIds.includes(options.persona)) &&
    (!options.outcome || (lastAttempt(run, entry.id)?.outcome ?? "not-run") === options.outcome));
}

export function prerequisites(entry: QaCatalogueEntry, context: RunContext | undefined, workspaces: { id: string; name: string }[]) {
  if (!entry.modes.length || entry.status === "Planned" || entry.status === "Blocked")
    return { ready: false, message: "Unsupported in DEVUI. " + entry.runtime + " · " + entry.status };
  if (!context) return { ready: false, message: "Fixture context unavailable." };
  if (!entry.modes.includes(context.mode)) return { ready: false, message: "Incompatible runtime. Requires " + entry.runtime + "." };
  if (entry.scenarios.length && !entry.scenarios.includes(context.scenario))
    return { ready: false, message: "Missing prerequisite. Load the required scenario using DEVUI Scenarios." };
  if (entry.personaIds.length && ![context.persona, ...context.aliases].some(id => entry.personaIds.includes(id)))
    return { ready: false, message: "Wrong persona. Use DEVUI Users or the documented sign-in flow." };
  if ("workspace" in entry && typeof entry.workspace === "string" && !/^(?:None|Organisation|Fixture-scoped|Generated|Unavailable)/u.test(entry.workspace)) {
    const candidates = entry.workspace.split(" and ");
    const matches = candidates.some(name => {
      const fixture = workspaces.find(item => item.name === name);
      return fixture ? fixture.id === context.workspace : name === context.workspaceName;
    });
    if (!context.resourceAccess || !matches)
      return { ready: false, message: "Wrong workspace or missing access. Use DEVUI Workspaces to review available workspaces." };
  }
  return { ready: true, message: "Runtime and recognized context match. Confirm the remaining documented prerequisites manually." };
}
