import { expect, test } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { durationQuestion, selectAgent, sendQuestion } from "./execution-journeys";
import { login, logout, loadScenario, navigate } from "./management-journeys";
import { request, root } from "./trigger-journeys";
import { downloadReport, holdExport, releaseExport } from "./report-download";
import type {} from "./protected-read-fixture";

test("discards validated report reads and exports across workspace, session and simulation changes", async ({ page }) => {
  await page.goto("/"); await login(page, "daniel"); await loadScenario(page, "lambda-investigation");
  try {
    await selectAgent(page, "lambda"); await sendQuestion(page, durationQuestion);
    await page.getByRole("button", { name:"Capture artifact" }).click();
    await expect(page.getByText("Snapshot saved in Artifacts.")).toBeVisible();
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const mod: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = mod.installProtectedReadBarriers();
    });
    const files: string[] = [];
    page.on("download", file => files.push(file.suggestedFilename()));
    const ws = page.getByRole("combobox", { name:"Workspace", exact:true });
    for (const change of ["workspace", "session", "reset"]) {
      await navigate(page, "Artifacts");
      await page.getByRole("button", { name:/Lambda Insights investigation · v1/u }).click();
      await expect(page.getByRole("article", { name:"Immutable snapshot" })).toContainText(durationQuestion);
      await holdExport(page, change);
      await page.evaluate(id => window.protectedReads.arm("artifact", id + "-read"), change);
      await page.evaluate(id => window.protectedReads.whenEntered(id + "-read"), change);
      if (change === "workspace") await ws.selectOption("workspace-cloud");
      else if (change === "session") await logout(page);
      else await loadScenario(page, "lambda-investigation");
      await releaseExport(page, change);
      await page.evaluate(id => window.protectedReads.release(id + "-read", "success"), change);
      await expect.poll(() => page.evaluate(id => window.protectedReads.state(id + "-read"), change)).toMatchObject({ completed:true, aborted:true });
      await expect(page.getByRole("article", { name:"Immutable snapshot" })).toHaveCount(0);
      if (change === "workspace") await ws.selectOption("workspace-platform");
      if (change === "session") await login(page, "daniel");
    }
    expect(files).toEqual([]);
  } finally { await loadScenario(page, "healthy"); }
});

test("fences pending capture across source, workspace, session and generation changes", async ({ page }) => {
  test.setTimeout(120000);
  await page.goto("/"); await login(page, "daniel"); await loadScenario(page, "lambda-investigation");
  try {
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const mod: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = mod.installProtectedReadBarriers();
    });
    async function capture(name = "Capture artifact") {
      const sent = page.waitForResponse(r => r.url().endsWith("/artifacts/capture") && r.request().method() === "POST");
      await page.getByRole("button", { name, exact: true }).click();
      const response = await sent;
      const input = apiContract.captureArtifact.body.parse(response.request().postDataJSON());
      const receipt = apiContract.captureArtifact.responses[201].parse(await response.json()).data;
      return { input, receipt };
    }
    async function hold(gate: string) {
      await page.evaluate(id => window.protectedReads.arm("capture", id), gate);
      const result = await capture();
      await page.evaluate(id => window.protectedReads.whenEntered(id), gate);
      await expect(page.getByText("Snapshot saved in Artifacts.")).toHaveCount(0);
      return result;
    }
    async function release(gate: string) {
      await page.evaluate(id => window.protectedReads.release(id, "success"), gate);
      await expect.poll(() => page.evaluate(id => window.protectedReads.state(id), gate)).toMatchObject({ completed: true, aborted: true });
      await expect(page.getByText("Snapshot saved in Artifacts.")).toHaveCount(0);
    }
    async function reopen() {
      await navigate(page, "Executions");
      await page.locator(".clean-list button").filter({ hasText: "succeeded" }).first().click();
      await expect(page.getByRole("button", { name: "Capture artifact" })).toBeVisible();
    }
    async function counts(ids: string[]) {
      const list = apiContract.listArtifacts.responses[200].parse((await request(page, root + "/artifacts")).body).data;
      expect(list.items.map(a => a.id).sort()).toEqual([...ids].sort());
      for (const id of ids) {
        const history = await request(page, root + "/artifacts/" + id + "/versions");
        expect(apiContract.listArtifactVersions.responses[200].parse(history.body).data.map(v => v.version)).toEqual([1]);
      }
    }
    await selectAgent(page, "lambda"); await sendQuestion(page, durationQuestion);
    const timed = await hold("deadline");
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("deadline").aborted)).toBe(true);
    await release("deadline");
    expect(await capture("Retry capture")).toEqual(timed);
    await expect(page.getByText("Snapshot saved in Artifacts.")).toBeVisible();

    const first = await hold("source");
    await sendQuestion(page, "What is the configuration of checkout?");
    await expect(page.getByRole("region", { name: "Execution interaction" }).getByText("What is the configuration of checkout?", { exact: true })).toBeVisible();
    await release("source");
    const second = await hold("workspace");
    expect(second.input.source).not.toEqual(first.input.source);
    await counts([first.receipt.artifactId, second.receipt.artifactId]);
    const workspace = page.getByRole("combobox", { name: "Workspace", exact: true });
    await workspace.selectOption("workspace-cloud");
    await release("workspace");
    await workspace.selectOption("workspace-platform"); await reopen();
    const afterWorkspace = await hold("session");
    expect(afterWorkspace.receipt).toEqual(second.receipt);
    await logout(page); await login(page, "daniel"); await reopen();
    await release("session");
    const afterSession = await hold("generation");
    expect(afterSession.receipt).toEqual(second.receipt);
    await loadScenario(page, "lambda-investigation");
    await counts([]);
    await release("generation");
    await selectAgent(page, "lambda"); await sendQuestion(page, durationQuestion);
    const fresh = await capture();
    expect(fresh.input.generation).toBeGreaterThan(first.input.generation);
    const keys = [timed, first, second, afterWorkspace, afterSession, fresh].map(c => c.input.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    await counts([fresh.receipt.artifactId]);
  } finally { await loadScenario(page, "healthy"); }
});

