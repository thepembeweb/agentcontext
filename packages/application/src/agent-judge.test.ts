import { expect, it } from "vitest";
import type { AgentEvalCase, QualityMetric, TaskProjection } from "@agentcontext/domain";
import { prepareJudgeInput } from "./agent-judge";

const c: AgentEvalCase = { id:"c",name:"reviewed",referenceExecutionId:"e",referenceAnswer:"Golden answer",referenceOrigin:"reviewer-authored",assertions:[],harmonicMetrics:[] };
const task: TaskProjection = { mode:"simulated-graph",outcome:"answered",answer:"Generated answer",claims:"Generated claim",citations:[],charts:[],excerpts:["Published text"] };
const rubric = { id:"reviewed-demo",version:1 };
const rule = (metric: QualityMetric) => ({ kind:"quality" as const, metric, rubric });
it("requires exactly the authorised inputs appropriate to each offline metric", () => {
  expect(prepareJudgeInput(rule("answer-relevancy"),c,task,null,[])).toEqual({reason:"insufficient-evidence"});
  for (const metric of ["answer-correctness","answer-similarity"] as const) {
    expect(prepareJudgeInput(rule(metric),{...c, referenceOrigin:"execution-excerpt"},task,"Q",[])).toEqual({reason:"missing-reference"});
    expect(prepareJudgeInput(rule(metric),{...c, referenceAnswer:null},task,"Q",[])).toEqual({reason:"missing-reference"});
    expect(prepareJudgeInput(rule(metric),c,task,null,[])).toEqual({input:{metric,rubric,answer:task.answer,reference:c.referenceAnswer}});
  }
  expect(prepareJudgeInput(rule("faithfulness"),c,{...task,excerpts:[]},null,[])).toEqual({reason:"insufficient-evidence"});
  expect(prepareJudgeInput(rule("faithfulness"),c,{...task,claims:null},null,[])).toEqual({reason:"insufficient-evidence"});
  for (const metric of ["context-precision","context-recall"] as const) {
    expect(prepareJudgeInput(rule(metric),c,task,"Q",[])).toEqual({reason:"missing-reference"});
    expect(prepareJudgeInput(rule(metric),c,{...task,excerpts:[]},"Q",["Expected"])).toEqual({reason:"insufficient-evidence"});
    expect(prepareJudgeInput(rule(metric),c,{...task,answer:null},"Q",["Expected"])).toEqual({
      input:{metric,rubric,question:"Q",excerpts:task.excerpts,expectedExcerpts:["Expected"]}
    });
  }
});
it("withholds sensitive or oversized data before a judge receives it", () => {
  for (const unsafe of ["AC_CANARY_JUDGE_INPUT", "x".repeat(9000)]) {
    expect(prepareJudgeInput(rule("answer-relevancy"),c,task,unsafe,[])).toEqual({reason:"insufficient-evidence"});
    expect(prepareJudgeInput(rule("answer-similarity"),{...c,referenceAnswer:unsafe},task,null,[])).toEqual({reason:"insufficient-evidence"});
    expect(prepareJudgeInput(rule("faithfulness"),c,{...task,excerpts:[unsafe]},null,[])).toEqual({reason:"insufficient-evidence"});
    expect(prepareJudgeInput(rule("context-precision"),c,task,"Q",[unsafe])).toEqual({reason:"insufficient-evidence"});
  }
});
