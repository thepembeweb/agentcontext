import { expect, it } from "vitest";
import { investigationChart } from "./report-presentation";
import { ReportDownloadDto } from "./artifact";
import { reportExportBytes } from "@agentcontext/domain";

const start = "2026-01-01T00:00:00.000Z", later = "2026-01-01T00:01:00.000Z";
const chart = { id:"chart", type:"line", title:"Latency", metric:"Duration", statistic:"p95", unit:"Milliseconds", periodSeconds:60,
  resource:{ name:"checkout", region:"eu-west-1", accountId:"000000000000", resourceId:"arn:aws:lambda:eu-west-1:000000000000:function:checkout" },
  window:{ start, end:"2026-01-01T00:02:00.000Z" }, points:[{start:later,value:null,observedMinutes:0}, {start,value:0,observedMinutes:1}],
  coverage:{ expectedMinutes:2,observedMinutes:1,complete:false }, evidence:["metric"] };
it("orders retained buckets and distinguishes measured zero from a gap", () => {
  expect(investigationChart(chart)?.points).toEqual([{ label:start,value:0,observedMinutes:1 },{ label:later,value:null,observedMinutes:0 }]);
});
it.each([
  {type:"custom"}, {dataUrl:"https://example.invalid/"}, {unit:"Count"}, {statistic:"Sum"}, {title:"x".repeat(201)},
  {points:Array(25).fill(chart.points[0])}, {points:[chart.points[0],chart.points[0]]},
  {points:[{start:"2026-02-31T00:00:00.000Z",value:1,observedMinutes:1},chart.points[1]]},
  {points:[{start:later,value:Infinity,observedMinutes:0},chart.points[1]]},
  {coverage:{expectedMinutes:2,observedMinutes:2,complete:true}}
])("withholds an unsupported or ambiguous chart %#", change => {
  expect(investigationChart({...chart,...change})).toBeNull();
});
it("enforces UTF-8 byte limits and binds the filename and MIME type to the selected version", () => {
  const artifactId = "artifact-" + "a".repeat(64);
  const download = {artifactId,version:1,format:"json",schemaVersion:1,digest:"b".repeat(64),filename:artifactId+"-v1.json",mime:"application/json",text:"{}"};
  expect(ReportDownloadDto.parse(download)).toEqual(download);
  for (const change of [{version:2},{mime:"text/html"},{filename:"../file.json"},{text:"é".repeat(reportExportBytes / 2 + 1)}])
    expect(ReportDownloadDto.safeParse({...download,...change}).success).toBe(false);
});
