import { expect, test, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { loadScenario, login, navigate } from "./management-journeys";
import { selectAgent, sendQuestion, knowledgeQuestion } from "./execution-journeys";

const root = "/api/v1/workspaces/workspace-platform";
async function knowledgeRun(page: Page) {
  await selectAgent(page, "knowledge");
  const started = page.waitForResponse(
    (r) => r.url().includes("/agent-executions") && r.request().method() === "POST" && r.status() === 202
  );
  await sendQuestion(page, knowledgeQuestion);
  const id = (await (await started).json()).data.id as string;
  await expect
    .poll(async () => {
      const response = await page.request.get(root + "/agent-executions");
      const row = apiContract.listAgentRuns.responses[200]
        .parse(await response.json())
        .data.runs.find((r) => r.id === id);
      return row && ["succeeded", "failed", "cancelled"].includes(row.status);
    })
    .toBe(true);
  return id;
}
async function publishConstrainedProfile(page: Page) {
  const profileId = "agent-knowledge-assistant";
  const response = await page.request.get(root + "/agents/" + profileId + "/configuration");
  const d = apiContract.getProfileConfiguration.responses[200].parse(await response.json()).data;
  const pinned = d.versions.find((v) => v.id === d.profile.currentVersionId)!.configuration!;
  const { id, version: _version, agentProfileId: _profile, createdAt: _createdAt, createdBy: _createdBy, ...composition } = pinned;
  const csrf = (await page.context().cookies()).find((c) => c.name === "agentcontext_csrf")!.value;
  const saved = await page.request.post(root + "/agent-profiles", {
    headers: { "x-csrf-token": csrf },
    data: {
      profileId,
      expectedRevision: d.revision,
      expectedVersionId: id,
      name: d.profile.name,
      description: d.profile.description,
      composition: {
        ...composition,
        modelConfiguration: { ...composition.modelConfiguration, maxOutputTokens: 500 },
        executionLimits: { ...composition.executionLimits, maxToolInvocations: 1, maxCostUsdMicros: 1 }
      }
    }
  });
  expect(saved.status()).toBe(200);
}
test("authors and versions an independent golden case and evaluates its native executions", async ({
  page,
  request
}, info) => {
  test.skip(info.project.name !== "simulated", "Uses native graph executions and real evaluation records.");
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "knowledge-assistant");
  try {
    const baseline = await knowledgeRun(page);
    await publishConstrainedProfile(page);
    const candidate = await knowledgeRun(page);
    await navigate(page, "Agent Evals");
    await page.getByRole("button", { name: "Create dataset", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Dataset name").fill("Checkout ownership");
    await dialog.getByLabel("Case name").fill("Order processing");
    await dialog.getByLabel("Input-anchor execution").selectOption(candidate);
    await dialog.getByLabel("Golden answer origin").selectOption("reviewer-authored");
    await dialog
      .getByLabel("Golden answer", { exact: true })
      .fill("The Order Worker handles checkout order processing.");
    await dialog.getByLabel("Search pinned knowledge scopes").fill("checkout order processing");
    await dialog.getByRole("button", { name: "Search published sources" }).click();
    const citation = page.waitForResponse((r) => r.url().endsWith("/citation") && r.status() === 200);
    await dialog.getByRole("button", { name: "Select source" }).first().click();
    const pointer = apiContract.getCitation.responses[200].parse(await (await citation).json()).data;
    expect(
      (
        await request.post("/api/v1/auth/login", {
          data: { email: "maya@example.test", password: "Synthetic-demo-password-2026!" }
        })
      ).status()
    ).toBe(200);
    const managerToken = (await request.storageState()).cookies.find((c) => c.name === "agentcontext_csrf")!.value;
    const managerHeaders = { "x-csrf-token": managerToken },
      grantPath = "/api/v1/workspaces/" + pointer.workspaceId + "/resource-grants";
    async function withdrawSource() {
      const response = await request.post(grantPath, {
        headers: managerHeaders,
        data: {
          subjectType: "user",
          subjectId: "user-daniel",
          resourceId: pointer.documentId,
          resourceType: "knowledge-document",
          effect: "deny",
          actions: ["knowledge:read"],
          expiresAt: null
        }
      });
      expect(response.status()).toBe(201);
      return (await response.json()).data.id as string;
    }
    async function restoreSource(grant: string) {
      expect((await request.delete(grantPath + "/" + grant, { headers: managerHeaders })).status()).toBe(204);
    }
    const grant = await withdrawSource();
    await expect(dialog.getByText(/An expected source is unavailable/)).toBeVisible();
    await expect(dialog.getByLabel("Expected sources")).toHaveCount(0);
    await expect(dialog.getByLabel("Dataset name")).toHaveValue("Checkout ownership");
    await restoreSource(grant);
    await expect(dialog.getByRole("button", { name: "Save immutable version" })).toBeDisabled();
    await dialog.getByLabel("Input-anchor execution").selectOption(candidate);
    await dialog.getByLabel("Search pinned knowledge scopes").fill("checkout order processing");
    await dialog.getByRole("button", { name: "Search published sources" }).click();
    await dialog.getByRole("button", { name: "Select source" }).first().click();
    await expect(dialog.getByLabel("Expected sources")).toContainText("workspace-checkout");
    await dialog.getByRole("button", { name: "Add assertion" }).click();
    const quality = dialog.getByLabel("Assertion type").last();
    await quality.selectOption("quality");
    await dialog.getByLabel("Include in harmonic mean").check();
    await dialog.getByRole("button", { name: "Add assertion" }).click();
    await dialog.getByLabel("Assertion type").last().selectOption("terminal");
    await dialog.getByRole("button", { name: "Add assertion" }).click();
    await dialog.getByLabel("Assertion type").last().selectOption("observation");
    await dialog.getByLabel("Observed event").selectOption("model-replay");
    await dialog.getByLabel("Required assertion").last().uncheck();
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 1440, height: 1536 });
    await dialog.evaluate((el) => (el.scrollTop = 0));
    await dialog.screenshot({ path: info.outputPath("m4.09b-dataset.png") });
    if (viewport) await page.setViewportSize(viewport);
    await dialog.getByRole("button", { name: "Save immutable version" }).click();
    const row = page.getByRole("row").filter({ hasText: "Checkout ownership" });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Create new version" }).click();
    await dialog.getByLabel("Description").fill("Second independent review");
    await dialog.getByRole("button", { name: "Save immutable version" }).click();
    await expect(dialog).toHaveCount(0);
    const versions = page.getByLabel("Immutable version");
    await versions.selectOption("2");
    await expect(page.getByText("Second independent review", { exact: true })).toBeVisible();
    await versions.selectOption("1");
    await expect(page.getByText("Second independent review", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Evaluate execution", exact: true }).click();
    let dispatches = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/agent-executions")) dispatches++;
    });
    for (const id of [baseline, candidate]) {
      await page.getByLabel("Terminal execution").selectOption(id);
      await page.getByLabel("Evaluation dataset").selectOption({ label: "Checkout ownership" });
      await page.getByLabel("Dataset version").selectOption("1");
      await page.getByLabel("Evaluation case").selectOption({ label: "Order processing" });
      await page.getByRole("button", { name: "Evaluate recorded execution" }).click();
      await expect(page.getByRole("region", { name: "Agent evaluation result" })).toBeVisible();
    }
    await page.getByRole("button", { name: "Results and comparison", exact: true }).click();
    const history = apiContract.listAgentEvaluations.responses[200].parse(
      await (await page.request.get(root + "/agent-evaluations/runs")).json()
    ).data;
    const a = history.find((r) => r.executionId === baseline)!,
      b = history.find((r) => r.executionId === candidate)!;
    expect(a.window.profile.version).not.toBe(b.window.profile.version);
    expect(b.window.status).toBe("failed");
    const picker = page.getByLabel("Candidate evaluation", { exact: true });
    await picker.selectOption(a.id);
    const result = page.getByRole("region", { name: "Agent evaluation result" });
    await expect(result).toContainText("Simulated scripted judge · 0.9");
    await expect(result).toContainText("indeterminate");
    await result.screenshot({ path: info.outputPath("m4.09b-result.png") });
    await picker.selectOption(b.id);
    await expect(result).toContainText("Required assertions · fail");
    await expect(result).toContainText("Harmonic mean · unavailable");
    await result.screenshot({ path: info.outputPath("m4.09b-missing.png") });
    await page.getByLabel("Baseline evaluation", { exact: true }).selectOption(a.id);
    const comparison = page.getByRole("region", { name: "Evaluation comparison" });
    await expect(comparison).toContainText("Incompatible · repeatability · configuration");
    await page.getByLabel("Comparison mode", { exact: true }).selectOption("candidate");
    await expect(comparison).toContainText("Compatible · candidate");
    await expect(comparison).toContainText("pass-to-fail");
    await expect(comparison).toContainText("metric-unavailable");
    await comparison.screenshot({ path: info.outputPath("m4.09b-comparison.png") });
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const module: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = module.installProtectedReadBarriers();
      window.protectedReads.arm("comparison", "old-mode");
    });
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("old-mode").entered)).toBe(true);
    await page.getByLabel("Comparison mode", { exact: true }).selectOption("repeatability");
    await expect(comparison).toContainText("Incompatible · repeatability");
    await page.evaluate(() => window.protectedReads.release("old-mode", "success"));
    await expect(comparison).not.toContainText("pass-to-fail");
    const revoked = await withdrawSource();
    await expect(result).toHaveCount(0);
    await expect(comparison).toHaveCount(0);
    await restoreSource(revoked);
    await expect(picker).toHaveValue("");
    await picker.selectOption(a.id);
    await expect(result).toContainText("Simulated scripted judge · 0.9");
    expect(dispatches).toBe(0);
    await page.getByRole("button", { name: "Golden datasets", exact: true }).click();
    await row.getByRole("button", { name: "Create new version" }).click();
    await dialog.getByLabel("Description").fill("Unsaved version edit");
    const catalogRoute = "**" + apiContract.getAgentCatalog.path.replace(":id", "workspace-platform");
    await page.route(catalogRoute, (route) => route.abort("failed"));
    await expect(dialog.getByLabel("Input-anchor execution")).toHaveCount(0);
    await page.unroute(catalogRoute);
    await expect(dialog.getByLabel("Description")).toHaveValue("Unsaved version edit");
    const datasets = await page.request.get(root + "/agent-evaluations/datasets");
    const latest = apiContract.listAgentDatasets.responses[200].parse(await datasets.json()).data[0]!;
    const csrf = (await page.context().cookies()).find((c) => c.name === "agentcontext_csrf")!.value;
    const winning = await page.request.post(root + "/agent-evaluations/datasets/" + latest.id + "/versions", {
      headers: { "x-csrf-token": csrf },
      data: {
        expectedVersion: latest.version,
        name: latest.name,
        description: "Concurrently reviewed version",
        cases: latest.cases
      }
    });
    expect(winning.status()).toBe(201);
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText("Review the current version");
  } finally {
    if (await page.getByRole("dialog").isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page, "healthy");
  }
});
