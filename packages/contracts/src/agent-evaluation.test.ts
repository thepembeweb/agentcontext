import { expect, it } from "vitest";
import { AgentDatasetInputDto, AgentJudgeReplyDto } from "./agent-evaluation";

const rubric = { id: "reviewed-demo", version: 1 };
const item = { id:"q", required:false, rule:{ kind:"quality", metric:"faithfulness", rubric } };
const row = { id:"stable", name:"sample", referenceExecutionId:"e", referenceAnswer:null, assertions:[item], harmonicMetrics:["q"] };
const dataset = (cases: unknown[]) => AgentDatasetInputDto.safeParse({ name:"sample", description:"", cases }).success;
it("bounds cases and rejects executable, incompatible and sensitive configurations", () => {
  expect(dataset([row])).toBe(true);
  for (const c of [[row,row],Array(17).fill(row),[{ ...row, referenceAnswer:"AC_CANARY_REFERENCE" }],
    [{ ...row, assertions:[{ ...item, rule:{ kind:"script", code:"arbitrary" } }] }],
    [{ ...row, harmonicMetrics:["q","unavailable"] }],[{ ...row, assertions:[{ ...item, required:true }] }],
    [{ ...row, harmonicMetrics:["q","r"], assertions:[item,{ ...item,id:"r",rule:{ ...item.rule,metric:"context-recall",rubric:{ ...rubric,version:2 } } }] }]]) {
    expect(dataset(c)).toBe(false);
  }
});
it("binds source-backed expectations to bounded exact publication pointers", () => {
  const source = {workspaceId:"w",collectionId:"c",documentId:"d",revisionId:"r",chunkId:"chunk"};
  const sample = {...row, expectedSources:[source], referenceOrigin:"published-source", referenceAnswer:"reviewed"};
  expect(dataset([sample])).toBe(true);
  for (const change of [{ expectedSources:[] },{ expectedSources:[source,source] },{expectedSources:[{...source,excerpt:"injected"}]},
    {referenceAnswer:null},{ referenceOrigin:"automatic" },{ assertions:[{id:"r", required:true,rule:{kind:"citation",revisionId:"wrong",source}}],harmonicMetrics:[] }]) {
    expect(dataset([{...sample,...change}])).toBe(false);
  }
});
it("validates simulated judge identity, reason, bounds and missing scores", () => {
  const reply = { method:"scripted-judge",simulated:true,metric:"faithfulness",rubric,judgeVersion:"v1",score:0,reason:"scripted-score" };
  expect(AgentJudgeReplyDto.safeParse(reply).success).toBe(true);
  for (const delta of [{ score:1.1 },{ score:NaN },{ reason:"missing-script" },{ simulated:false },{ explanation:"untrusted" }]) {
    expect(AgentJudgeReplyDto.safeParse({ ...reply,...delta }).success).toBe(false);
  }
});
