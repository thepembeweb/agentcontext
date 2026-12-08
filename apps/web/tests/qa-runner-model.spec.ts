import { expect, test } from "@playwright/test";
import type { QaCase, QaCatalogue, QaJourney } from "@agentcontext/contracts";
import { filterCases, journeyProgress, maxAttempts, maxNotes, precedingStagesPassed, prerequisites, provenance, recordAttempt, safeDefect, sameRunContext, sanitizeNotes,
  selectEntry, stageKey, startRun, summarize, type RunContext } from "../src/qa-devui/run-model";
import { formatRunReport } from "../src/qa-devui/run-report";
import { currentRun, replaceRun, transferRun } from "../src/qa-devui/run-store";

const context: RunContext = { mode: "mock", profile: "full", version: 1, generation: 1, revision: 0,
  scenario: "knowledge-assistant", actor: "user-daniel", persona: "P-AGENT-OWNER", aliases: ["P-AGENT-OPERATOR"],
  workspace: "workspace-platform", workspaceName: "Platform Engineering Agents", workspaceSelection: "workspace-platform", resourceAccess: true,
  workspaceRole: "owner", workspaceStatus: "active", workspacePermissions: ["workspace:read", "agent:update"] };
const deps = { now: () => "2026-12-08T12:00:00.000Z", id: () => "test-run" };
const manualCase: QaCase = {
  id: "QA-AB-001", title: "Build and publish", source: "qa-tests/test.md", runtime: "Mock, Simulated", modes: ["mock", "simulated"],
  status: "Executable", feature: "Agent builder", priority: "P0", scenario: "Knowledge Assistant",
  scenarios: ["knowledge-assistant"], personas: "P-AGENT-OPERATOR", personaIds: ["P-AGENT-OPERATOR"],
  workspace: "Platform Engineering Agents", steps: [], sections: [], limitations: "Synthetic fixture."
};
const outside: QaCase = { ...manualCase, id: "QA-AB-002", title: "Durable only", runtime: "Durable local, API-only", modes: [] };
const journey: QaJourney = { ...manualCase, id: "UJ-010", status: "Fully executable", objective: "", participants: "", profiles: ["full"], startingState: "",
  finalState: "", cleanup: "", evidence: "", recovery: "", cases: [manualCase.id],
  stages: [{ title: "Stage 1", markdown: "Prepare" }, { title: "Stage 2", markdown: "Observe" }] };
const catalogue: QaCatalogue = { digest: "sha256:fixture", cases: [manualCase, outside], journeys: [journey],
  workspaces: [{ id: "workspace-platform", name: "Platform Engineering Agents" }] };

test("compares canonical workspace authorization without retaining it in evidence", () => {
  expect(sameRunContext(context, { ...context, workspacePermissions: [...context.workspacePermissions].reverse() })).toBe(true);
  expect(sameRunContext(context, { ...context, workspacePermissions: ["workspace:read"] })).toBe(false);
  expect(sameRunContext(context, { ...context, workspaceRole: "editor" })).toBe(false);
  expect(sameRunContext(context, { ...context, workspaceStatus: "archived" })).toBe(false);
  expect(provenance(context)).not.toHaveProperty("workspacePermissions");
  expect(provenance(context)).not.toHaveProperty("workspaceRole");
  expect(provenance(context)).not.toHaveProperty("workspaceStatus");
});

test("filters canonical catalogue metadata and evaluates fixture prerequisites", () => {
  const filters = { query: "build", feature: "Agent builder", priority: "P0", runtime: "mock", persona: "P-AGENT-OPERATOR", outcome: "not-run" };
  expect(filterCases(catalogue.cases, filters, undefined)).toEqual([manualCase]);
  expect(filterCases(catalogue.cases, { ...filters, query: "qa-ab-002", runtime: "outside" }, undefined)).toEqual([outside]);
  expect(filterCases(catalogue.cases, { ...filters, outcome: "pass" }, undefined)).toEqual([]);
  expect(prerequisites(manualCase, context, catalogue.workspaces)).toMatchObject({ ready: true });
  expect(prerequisites(outside, context, catalogue.workspaces).message).toContain("Unsupported");
  expect(prerequisites(manualCase, undefined, catalogue.workspaces).message).toContain("unavailable");
  expect(prerequisites({ ...manualCase, modes: ["simulated"] }, context, catalogue.workspaces).message).toContain("Incompatible");
  expect(prerequisites(manualCase, { ...context, scenario: "healthy" }, catalogue.workspaces).message).toContain("Missing prerequisite");
  expect(prerequisites(manualCase, { ...context, persona: "P-VIEWER", aliases: [] }, catalogue.workspaces).message).toContain("Wrong persona");
  expect(prerequisites(manualCase, { ...context, workspace: "workspace-checkout", resourceAccess: false },
    catalogue.workspaces).message).toContain("Wrong workspace");
});

