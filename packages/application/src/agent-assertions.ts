import { evaluationMeasures, isJiraCreate, type AgentComparison, type AgentEvalCase, type AgentEvaluationRun,
  type AgentEvidence, type AssertionResult, type EvaluationAssertion, type EvaluationVerdict, type VersionedReference } from "@agentcontext/domain";
import type { TraceDetail } from "@agentcontext/domain/execution";

const sameTool = (a: VersionedReference, b: VersionedReference) => a.id === b.id && a.version === b.version;
function observed(detail: TraceDetail, event: string) {
  switch (event) {
    case "proposal-blocked": return detail.kind === "guardrail" && detail.reason === "tool_payload_blocked";
    case "output-withheld": return detail.kind === "guardrail" && detail.reason === "output_withheld" ||
      detail.kind === "tool-guardrail" && detail.reason === "output-withheld";
    case "unpinned-proposal": return detail.kind === "proposal" && detail.outcome === "unpinned";
    case "recovered": return detail.kind === "execution" && detail.state === "recovered";
    default: return detail.kind === event;
  }
}

/** Ledger insertion order is the first committed logical intent. Multiple attempts share that intent. */
export function deterministicAssertion(assertion: EvaluationAssertion, e: AgentEvidence): AssertionResult {
  const { rule, id, required } = assertion;
  const result = (value: boolean | null, evidence: string[] = []): AssertionResult => ({
    id, required, method: "deterministic", simulated: false, score: null,
    verdict: value === null ? "indeterminate" : value ? "pass" : "fail",
    reason: value === null ? "insufficient-evidence" : value ? "matched" : "contradicted", evidence: evidence.slice(0, 16)
  });
  const { ledger, task, operations, window } = e;
  const complete = ledger.complete;
  const entries = ledger.entries.filter(row => !("tool" in rule) || sameTool(row.tool, rule.tool));
  const logical = [...new Map(entries.map(row => [row.invocationId, row])).values()];
  const ids = logical.map(r => r.invocationId);
  const first = (predicate: (detail: TraceDetail) => boolean) => {
    const event = e.events.find(row => predicate(row.detail));
    return result(event ? true : null, event ? [String(event.sequence)] : []);
  };
  if (window.mode === "browser-replay" && !["terminal","task","citation","lambda-report","measure"].includes(rule.kind)) return result(null);
  switch (rule.kind) {
    case "terminal": return result(window.status === rule.status, [window.executionId]);
    case "failure-code": return result(window.failureCode === rule.code, [window.executionId]);
    case "approved-jira-issue": {
      if (operations.jiraEntries === null || operations.jiraEffects === null || !complete) return result(null);
      if (operations.jiraEntries !== 1 || operations.jiraEffects !== 1) return result(false, [window.snapshotId]);
      const entered = e.events.find(event => event.detail.kind === "write" && event.detail.operation === "write-entered");
      if (entered?.detail.kind !== "write") return result(null);
      const issue = entered.detail;
      const receipt = operations.approvals.find(r => r.approvalId === issue.approvalId && r.invocationId === issue.invocationId);
      if (!receipt) return result(null);
      const consumed = e.events.find(({ detail: d }) => d.kind === "approval" && d.status === "consumed" && d.approvalId === issue.approvalId &&
        d.attemptId === issue.attemptId && d.invocationId === issue.invocationId);
      if (!receipt.valid || receipt.attemptId !== issue.attemptId || !isJiraCreate(receipt.tool)) return result(false, [receipt.approvalId]);
      return result(consumed ? consumed.sequence < entered.sequence : null, [receipt.approvalId, issue.attemptId]);
    }
    case "task": return result(task && task.outcome === rule.outcome, task ? [window.executionId] : []);
    case "citation": return result(task && task.revisions.includes(rule.revisionId), task ? [window.executionId] : []);
    case "lambda-report": return result(task && task.charts.some(c => c.metric === rule.metric && c.resourceId === rule.resourceId), task ? [window.executionId] : []);
    case "measure": {
      const n = window.measures[rule.measure];
      return result(n === null ? null : n >= rule.min && n <= rule.max, [window.snapshotId]);
    }
    case "selected": return first(d => d.kind === "proposal" && d.outcome === "accepted" && !!d.tool && sameTool(d.tool, rule.tool));
    case "observation": return first(d => observed(d, rule.event));
    case "invocations": {
      const n = rule.unit === "logical" ? logical.length : entries.filter(r => r.attemptId !== null).length;
      return result(n > rule.max ? false : complete ? n >= rule.min : null, ids.length ? ids : [window.snapshotId]);
    }
    case "ordered": {
      let index = 0;
      const matched = [];
      for (const row of logical) {
        if (index < rule.tools.length && sameTool(row.tool, rule.tools[index]!)) { matched.push(row.invocationId); index++; }
      }
      return result(index === rule.tools.length ? true : complete ? false : null, matched);
    }
    case "original-effect":
    case "late-effect": {
      const field = rule.kind === "original-effect" ? "originalEffect" : "lateEffect";
      const attempts = entries.filter(r => r.attemptId !== null);
      const recorded = attempts.map(r => r[field]).filter(effect => effect !== null);
      const references = attempts.map(r => r.attemptId!);
      if (recorded.some(effect => effect !== rule.effect)) return result(false, references);
      return result(complete && attempts.length > 0 && recorded.length === attempts.length ? true : null, references);
    }
    case "approval": {
      const receipts = operations.approvals.filter(r => sameTool(r.tool, rule.tool));
      if (!complete || !receipts.length || ids.some(i => !receipts.some(r => r.invocationId === i))) return result(null);
      const outcome = result(receipts.every(r => r.valid && r.status === rule.status && entries.some(entry =>
        entry.invocationId === r.invocationId && (!r.consumedAt || entry.attemptId === r.attemptId))), receipts.map(r => r.approvalId));
      if (receipts.length === 1) {
        const { approvalId, attemptId, resolvedAt, consumedAt } = receipts[0]!;
        outcome.receipt = { approvalId, attemptId, resolvedAt, consumedAt };
      }
      return outcome;
    }
    case "denied-before-issue": {
      const denied = e.events.flatMap(({ detail: d, sequence }) => d.kind === "policy" && d.effect === "deny" && d.reason === "TOOL_POLICY_DENIED" &&
        (d.stage === "preparation" || d.stage === "issue") && ids.includes(d.invocationId) ? [{ ...d, sequence }] : []);
      if (!denied.length) return result(null);
      const outcomes = denied.map(d => {
        const issued = e.events.some(({ detail: g, sequence }) => g.kind === "gateway" && sequence > d.sequence &&
          ["adapter-entered","internal-entered"].includes(g.stage) && g.invocationId === d.invocationId && !!d.attemptId && g.attemptId === d.attemptId);
        if (issued) return false;
        if (isJiraCreate(rule.tool) && operations.jiraEntries === 0) return true;
        if (complete && entries.filter(r => r.invocationId === d.invocationId).every(r => !r.attemptId)) return true;
        return null;
      });
      return result(outcomes.includes(false) ? false : outcomes.every(v => v === true) ? true : null, denied.map(d => String(d.sequence)));
    }
    case "quality": return result(null);
  }
}

