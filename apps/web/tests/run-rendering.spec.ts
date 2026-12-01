import { expect, test, type Page } from "@playwright/test";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { KnowledgeAnswerDto } from "@agentcontext/contracts/knowledge-assistant";
import type { renderResult } from "./render-result-fixture";

async function show(page: Page, props: Parameters<typeof renderResult>[0]) {
  await page.goto("/");
  await page.evaluate(async (data) => {
    const path = "/tests/render-result-fixture.ts";
    const fixture: typeof import("./render-result-fixture") = await import(path);
    fixture.renderResult(data);
  }, props);
}

const invocationId = "a".repeat(64),
  attemptId = invocationId + ":a1",
  reference = "run:evidence";
const start = "2026-01-01T00:00:00.000Z",
  end = "2026-01-01T00:03:00.000Z";
const resource = {
  name: "checkout",
  region: "eu-west-1",
  accountId: "000000000000",
  resourceId: "arn:aws:lambda:eu-west-1:000000000000:function:checkout"
};
test("charts preserve observed zero, gaps, coverage, units and null percentage", async ({ page }) => {
  const remote: string[] = [];
  page.on("request", r => { if (r.url().includes("report-image.invalid")) remote.push(r.url()); });
  const untrusted = '<img src="https://report-image.invalid/label">';
  const links = ["metric"],
    window = { start, end };
  const report = InvestigationReportDto.parse({
    kind: "lambda-investigation",
    synthetic: true,
    mode: "simulated-graph",
    version: 1,
    executionId: "run",
    id: "run:report",
    question: "Compare duration",
    objective: "duration",
    observedAt: end,
    status: "partial",
    summary: "Partial observations",
    resources: [resource],
    incident: window,
    baseline: null,
    observations: [],
    hypotheses: [{ text: "Initialization might contribute.", evidence: links }],
    comparisons: [
      {
        metric: "Duration",
        statistic: "p95",
        unit: "Milliseconds",
        baseline: 0,
        incident: 7,
        change: 7,
        percentChange: null,
        evidence: links
      }
    ],
    evidenceGaps: ["Representative application-timeout logs were truncated."],
    recommendations: [],
    citations: [],
    evidence: [
      {
        id: "metric",
        invocationId,
        attemptId,
        resultRef: "tool:" + attemptId,
        tool: { id: "lambda-metrics", version: 2 },
        resource,
        window,
        dataset: "synthetic"
      }
    ],
    charts: [
      {
        id: "latency",
        title: untrusted,
        type: "line",
        resource,
        metric: "Duration",
        statistic: "p95",
        unit: "Milliseconds",
        window,
        periodSeconds: 60,
        coverage: { expectedMinutes: 3, observedMinutes: 2, complete: false },
        evidence: links,
        points: [
          { start, value: 0, observedMinutes: 1 },
          { start: "2026-01-01T00:01:00.000Z", value: null, observedMinutes: 0 },
          { start: "2026-01-01T00:02:00.000Z", value: 7, observedMinutes: 1 }
        ]
      }
    ]
  });
  await show(page, { result: report, citation: null });
  const panel = page.locator("#result-fixture");
  const chart = panel.locator("figure");
  await expect(chart.locator("circle")).toHaveCount(2);
  await expect(chart.locator("figcaption")).toContainText(untrusted);
  await expect(chart.locator("img, script, foreignObject")).toHaveCount(0);
  expect(remote).toEqual([]);
  await expect(chart.locator("g line")).toHaveCount(0);
  await chart.locator("summary").click();
  await expect(chart.getByRole("row").nth(1)).toContainText("0");
  await expect(chart.getByRole("cell", { name: "Missing" })).toBeVisible();
  await expect(chart).toContainText("Partial coverage (2/3 minutes)");
  await expect(panel.locator("article")).toContainText("percentage unavailable");
  await expect(panel.locator("article")).toContainText("Representative application-timeout");
});
test("conflicting claims from one published chunk retain exact provenance and render instruction-like text inert", async ({
  page
}) => {
  const claims = ["The approved delay is 30 seconds.", "The approved delay is 60 seconds."];
  const citation = {
    workspaceId: "kb",
    collectionId: "collection",
    documentId: "document",
    revisionId: "rev-one",
    chunkId: "chunk-one",
    headingPath: ["Policy"],
    excerpt: claims.join(" ") + ' <img src="https://invalid.test/remote"> javascript:alert(1)',
    provenance: [{ type: "interview", referenceId: "interview-one" }]
  };
  const answer = KnowledgeAnswerDto.parse({
    kind: "knowledge-answer",
    version: 1,
    synthetic: true,
    mode: "simulated-graph",
    executionId: "run",
    id: "run:answer",
    question: "What is the delay?",
    status: "conflicting",
    clarification: null,
    retrieval: { searches: 1, exactReads: 1, completion: "assessed" },
    facets: [{ facet: "Delay", state: "conflicting", evidence: [reference] }],
    evidenceGaps: [],
    claims: claims.map((text) => ({ facet: "Delay", text, attribution: "interview", evidence: reference })),
    evidence: [
      {
        id: reference,
        tool: { id: "exact-citation", version: 2 },
        argumentsHash: invocationId,
        invocationId,
        attemptId,
        resultRef: "tool:" + attemptId,
        citation
      }
    ]
  });
  await show(page, { result: answer, citation: answer.evidence[0]!.citation });
  await expect(page.getByRole("button", { name: "Inspect citation" })).toHaveCount(2);
  for (const claim of claims) await expect(page.getByText(claim, { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Exact citation" })).toContainText("interview-one");
  await expect(page.locator("blockquote")).toContainText("<img");
  await expect(page.locator("#result-fixture").locator("img,script,a")).toHaveCount(0);
});