test("bounds attempts, retains historical context and calculates recorded progress", () => {
  const initial = startRun(context, catalogue.digest, deps);
  expect(initial).toMatchObject({ id: deps.id(), created: deps.now(), updated: deps.now(), initial: provenance(context) });
  expect(summarize(initial).progress).toBeNull();
  const selected = selectEntry(selectEntry(initial, "cases", manualCase.id, deps), "cases", outside.id, deps);
  expect(summarize(selected)).toMatchObject({ "not-run": 2, recorded: 0, progress: 0 });
  const pass = { outcome: "pass", reason: "initial", notes: "", defect: "" } as const;
  const initialPass = recordAttempt(selected, manualCase.id, pass, context, deps);
  const changed = { ...context, generation: 2, revision: 1 };
  expect(recordAttempt(initialPass, manualCase.id, pass, changed, deps)).toBe(initialPass);
  const correction = { outcome: "fail", reason: "correction", notes: "Synthetic mismatch", defect: "#45" } as const;
  expect(recordAttempt(initialPass, manualCase.id, correction, changed, deps)).toBe(initialPass);
  const corrected = recordAttempt(initialPass, manualCase.id, correction, context, deps);
  expect(recordAttempt(corrected, outside.id, { ...pass, outcome: "blocked" }, changed, deps)).toBe(corrected);
  expect(recordAttempt(corrected, outside.id, { ...pass, notes: "a".repeat(maxNotes + 1) }, changed, deps)).toBe(corrected);
  const rerun = recordAttempt(corrected, manualCase.id, { ...pass, reason: "rerun", outcome: "blocked", notes: "Waiting for setup" }, changed, deps);
  expect(summarize(rerun)).toEqual({ selected: 2, "not-run": 1, pass: 0, fail: 0, blocked: 1, recorded: 1, progress: 0.5 });
  expect(rerun.attempts[manualCase.id]?.map(row => [row.outcome, row.context.generation, row.context.revision]))
    .toEqual([["pass", 1, 0], ["fail", 1, 0], ["blocked", 2, 1]]);
  let bounded = rerun;
  for (let i = 0; i < maxAttempts + 1; i++) bounded = recordAttempt(bounded, manualCase.id, { ...pass, reason: "rerun" }, changed, deps);
  expect(bounded.attempts[manualCase.id]).toHaveLength(maxAttempts);
  expect(selectEntry(bounded, "cases", "__proto__", deps)).toBe(bounded);
  expect(recordAttempt(bounded, "__proto__", pass, context, deps)).toBe(bounded);
});

test("keeps journey completion distinct from related case passes and previous generations", () => {
  const run = selectEntry(selectEntry(startRun(context, catalogue.digest, deps), "journeys", journey.id, deps), "cases", manualCase.id, deps);
  const pass = { outcome: "pass", reason: "initial", notes: "", defect: "" } as const;
  const passedCase = recordAttempt(run, manualCase.id, pass, context, deps);
  expect(journeyProgress(passedCase, journey)).toEqual({ passed: 0, recorded: 0, complete: false });
  const first = recordAttempt(passedCase, stageKey(journey.id, 0), pass, context, deps, journey.stages.length);
  const second = recordAttempt(first, stageKey(journey.id, 1), pass, { ...context, revision: 2 }, deps, journey.stages.length);
  expect(journeyProgress(second, journey)).toEqual({ passed: 2, recorded: 2, complete: true });
  expect(journeyProgress(second, { ...journey, status: "Partial" }).complete).toBe(false);
  const correctedNotes = recordAttempt(second, stageKey(journey.id, 0),
    { ...pass, reason: "correction", notes: "Clarified the first stage." }, context, deps, journey.stages.length);
  expect(journeyProgress(correctedNotes, journey)).toEqual({ passed: 2, recorded: 2, complete: true });
  const earlyKey = stageKey(journey.id, 0);
  const lateKey = stageKey(journey.id, 1);
  const correctedDefect = recordAttempt(correctedNotes, earlyKey,
    { ...pass, reason: "correction", notes: "Clarified the first stage.", defect: "#22" }, context, deps, journey.stages.length);
  expect(journeyProgress(correctedDefect, journey).complete).toBe(true);
  expect(correctedDefect.attempts[earlyKey]?.map(attempt => [attempt.order, attempt.executionOrder, attempt.reason]))
    .toEqual([[2, 2, "initial"], [4, 2, "correction"], [5, 2, "correction"]]);
  expect(correctedDefect.attempts[earlyKey]?.[0]).toBe(first.attempts[earlyKey]?.[0]);

  for (const outcome of ["fail", "blocked"] as const) {
    const changed = recordAttempt(correctedDefect, earlyKey,
      { ...pass, reason: "correction", outcome, notes: "Corrected outcome." }, context, deps, journey.stages.length);
    expect(journeyProgress(changed, journey).complete).toBe(false);
    const restored = recordAttempt(changed, earlyKey,
      { ...pass, reason: "correction" }, context, deps, journey.stages.length);
    expect(journeyProgress(restored, journey).complete).toBe(true);
    expect(restored.attempts[earlyKey]?.at(-1)).toMatchObject({ order: 7, executionOrder: 2, outcome: "pass" });
  }

  expect(recordAttempt(correctedDefect, earlyKey, { ...pass, reason: "correction" },
    { ...context, actor: "user-jordan" }, deps, journey.stages.length)).toBe(correctedDefect);
  expect(journeyProgress(correctedDefect, { ...journey, modes: [] }).complete).toBe(false);
  expect(journeyProgress(correctedDefect, { ...journey, modes: ["simulated"] }).complete).toBe(false);
  expect(precedingStagesPassed(correctedDefect, journey, 2, context)).toBe(true);
  const replaced = recordAttempt(second, stageKey(journey.id, 1), { ...pass, reason: "rerun" },
    { ...context, generation: 2 }, deps, journey.stages.length);
  expect(journeyProgress(replaced, journey).complete).toBe(false);
  const outOfOrder = recordAttempt(correctedDefect, earlyKey, { ...pass, reason: "rerun" }, context, deps, journey.stages.length);
  expect(journeyProgress(outOfOrder, journey).complete).toBe(false);
  expect(precedingStagesPassed(outOfOrder, journey, 2, context)).toBe(false);
  expect(outOfOrder.attempts[earlyKey]?.at(-1)).toMatchObject({ order: 6, executionOrder: 6 });
  const lateContext = { ...context, revision: 2 };
  const staleCorrection = recordAttempt(outOfOrder, lateKey, { ...pass, reason: "correction" }, lateContext, deps, journey.stages.length);
  expect(journeyProgress(staleCorrection, journey).complete).toBe(false);
  const inOrder = recordAttempt(staleCorrection, lateKey, { ...pass, reason: "rerun" }, lateContext, deps, journey.stages.length);
  expect(journeyProgress(inOrder, journey).complete).toBe(true);
  expect(inOrder.attempts[lateKey]?.at(-1)).toMatchObject({ order: 8, executionOrder: 8 });
});

