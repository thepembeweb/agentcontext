import { expect, it } from "vitest";
import type { AgentEvaluationRun, AgentEvidence, EvalRule } from "@agentcontext/domain";
import { compareAgentRuns, deterministicAssertion, harmonicMean } from "./agent-assertions";

it.each([
  [[0.5,0.5], 0.5], [[0.5,1], 2/3], [[1,0], 0], [[null,0], null], [[null,null], null],
  [[NaN,1], null], [[1.01], null], [[-1], null], [[Infinity], null], [[], null]
] as [Array<number | null>, number | null][])("computes the complete selected harmonic mean for %j", (scores, expected) => {
  expect(harmonicMean(scores)).toBe(expected);
});

const tool = { id: "search-published", version: 3 };
const receipt = { tool, invocationId: "original", attemptId: "original:a1", status: "succeeded" as const, revision: 1, originalEffect: "completed" as const, lateEffect: null };
function sample(complete: boolean): AgentEvidence {
  const dimension = { limit: 40, reserved: 0, consumed: 10, available: 30, unknownUsage: false, overflow: false };
  return { ledger: { complete, entries: [receipt] }, events: [], operations: { approvals: [], jiraEntries: null, jiraEffects: null }, task: null,
    window: { graph:tool, model:{ providerId:"offline", modelId:"test", maxOutputTokens:10 }, profile:tool, profileVersionId:"v1",
      workspaceId:"w", organisationId:"o", generation:1, executionId:"e", snapshotId:"s", head:0, floor:0, configurationDigest:"c",
      mode:"simulated-graph", status:"succeeded", failureCode:null, revision:1, budget:{ revision:1, usageOverflow:false, tokens:dimension, costUsdMicros:dimension },
      available:true, taskOutcome:"answered", retainedCounts:{ modelCalls:0, modelEntries:0, invocations:0,providerEntries:0 },
      observationLoss:true, completeness:"partial", ledgerComplete:complete, measures:{ tokens:10, costUsdMicros:null, elapsedMs:2,
        logicalInvocations:null, admittedAttempts:null, jiraEntries:null, jiraEffects:null } } };
}

it("requires authoritative absence independently of a retained, unavailable, partial or truncated trace", () => {
  const e = sample(false);
  const check = (rule: EvalRule) => deterministicAssertion({ id:"test", required:true, rule }, e).verdict;
  for (const completeness of ["unavailable","partial","retained","truncated"] as const) {
    e.window.completeness = completeness;
    expect(check({ kind:"observation", event:"model-replay" })).toBe("indeterminate");
    expect(check({ kind:"invocations", tool:{ ...tool, version:2 }, unit:"admitted", min:0, max:0 })).toBe("indeterminate");
    expect(check({ kind:"measure", measure:"jiraEffects", min:0, max:0 })).toBe("indeterminate");
  }
  e.ledger.complete = true;
  expect(check({ kind:"invocations", tool:{ ...tool, version:2 }, unit:"admitted", min:0, max:0 })).toBe("pass");
  expect(check({ kind:"ordered", tools:[tool,{ ...tool, version:2 }] })).toBe("fail");
  expect(check({ kind:"approval", tool, status:"consumed" })).toBe("indeterminate");
  e.operations.approvals.push({ tool, invocationId:"original", approvalId:"review", status:"consumed", valid:true, attemptId:"another:a1", consumedAt:"then", resolvedAt:"earlier" });
  expect(check({ kind:"approval", tool, status:"consumed" })).toBe("fail");
  e.operations.jiraEntries = 2; e.operations.jiraEffects = 2;
  expect(check({ kind:"approved-jira-issue" })).toBe("fail");
  expect(check({ kind:"measure", measure:"costUsdMicros", min:0, max:9 })).toBe("indeterminate");
});

it("compares stable assertion identities and withholds comparisons for changed inputs", () => {
  const e = sample(true), r = deterministicAssertion({ id:"terminal", required:true, rule:{kind:"terminal",status:"succeeded"} },e);
  const a: AgentEvaluationRun = { id:"a", datasetId:"d", caseId:"case", datasetVersion:1, executionId:"e", createdBy:"p", completedAt:"now",
    status:"completed", evaluatorVersion:1, caseDigest:"same", judgeVersion:"v1", window:e.window, results:[r, { ...r, id:"quality", score:0.9, required:false, method:"scripted-judge", simulated:true }],
    counts:{ pass:2, fail:0, indeterminate:0,"not-evaluated":0 }, verdict:"pass", quality:{ selected:1, measured:1, harmonicMean:0.9 } };
  const b = structuredClone(a);
  b.id = "b"; b.datasetVersion++; b.results.reverse();
  expect(compareAgentRuns(a,b)).toMatchObject({ compatible:true, changes:[] });
  b.results[0]!.score = 0.5; b.results[1]!.verdict = "indeterminate"; b.window.measures.tokens = 20;
  expect(compareAgentRuns(a,b).changes).toEqual([{ id:"terminal",kind:"pass-to-unresolved" },{ id:"quality",kind:"score-decreased" },{ id:"tokens",kind:"usage-increased" }]);
  b.window.taskOutcome = "conflicting";
  a.results[0]!.verdict = "indeterminate";
  b.results[1]!.verdict = "fail";
  expect(compareAgentRuns(a,b).changes).toEqual(expect.arrayContaining([
    { id:"task", kind:"task-outcome-changed" }, { id:"terminal", kind:"required-failed" }
  ]));
  a.window.taskOutcome = null;
  expect(compareAgentRuns(a,b).changes).toContainEqual({ id:"task", kind:"evidence-changed" });
  for (const change of [{ caseId:"other" },{ caseDigest:"different" },{ evaluatorVersion:2 },{ judgeVersion:"v2" },{ window:{ ...a.window, configurationDigest:"other" } }]) {
    expect(compareAgentRuns(a,{ ...b,...change })).toMatchObject({ compatible:false,changes:[] });
  }
});
