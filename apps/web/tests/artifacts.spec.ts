import { expect, test } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { durationQuestion, selectAgent, sendQuestion } from "./execution-journeys";
import { login, loadScenario, navigate } from "./management-journeys";
import { request, root } from "./trigger-journeys";
import type {} from "./protected-read-fixture";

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
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("old").completed)).toBe(true);
    expect(await leaked.evaluate(s => s.shown)).toBe(false);
    const deny = await request(page, root + "/resource-grants", { resourceType: "agent", resourceId: "agent-lambda-investigator",
      effect: "deny", actions: ["agent:execute"], subjectType: "user", subjectId: "user-daniel", expiresAt: null });
    expect(deny.status).toBe(201);
    await expect(snapshot).toHaveCount(0);
    expect((await request(page, root + "/artifacts/" + second + "/versions/1")).status).toBe(404);
    await expect(page.getByText("No eligible artifacts.")).toBeVisible();
  } finally { await loadScenario(page, "healthy"); }
});