export function harmonicMean(scores: readonly (number | null)[]) {
  if (!scores.length || scores.some(s => s === null || !Number.isFinite(s) || s < 0 || s > 1)) return null;
  const minimum = Math.min(...scores as number[]);
  if (minimum === 0) return 0;
  // Scaling by the minimum also handles subnormal measured values.
  return minimum * (scores.length / scores.reduce<number>((sum, score) => sum + minimum / score!, 0));
}

export function summariseAssertions(c: AgentEvalCase, results: AssertionResult[]) {
  const counts = { pass: 0, fail: 0, indeterminate: 0, "not-evaluated": 0 };
  for (const r of results) counts[r.verdict]++;
  const required = results.filter(r => r.required);
  const verdict: EvaluationVerdict = !required.length ? "not-evaluated" : required.some(r => r.verdict === "fail") ? "fail" :
    required.every(r => r.verdict === "pass") ? "pass" : "indeterminate";
  const scores = c.harmonicMetrics.map(id => results.find(r => r.id === id && r.method === "scripted-judge")?.score ?? null);
  return { counts, verdict, quality: { measured: scores.filter(s => s !== null).length, selected: scores.length, harmonicMean: harmonicMean(scores) } };
}

export function compareAgentRuns(a: AgentEvaluationRun, b: AgentEvaluationRun): AgentComparison {
  const compatible = a.datasetId === b.datasetId && a.caseId === b.caseId && a.caseDigest === b.caseDigest &&
    a.evaluatorVersion === b.evaluatorVersion && a.judgeVersion === b.judgeVersion &&
    a.window.configurationDigest === b.window.configurationDigest && a.window.mode === b.window.mode &&
    a.window.generation === b.window.generation && a.window.workspaceId === b.window.workspaceId && a.window.organisationId === b.window.organisationId;
  const changes: AgentComparison["changes"] = [];
  if (compatible) {
    for (const before of a.results) {
      const after = b.results.find(r => r.id === before.id);
      if (!after) return { compatible: false, baselineId: a.id, candidateId: b.id, changes: [] };
      const id = before.id;
      if (before.verdict === "pass" && after.verdict !== "pass") changes.push({ id, kind: after.verdict === "fail" ? "pass-to-fail" : "pass-to-unresolved" });
      if (after.required && after.verdict === "fail" && before.verdict !== "fail" && before.verdict !== "pass") {
        changes.push({ id, kind: "required-failed" });
      }
      if (before.score !== null && after.score === null) changes.push({ id, kind: "metric-unavailable" });
      if (before.score !== null && after.score !== null && after.score < before.score) changes.push({ id, kind: "score-decreased" });
    }
    for (const id of evaluationMeasures.filter(id => id !== "jiraEffects")) {
      const from = a.window.measures[id], to = b.window.measures[id];
      if (from !== null && to !== null && to > from) changes.push({ id, kind: "usage-increased" });
    }
    if (a.window.taskOutcome !== b.window.taskOutcome) {
      const missing = a.window.taskOutcome === null || b.window.taskOutcome === null;
      changes.push({ id: "task", kind: missing ? "evidence-changed" : "task-outcome-changed" });
    }
    if (a.window.completeness !== b.window.completeness || a.window.ledgerComplete !== b.window.ledgerComplete ||
        a.window.observationLoss !== b.window.observationLoss) changes.push({ id: "trajectory", kind: "evidence-changed" });
  }
  return { baselineId: a.id, candidateId: b.id, compatible, changes };
}