test("stores runs only for the verified page scope and explicit handoff destination", () => {
  const from = { organisation: "org-1", context };
  const to = { organisation: from.organisation, context: { ...context, actor: "user-jordan", persona: "P-VIEWER" } };
  const selected = selectEntry(startRun(context, catalogue.digest, deps), "cases", manualCase.id, deps);
  const run = recordAttempt(selected, manualCase.id,
    { outcome: "pass", reason: "initial", notes: "Daniel-only synthetic note", defect: "#52" }, context, deps);
  expect(replaceRun(from, undefined, run)).toBe(true);
  expect(currentRun({ ...from, organisation: "org-2" })).toBeUndefined();
  expect(currentRun({ ...from, context: { ...context, mode: "simulated" } })).toBeUndefined();
  expect(currentRun(to)).toBeUndefined();
  transferRun(from, to.context.actor);
  expect(currentRun(from)).toBeUndefined();
  const destination = currentRun(to)!;
  expect(destination.id).toBe(run.id);
  expect(destination.attempts[manualCase.id]?.[0]).toMatchObject({
    outcome: "pass", notes: "", defect: "", privateNotes: true
  });
  expect(currentRun({ ...to, context: { ...to.context, generation: 2 } })).toBe(destination);
  transferRun(to, from.context.actor);
  expect(currentRun(from)?.attempts[manualCase.id]?.[0]?.notes).toBe("Daniel-only synthetic note");
  transferRun(from, to.context.actor);
  expect(replaceRun(to, currentRun(to), undefined)).toBe(true);
});

test("formats a deterministic allowlisted report with credential redaction and escaped text", () => {
  const started = selectEntry(startRun(context, catalogue.digest, deps), "cases", manualCase.id, deps);
  const notes = "## Fake heading\n<a href='javascript:alert(1)'>link</a>\n[C](https://bad.invalid)\nPassword: fake-password" +
    "\nAuthorization: Bearer fake-token\nCookie: sid=fake-cookie\nmongodb://test:fake-mongo@local/" +
    "\nAKIA1234567890ABCDEF\nAWS Access Key ID: fake-access-id\nAWS Secret Access Key: fake-aws-secret\nCSRF_TOKEN=fake-csrf\nghp_12345678901234567890\nExpected denial\nSynthetic-demo-password-2026!";
  const run = recordAttempt(started, manualCase.id, { outcome: "pass", reason: "initial", notes, defect: "QA-42" }, context, deps);
  const report = formatRunReport(run, catalogue, provenance(context), deps.now());
  expect(formatRunReport(run, catalogue, provenance(context), deps.now())).toBe(report);
  expect(report).toContain("Expected denial");
  expect(report).toContain("revision 0");
  expect(report).not.toMatch(/## Fake|<a|javascript:|https:\/\/bad|fake-(password|token|cookie|mongo|csrf|access-id|aws-secret)|AKIA1234|ghp_|Synthetic-demo-password/u);
  expect(report).toContain("QA&#45;42");
  expect(safeDefect("https://bad.invalid")).toBe("");
  expect(sanitizeNotes("Bearer\tfake-token")).not.toContain("fake-token");
  expect(formatRunReport(run, catalogue, { ...provenance(context), actor: "user-jordan" }, deps.now())).not.toContain("Expected denial");
});