test("captures actual reports, isolates selected snapshots and withdraws protected evidence", async ({ page }, info) => {
  await page.goto("/"); await login(page, "daniel"); await loadScenario(page, "lambda-investigation");
  try {
    async function capture(question: string) {
      await selectAgent(page, "lambda"); await sendQuestion(page, question);
      await expect(page.locator(".run-result")).toBeVisible();
      const saved = page.waitForResponse(r => r.url().endsWith("/artifacts/capture") && r.request().method() === "POST");
      await page.getByRole("button", { name: "Capture artifact" }).click();
      const response = await saved;
      expect(response.status()).toBe(201);
      return apiContract.captureArtifact.responses[201].parse(await response.json()).data.artifactId;
    }
    const first = await capture(durationQuestion);
    await navigate(page, "Artifacts");
    const second = await capture("What is the configuration of checkout?");
    await navigate(page, "Artifacts");
    const row = (id: string) => page.locator(".clean-list li").filter({ hasText: id.slice(-8) }).getByRole("button");
    await row(first).click(); await page.getByLabel("Artifact version").selectOption("1");
    const snapshot = page.getByRole("article", { name: "Immutable snapshot" });
    await expect(snapshot).toContainText(durationQuestion);
    await expect(snapshot).toContainText("agent-lambda-investigator-v2");
    await expect(snapshot).toContainText(info.project.name === "mock" ? "Browser replay" : "Simulated graph");
    const exact = apiContract.readArtifactVersion.responses[200].parse((await request(page, root + "/artifacts/" + first + "/versions/1")).body).data;
    expect(await downloadReport(page, 1, first)).toMatchObject({ digest:exact.version.digest, content:exact.content, provenance:exact.provenance });
    if (exact.kind === "lambda-investigation" && info.project.name === "simulated") {
      expect(exact.content.charts).toHaveLength(2);
      await expect(snapshot.locator("figure")).toHaveCount(2);
      await expect(snapshot.locator("figure").first()).toContainText(exact.content.charts[0]!.title);
      await snapshot.getByText(/^Knowledge citations \(/u).click();
      await expect(snapshot).toContainText(exact.content.citations[0]!.citation.chunkId);
      if (process.env.AGENTCONTEXT_REPORT_EVIDENCE === "1") await snapshot.screenshot({ path:"../../docs/screenshots/m5.05-investigation.png" });
    }
    const path = process.env.AGENTCONTEXT_ARTIFACT_EVIDENCE === "1" ?
      "../../docs/screenshots/m5.04-" + info.project.name + "-artifact.png" : info.outputPath("artifact.png");
    await page.locator("main").screenshot({ path });
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const mod: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = mod.installProtectedReadBarriers();
      window.protectedReads.arm("artifact", "old");
    });
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("old").entered)).toBe(true);
    const unexpected: string[] = [];
    page.on("download", file => unexpected.push(file.suggestedFilename()));
    await holdExport(page, "old-export");
    await row(second).click();
    await expect(snapshot).toContainText("What is the configuration of checkout?");
    const leaked = await page.evaluateHandle(question => {
      const state = { shown: false };
      new MutationObserver(() => {
        if (document.querySelector('[aria-label="Immutable snapshot"]')?.textContent?.includes(question)) state.shown = true;
      }).observe(document.body, { childList:true, subtree:true });
      return state;
    }, durationQuestion);
    await page.evaluate(() => window.protectedReads.release("old", "success"));
    await releaseExport(page, "old-export");
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("old").completed)).toBe(true);
    expect(await leaked.evaluate(s => s.shown)).toBe(false);
    const deny = await request(page, root + "/resource-grants", { resourceType: "agent", resourceId: "agent-lambda-investigator",
      effect: "deny", actions: ["agent:execute"], subjectType: "user", subjectId: "user-daniel", expiresAt: null });
    expect(deny.status).toBe(201);
    await expect(snapshot).toHaveCount(0);
    expect((await request(page, root + "/artifacts/" + second + "/versions/1")).status).toBe(404);
    await expect(page.getByText("No eligible artifacts.")).toBeVisible();
    expect(unexpected).toEqual([]);
  } finally { await loadScenario(page, "healthy"); }
});
