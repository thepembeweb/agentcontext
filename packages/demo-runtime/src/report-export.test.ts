import { expect, it } from "vitest";
import { serializeReport } from "./report-export";

const at = "2026-01-01T00:00:00.000Z", digest = "a".repeat(64), kind = "lambda-investigation";
const content = { kind, mode:"simulated-graph", version:1, synthetic:true, id:"run:report", executionId:"run", observedAt:at,
  question:"How did checkout behave?", objective:"duration", status:"partial", summary:"=SUM(1,2)", incident:null, baseline:null,
  resources:[], observations:[], comparisons:[], hypotheses:[], evidenceGaps:[], recommendations:[], evidence:[], citations:[], charts:[] };
const exact = { kind, content,
  version:{artifactId:"artifact-"+digest,version:1,parentVersion:null,createdAt:at,createdBy:"owner",schema:kind,schemaVersion:1,digest,size:100,mode:content.mode,completeness:"partial"},
  provenance:{principalId:"owner",agentProfileId:"profile",agentProfileVersionId:"profile-v1",graph:{id:"graph",version:1},
    compositionDigest:digest,source:{kind,executionId:"run"},evidence:[],citations:[],authorities:[]} };
it("keeps multiline Markdown content literal and neutralises formulas in quoted CSV fields", () => {
  const adversarial = { ...exact, content:{...content,recommendations:['\t+1,"formula"', '   @SUM(1,2)', 'first\r\n\r\n![image](https://example.invalid/x)\n<b>sample</b>']} };
  const csv = serializeReport(adversarial,"csv").text;
  expect(csv).toContain('"\'=SUM(1,2)"');
  expect(csv).toContain('"\'\t+1,""formula"""');
  expect(csv).toContain('"\'   @SUM(1,2)"');
  const md = serializeReport(adversarial,"markdown").text;
  expect(md).toContain("    ![image](https://example.invalid/x)\n    <b>sample</b>");
  expect(md.split("\n").every(s => !s || s.startsWith("#") || s.startsWith("    "))).toBe(true);
  expect(JSON.parse(serializeReport(adversarial,"json").text).content).toEqual(adversarial.content);
});
it("declines a schema-valid report whose Markdown representation exceeds the export byte budget", () => {
  const lines = "\n".repeat(1399);
  const findings = Array.from({length:32}, () => ({text:lines,evidence:["metric"]}));
  const large = {...exact,content:{...content,observations:findings,hypotheses:findings.slice(0,8),evidenceGaps:Array(32).fill(lines),
    recommendations:Array(8).fill(lines)}};
  expect(() => serializeReport(large, "markdown")).toThrow();
});
