import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { login, logout, loadScenario, navigate } from "./management-journeys";
import { durationQuestion, sendQuestion } from "./execution-journeys";
import { waitForAppReady } from "./readiness";

const title = "Atlas operating notes";
const prompt = "Which service handles Atlas order processing?";
const checkout = "workspace-checkout";

async function signInAs(page: Page, user: string) {
  await logout(page);
  await login(page, user);
}
async function chooseWorkspace(page: Page, id: string) {
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption(id);
}
async function capture(page: Page, info: TestInfo, name: string, locator = page.locator("main")) {
  const path = info.outputPath(name + ".png");
  await locator.screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}
async function publishProfile(page: Page, profile: string) {
  await page.getByRole("button", { name: "Review configuration" }).click();
  await page.getByRole("button", { name: "Save profile version" }).click();
  await expect(page.getByRole("heading", { name: profile, exact: true })).toBeVisible();
  await navigate(page, "My Agents");
  await page.getByLabel("Agent profile").selectOption({ label: profile + " · active" });
  await expect(page.getByText("Ready to execute", { exact: true })).toBeVisible();
}
async function reopen(page: Page, question: string) {
  await navigate(page, "Executions");
  await page.locator(".clean-list button").filter({ hasText: "succeeded" }).first().click();
  await expect(page.getByText(question, { exact: true })).toBeVisible();
  await page.locator("summary").filter({ hasText: "Execution trace" }).click();
  await expect(page.locator("details[open] ol")).toContainText("tool-succeeded");
}

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "These journeys require collected graph evidence.");
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
});

test.afterEach(async ({ page }, info) => {
  if (info.project.name === "simulated") await loadScenario(page, "healthy");
});

test("new reviewed Markdown supplies the exact citation of a newly configured Knowledge Assistant", async ({
  page
}, info) => {
  await loadScenario(page, "knowledge-assistant");
  await signInAs(page, "sam");
  await chooseWorkspace(page, checkout);
  await navigate(page, "Collections");
  await page.getByRole("button", { name: "Checkout Architecture (active)", exact: true }).first().click();
  await page.getByLabel("Import Markdown files").setInputFiles({
    name: title + ".md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Atlas operations\n\nMercury handles Atlas order processing.")
  });
  await page.getByRole("button", { name: title + " (draft)", exact: true }).click();
  await page.getByRole("button", { name: "Submit current revision for review" }).click();
  await expect(page.getByText(/awaiting-review · author user-sam/)).toBeVisible();
  await signInAs(page, "maya");
  await chooseWorkspace(page, checkout);
  await navigate(page, "Collections");
  await page.getByRole("button", { name: new RegExp(title + " — awaiting-review") }).click();
  await page.getByRole("button", { name: "Approve revision" }).click();
  await page.getByRole("button", { name: "Publish revision" }).click();
  await expect(page.getByRole("button", { name: "Archive publication" })).toBeEnabled();
  await signInAs(page, "daniel");
  await chooseWorkspace(page, "workspace-platform");
  await navigate(page, "Agent Catalog");
  await page.getByRole("button", { name: "Configure Knowledge Assistant", exact: true }).click();
  const profile = "Atlas knowledge assistant";
  await page.getByLabel("Profile name").fill(profile);
  await page
    .getByRole("group", { name: "Knowledge bindings" })
    .getByRole("checkbox", { name: new RegExp(title + ".*document") })
    .check();
  await publishProfile(page, profile);
  await sendQuestion(page, prompt);
  const result = page.locator(".run-result");
  await expect(result).toContainText("Mercury handles Atlas order processing.");
  await result.getByRole("button", { name: "Inspect citation" }).first().click();
  const citation = result.getByRole("region", { name: "Exact citation" });
  await expect(citation).toContainText("Mercury handles Atlas order processing.");
  await expect(citation).toContainText("Chunk");
  await capture(page, info, "atlas-citation", result);
  await reopen(page, prompt);
  await expect(result).toContainText("Mercury handles Atlas order processing.");
});

test("a newly verified Managed share supplies actual Lambda metrics to a newly configured investigator", async ({
  page
}, info) => {
  await loadScenario(page, "lambda-investigation");
  await signInAs(page, "olivia");
  await navigate(page, "AWS connectors");
  const name = "M3 acceptance account";
  await page.getByLabel("Connector name").fill(name);
  await page.getByLabel("Synthetic account ID").fill("000000000001");
  await page.getByRole("button", { name: "Create synthetic connector" }).click();
  await page.getByRole("button", { name: "Verify connector" }).click();
  await expect(page.getByRole("heading", { name: name + " · connected" })).toBeVisible();
  await page.getByText("Regional capability probes", { exact: true }).click();
  await expect(page.getByText(/eu-west-1 · cloudwatch:metrics · verified/)).toBeVisible();
  await page.getByRole("combobox", { name: "Agent Workspace" }).selectOption("workspace-platform");
  const row = page.getByRole("group", { name: "checkout · eu-west-1", exact: true });
  for (const capability of await row.getByRole("checkbox").all()) await capability.check();
  await page.getByRole("button", { name: "Review share", exact: true }).click();
  await page.getByRole("button", { name: "Save AWS share" }).click();
  await expect(page.getByRole("status")).toContainText("Share active");
  await signInAs(page, "daniel");
  await navigate(page, "Agent Catalog");
  await page.getByRole("button", { name: "Configure Lambda Insights", exact: true }).click();
  const profile = "Managed checkout investigation";
  await page.getByLabel("Profile name").fill(profile);
  await page.getByLabel("Eligible connector").selectOption({ label: name + " · managed" });
  const rows = page.getByRole("group", { name: "AWS resource bindings" }).getByRole("checkbox");
  await expect(rows).toHaveCount(1);
  await rows.check();
  await publishProfile(page, profile);
  await sendQuestion(page, durationQuestion);
  const result = page.locator(".run-result"),
    chart = result.locator("figure").first();
  await expect(chart.getByRole("img")).toBeVisible();
  await expect(chart).toContainText("Milliseconds");
  await chart.locator("summary").click();
  await expect(chart.getByRole("columnheader", { name: /utc bucket/i })).toBeVisible();
  await capture(page, info, "managed-checkout-chart", chart);
  await reopen(page, durationQuestion);
  await expect(result.locator("figure").first()).toContainText("eu-west-1");
});
