import { apiContract } from "@agentcontext/contracts";
import { expect, type Page, type APIRequestContext } from "@playwright/test";

export async function navigate(page: Page, name: string) {
  await page.getByRole("navigation").getByRole("button", { name, exact: true }).click();
}
export async function login(page: Page, name: string) {
  await page.getByLabel("Email").fill(name + "@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".profile-menu summary")).toHaveText(name.charAt(0).toUpperCase() + name.slice(1));
}
export async function logout(page: Page) {
  await page.locator(".profile-menu summary").click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
}
export async function loadScenario(page: Page, scenario: "jira-follow-up" | "knowledge-assistant" | "lambda-investigation" | "lambda-task-conversation" | "healthy") {
  await logout(page);
  await login(page, "olivia");
  await navigate(page, "Demo environment");
  await page.getByRole("combobox", { name: "Scenario" }).selectOption(scenario);
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "Load scenario", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await login(page, "daniel");
}
export async function configureKnowledge(page: Page) {
  await navigate(page, "Agent Catalog");
  await page.getByRole("button", { name: "Configure Knowledge Assistant", exact: true }).click();
  await page.getByLabel("Profile name").fill("Reviewed checkout assistant");
  await page
    .getByRole("group", { name: "Knowledge bindings" })
    .getByRole("checkbox", { name: /collection$/ })
    .first()
    .check();
  await page.getByRole("button", { name: "Review configuration" }).click();
  await expect(page.getByRole("heading", { name: "Configuration review" })).toBeVisible();
  await page.getByRole("button", { name: "Save profile version" }).click();
  await expect(page.getByRole("heading", { name: "Reviewed checkout assistant", exact: true })).toBeVisible();
}
export async function configureLambda(page: Page, requireLogs = false) {
  await navigate(page, "Agent Catalog");
  await page.getByRole("button", { name: "Configure Lambda Insights", exact: true }).click();
  await page.getByLabel("Profile name").fill("Checkout latency investigator");
  if (requireLogs) await page.getByRole("checkbox", {name:"lambda-logs@1",exact:true}).check();
  await page.getByLabel("Eligible connector").selectOption({ label: "Synthetic checkout AWS · managed" });
  await page
    .getByRole("group", { name: "AWS resource bindings" })
    .getByRole("checkbox", { name: /checkout.*eu-west-1/ })
    .check();
  await page.getByRole("button", { name: "Review configuration" }).click();
  await page.getByRole("button", { name: "Save profile version" }).click();
  await expect(page.getByRole("heading", { name: "Checkout latency investigator", exact: true })).toBeVisible();
}
export async function managedShare(page: Page) {
  await logout(page);
  await login(page, "olivia");
  await navigate(page, "AWS connectors");
  await page.getByLabel("Connector name").fill("Reviewed AWS share");
  await page.getByLabel("Synthetic account ID").fill("000000000001");
  await page.getByRole("button", { name: "Create synthetic connector" }).click();
  await page.getByRole("button", { name: "Verify connector" }).click();
  await expect(page.getByRole("heading", { name: "Reviewed AWS share · connected" })).toBeVisible();
  await page.getByRole("combobox", { name: "Agent Workspace" }).selectOption("workspace-cloud");
  const row = page.getByRole("group", { name: /checkout.*eu-west-1/i });
  await row.getByRole("checkbox").first().check();
  await page.getByRole("button", { name: "Review share", exact: true }).click();
  await page.getByRole("button", { name: "Save AWS share" }).click();
  await expect(page.getByRole("status")).toContainText("Share active");
  await logout(page);
  await login(page, "daniel");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
  await navigate(page, "AWS connectors");
  const connector = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: "Reviewed AWS share", exact: true }) });
  await expect(connector).toContainText("eu-west-1");
  await expect(connector.locator("p")).toHaveCount(1);
  await logout(page);
  await login(page, "olivia");
  await navigate(page, "AWS connectors");
  await page.getByRole("button", { name: "Reviewed AWS share", exact: true }).click();
  await page.getByRole("combobox", { name: "Agent Workspace" }).selectOption("workspace-cloud");
  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "Revoke AWS share" }).click();
  await expect(page.getByRole("status")).toContainText("Share revoked");
}

export async function personalSkill(page: Page, requireLogs = false) {
  await navigate(page, "Skills");
  await page.getByRole("button", { name: "New skill", exact: true }).click();
  await page.getByLabel("Skill name").fill("Personal latency triage");
  if (requireLogs) await page.getByRole("checkbox",{name:"lambda-logs@1",exact:true}).check();
  await page.getByLabel("Instructions", { exact: true }).fill("Compare initialization at the invoked version.");
  await page.getByRole("button", { name: "Save skill version" }).click();
  await expect(page.getByRole("heading", { name: "Personal latency triage v1" })).toBeVisible();
}

export async function currentControlPin(request: APIRequestContext) {
  const {data} = apiContract.listDemoScenarios.responses[200].parse(await (await request.get("/api/v1/demo/scenarios")).json());
  return {expectedGeneration:data.generation,expectedRevision:data.revision};
}
