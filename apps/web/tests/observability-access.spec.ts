import { currentControlPin } from "./management-journeys";
import { expect, test } from "@playwright/test";
import { loadScenario, login, logout } from "./management-journeys";
import { durationQuestion, selectAgent, sendQuestion } from "./execution-journeys";
import type {} from "./protected-read-fixture";

for (const change of ["deadline", "selection", "workspace", "identity", "generation"] as const)
  test("Trace Explorer fences a validated response across " + change, async ({ page, request }, info) => {
    test.skip(info.project.name !== "simulated", "Holds real native trace responses.");
    await page.goto("/");
    await login(page, "daniel");
    await loadScenario(page, "lambda-investigation");
    try {
      await selectAgent(page, "lambda");
      await sendQuestion(page, durationQuestion);
      await expect(page.locator(".run-result")).toBeVisible();
      await page.evaluate(async () => {
        const path = "/tests/protected-read-fixture.ts";
        const module: typeof import("./protected-read-fixture") = await import(path);
        window.protectedReads = module.installProtectedReadBarriers();
      });
      await page.getByRole("button", { name: "Open execution in Trace Explorer" }).click();
      const heading = page.getByRole("heading", { name: "Execution timeline" });
      await expect(heading).toBeVisible();
      await page.evaluate(() => window.protectedReads.arm("trace", "old"));
      await page.getByRole("button", { name: "Refresh trace" }).click();
      await expect.poll(() => page.evaluate(() => window.protectedReads.state("old").entered)).toBe(true);
      let grant = "";
      const csrf = (await page.context().cookies()).find((c) => c.name === "agentcontext_csrf")!.value,
        headers = { "x-csrf-token": csrf };
      const base = "/api/v1/workspaces/workspace-platform";
      if (change === "deadline") {
        const denied = await page.request.post(base + "/resource-grants", {
          headers,
          data: {
            subjectType: "user",
            subjectId: "user-daniel",
            resourceType: "tool",
            resourceId: "lambda-list",
            actions: ["tool:read", "tool:execute"],
            effect: "deny",
            expiresAt: null
          }
        });
        expect(denied.status()).toBe(201);
        grant = (await denied.json()).data.id;
        const executionId = await page.getByLabel("Execution", { exact: true }).inputValue();
        const trace = await page.request.get(base + "/agent-executions/" + executionId + "/trace");
        expect(trace.status()).toBe(404);
        await expect.poll(() => page.evaluate(() => window.protectedReads.state("old").aborted)).toBe(true);
        await expect(page.getByText(/Original execution · succeeded/)).toBeVisible();
      }
      if (change === "selection") await page.getByLabel("Execution", { exact: true }).selectOption("");
      if (change === "workspace")
        await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
      if (change === "identity") {
        await logout(page);
        await login(page, "jordan");
      }
      if (change === "generation") {
        const signed = await request.post("/api/v1/auth/login", {
          data: { email: "olivia@example.test", password: "Synthetic-demo-password-2026!" }
        });
        expect(signed.status()).toBe(200);
        const token = (await request.storageState()).cookies.find((c) => c.name === "agentcontext_csrf")!.value;
        expect(
          (
            await request.post("/api/v1/demo/scenarios/healthy/load", {
              headers: { "x-csrf-token": token },
              data: await currentControlPin(request)
            })
          ).status()
        ).toBe(204);
        await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      }
      await expect(heading).toHaveCount(0);
      const flashed = await page.evaluateHandle(() => {
        const state = { shown: false };
        new MutationObserver(() => {
          if (document.querySelector('[aria-label^="Inspect observation "]')) state.shown = true;
        }).observe(document.body, { childList: true, subtree: true });
        return state;
      });
      expect(await page.evaluate(() => window.protectedReads.state("old").aborted)).toBe(true);
      await page.evaluate(() => window.protectedReads.release("old", "success"));
      await expect.poll(() => page.evaluate(() => window.protectedReads.state("old").completed)).toBe(true);
      await expect(heading).toHaveCount(0);
      expect(await flashed.evaluate((s) => s.shown)).toBe(false);
      if (change === "deadline") {
        expect((await page.request.delete(base + "/resource-grants/" + grant, { headers })).status()).toBe(204);
        await expect(heading).toBeVisible();
      }
    } finally {
      if (await page.getByRole("heading", { name: "Welcome back" }).isVisible()) await login(page, "daniel");
      await loadScenario(page, "healthy");
    }
  });
