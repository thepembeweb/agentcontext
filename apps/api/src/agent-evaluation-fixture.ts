import type { AgentDatasetInput, EvalRule, EvaluationAssertion } from "@agentcontext/domain";
import { fixture, workspace } from "./graph-test-fixture";
export type EvaluationFixture = Awaited<ReturnType<typeof fixture>>;
export const question = "Which service handles checkout order processing?";
export const search = { id: "search-published", version: 3 };
export const exact = { id: "exact-citation", version: 2 };
export const jira = { id: "jira-create-issue", version: 1 };
export const current = () => true;
export const required = (id: string, rule: EvalRule): EvaluationAssertion => ({ id, required: true, rule });
export const quality = (id: string, metric: "faithfulness" | "answer-correctness"): EvaluationAssertion =>
  ({ id, required: false, rule: { kind: "quality", metric, rubric: { id: "reviewed-demo", version: 1 } } });
export async function golden(f: EvaluationFixture, assertions: EvaluationAssertion[], referenceAnswer: string | null = null,
  reference: Pick<AgentDatasetInput["cases"][number], "referenceOrigin" | "expectedSources"> = {}) {
  const engine = f.state.agentEvaluation;
  const input: AgentDatasetInput = { name: "Reviewed synthetic tasks", description: "Versioned native acceptance cases",
    cases: [{ id: "golden", name: "Reviewed behaviour", referenceExecutionId: f.record.id, referenceAnswer, ...reference, assertions,
      harmonicMetrics: assertions.filter(a => a.rule.kind === "quality").map(a => a.id) }] };
  const { data: dataset } = await engine.save(f.actor, workspace, input, current);
  function submit(key = "baseline", executionId = f.record.id, session = current) {
    return engine.submit(f.actor, workspace, { datasetId: dataset.id, datasetVersion: 1, caseId: "golden", executionId, idempotencyKey: key }, session);
  }
  return { engine, dataset, submit, input };
}
