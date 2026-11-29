import { inspectJson, type AgentEvalCase, type EvalRule, type TaskProjection } from "@agentcontext/domain";
import type { AgentJudgeInput } from "@agentcontext/ports";

type Prepared = { input: AgentJudgeInput } | { reason: "missing-reference" | "insufficient-evidence" };

export function prepareJudgeInput(rule: Extract<EvalRule, { kind: "quality" }>, c: AgentEvalCase,
  task: TaskProjection | null, question: string | null, expectedExcerpts: string[]): Prepared {
  const { metric, rubric } = rule;
  const answer = task?.answer;
  let input: AgentJudgeInput;
  switch (metric) {
    case "answer-relevancy":
      if (!question || !answer) return { reason: "insufficient-evidence" };
      input = { metric, rubric, question, answer };
      break;
    case "answer-correctness":
    case "answer-similarity":
      if (!c.referenceAnswer || !(c.referenceOrigin === "reviewer-authored" || c.referenceOrigin === "published-source")) return { reason: "missing-reference" };
      if (!answer) return { reason: "insufficient-evidence" };
      input = { metric, rubric, answer, reference: c.referenceAnswer };
      break;
    case "faithfulness":
      if (!task?.claims || !task.excerpts.length) return { reason: "insufficient-evidence" };
      input = { metric, rubric, answer: task.claims, excerpts: task.excerpts };
      break;
    case "context-precision":
    case "context-recall":
      if (!expectedExcerpts.length) return { reason: "missing-reference" };
      if (!question || !task?.excerpts.length) return { reason: "insufficient-evidence" };
      input = { metric, rubric, question, excerpts: task.excerpts, expectedExcerpts };
      break;
  }
  return inspectJson(input, 8192, { content: true }) === "allow" ? { input } : { reason: "insufficient-evidence" };
}
