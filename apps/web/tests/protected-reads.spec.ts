import { currentControlPin } from "./management-journeys";
import { expect, test, type Page } from "@playwright/test";
import { login, logout, loadScenario } from "./management-journeys";
import { selectAgent, sendQuestion, knowledgeQuestion } from "./execution-journeys";
import { waitForAppReady } from "./readiness";
import type {} from "./protected-read-fixture";

const arm = (p: Page, op: "trace" | "question" | "result", id: string) =>
  p.evaluate(([op, id]) => window.protectedReads.arm(op as "trace" | "question" | "result", id!), [op, id]);
const entered = (p: Page, id: string) =>
  expect.poll(() => p.evaluate((id) => window.protectedReads.state(id).entered, id)).toBe(true);
const release = async (p: Page, id: string, outcome: "success" | "network" | "denied") => {
  await p.evaluate(
    ([id, outcome]) => window.protectedReads.release(id!, outcome as "success" | "network" | "denied"),
    [id, outcome]
  );
  await expect.poll(() => p.evaluate((id) => window.protectedReads.state(id).completed, id)).toBe(true);
};
const focus = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event("focus")));
const inspect = (p: Page) => p.getByRole("button", { name: "Inspect citation" }).first().click();
test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "The compiled knowledge graph supplies protected citation evidence.");
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
  await loadScenario(page, "knowledge-assistant");
  await selectAgent(page, "knowledge");
  await sendQuestion(page, knowledgeQuestion);
  await expect(page.locator(".run-result")).toBeVisible();
  await page.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const module: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = module.installProtectedReadBarriers();
  });
});
test.afterEach(async ({ page }, info) => {
  if (info.project.name === "simulated") {
    if (await page.getByRole("heading", { name: "Welcome back" }).isVisible()) await login(page, "daniel");
    await loadScenario(page, "healthy");
  }
});
test("changing the dataset fences a delayed evaluation score", async ({ page }) => {
  await page.evaluate(async () => {
    const base = "/api/v1/workspaces/workspace-platform";
    const runs = await (await fetch(base + "/agent-executions")).json();
    const csrf = document.cookie.split("; ").find(c => c.startsWith("agentcontext_csrf="))!.split("=")[1]!;
    const response = await fetch(base + "/agent-evaluations/datasets", { method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ name: "Protected regression", description: "", cases: [{ id: "answer", name: "Answer",
        referenceExecutionId: runs.data.runs[0].id, referenceAnswer: null, assertions: [
          { id: "quality", required: false, rule: { kind: "quality", metric: "faithfulness", rubric: { id: "reviewed-demo", version: 1 } } }
        ], harmonicMetrics: ["quality"] }] }) });
    if (response.status !== 201) throw Error("Case creation failed");
  });
  await page.getByText("Evaluate this execution", { exact: true }).click();
  await page.getByLabel("Evaluation dataset").selectOption({ label: "Protected regression" });
  await page.getByLabel("Dataset version").selectOption("1");
  await page.getByLabel("Evaluation case").selectOption("answer");
  await page.getByRole("button", { name: "Evaluate recorded execution" }).click();
  const result = page.getByRole("region", { name: "Agent evaluation result" });
  await expect(result).toContainText("Simulated scripted judge · 0.9");
  await page.evaluate(() => window.protectedReads.arm("evaluation", "delayed-score"));
  await focus(page);
  await entered(page, "delayed-score");
  await page.getByLabel("Evaluation dataset").selectOption("");
  await expect(result).toHaveCount(0);
  await release(page, "delayed-score", "success");
  expect(await page.evaluate(() => window.protectedReads.state("delayed-score").aborted)).toBe(true);
  await expect(result).toHaveCount(0);
});
test("a failed refresh fences a delayed citation and a fresh authorised read restores the answer", async ({ page }) => {
  await arm(page, "result", "refresh");
  await focus(page);
  await entered(page, "refresh");
  const before = await page.evaluate(() => window.protectedReads.calls.question);
  await page.evaluate(() => {
    for (let i = 0; i < 8; i++) window.dispatchEvent(new Event("focus"));
  });
  expect(await page.evaluate(() => window.protectedReads.calls.question)).toBe(before);
  await arm(page, "result", "citation");
  await inspect(page);
  await entered(page, "citation");
  await arm(page, "question", "recovery");
  await release(page, "refresh", "network");
  await expect(page.locator(".run-result")).toHaveCount(0);
  expect(await page.evaluate(() => window.protectedReads.state("citation").aborted)).toBe(true);
  await release(page, "citation", "success");
  await expect(page.getByRole("region", { name: "Exact citation" })).toHaveCount(0);
  await expect(
    page.locator("section[aria-label='Execution interaction']").getByText(knowledgeQuestion, { exact: true })
  ).toHaveCount(0);
  await focus(page);
  await entered(page, "recovery");
  await release(page, "recovery", "success");
  await expect(page.locator(".run-result")).toBeVisible();
  await inspect(page);
  await expect(page.getByRole("region", { name: "Exact citation" })).toContainText("Chunk");
});
test("a denied citation fences a previously authorised result and clears the whole interaction", async ({ page }) => {
  await arm(page, "result", "refresh");
  await focus(page);
  await entered(page, "refresh");
  await arm(page, "result", "citation");
  await inspect(page);
  await entered(page, "citation");
  await release(page, "citation", "denied");
  await expect(page.getByRole("button", { name: "Check access" })).toBeVisible();
  expect(await page.evaluate(() => window.protectedReads.state("refresh").aborted)).toBe(true);
  await release(page, "refresh", "success");
  await expect(page.locator(".run-result")).toHaveCount(0);
  await expect(
    page.locator("section[aria-label='Execution interaction']").getByText(knowledgeQuestion, { exact: true })
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Check access" }).click();
  await expect(page.locator(".run-result")).toBeVisible();
});
test("loss of access between original question and result withholds both", async ({ page }) => {
  await arm(page, "question", "input");
  await focus(page);
  await entered(page, "input");
  const status = await page.evaluate(async () => {
    const csrf = document.cookie
      .split("; ")
      .find((c) => c.startsWith("agentcontext_csrf="))!
      .split("=")[1]!;
    return (
      await fetch("/api/v1/workspaces/workspace-platform/resource-grants", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({
          resourceId: "agent-knowledge-assistant",
          resourceType: "agent",
          subjectType: "user",
          subjectId: "user-daniel",
          effect: "deny",
          actions: ["agent:execute"],
          expiresAt: null
        })
      })
    ).status;
  });
  expect(status).toBe(201);
  await release(page, "input", "success");
  await expect(page.getByRole("button", { name: "Check access" })).toBeVisible();
  await expect(page.locator(".run-result")).toHaveCount(0);
  await expect(
    page.locator("section[aria-label='Execution interaction']").getByText(knowledgeQuestion, { exact: true })
  ).toHaveCount(0);
});
for (const switchTo of ["workspace", "identity", "reset"] as const) {
  test("ignores delayed protected content after " + switchTo + " switch", async ({ page, request }) => {
    await arm(page, "result", "old");
    if (switchTo === "identity") await inspect(page);
    else await focus(page);
    await entered(page, "old");
    if (switchTo === "workspace")
      await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
    else if (switchTo === "identity") {
      await logout(page);
      await login(page, "jordan");
    } else {
      const signedIn = await request.post("/api/v1/auth/login", {
        data: { email: "olivia@example.test", password: "Synthetic-demo-password-2026!" }
      });
      expect(signedIn.status()).toBe(200);
      const csrf = (await request.storageState()).cookies.find((c) => c.name === "agentcontext_csrf")!.value;
      expect(
        (
          await request.post("/api/v1/demo/scenarios/knowledge-assistant/load", {
            data: await currentControlPin(request),
            headers: { "x-csrf-token": csrf }
          })
        ).status()
      ).toBe(204);
      const signedOut = page.getByRole("heading", { name: "Welcome back" });
      // A background read may already have detected the new generation and removed the citation.
      await expect(async () => {
        if (!await signedOut.isVisible()) {
          await page.getByRole("button", { name: "Inspect citation" }).first().click({ timeout: 1000 });
        }
        await expect(signedOut).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 10000 });
    }
    expect(await page.evaluate(() => window.protectedReads.state("old").aborted)).toBe(true);
    await release(page, "old", "success");
    await expect(page.locator(".run-result")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Exact citation" })).toHaveCount(0);
    await expect(
      page.locator("section[aria-label='Execution interaction']").getByText(knowledgeQuestion, { exact: true })
    ).toHaveCount(0);
  });
}

test("a delayed trace cannot restore observations after protected access is lost", async ({ page }) => {
  await arm(page, "trace", "trace-read");
  await page.getByText(/Execution trace \(/).click();
  await entered(page, "trace-read");
  await arm(page, "question", "revoked");
  await focus(page);
  await entered(page, "revoked");
  await release(page, "revoked", "denied");
  await expect(page.getByText("Access unavailable. Protected execution content has been cleared.")).toBeVisible();
  await release(page, "trace-read", "success");
  await expect(page.getByLabel("Correlated observations")).toHaveCount(0);
});
