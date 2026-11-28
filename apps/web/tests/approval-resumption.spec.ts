import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { login, logout, loadScenario, navigate } from "./management-journeys";
import { durationQuestion, selectAgent, sendQuestion } from "./execution-journeys";
import { waitForAppReady } from "./readiness";

async function setup(page: Page, info: TestInfo) {
  test.skip(info.project.name !== "simulated", "Native interrupts run in the simulated Fastify worker.");
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
  await loadScenario(page, "lambda-investigation");
  const cookies = await page.context().cookies(), csrf = cookies.find(c => c.name === "agentcontext_csrf");
  if (!csrf) throw new Error("Expected an authenticated management session");
  const headers = { "x-csrf-token": csrf.value };
  const root = "/api/v1/workspaces/workspace-platform";
  expect((await page.request.post(root + "/members", { headers, data: { email: "maya@example.test", role: "owner" } })).status()).toBe(201);
  expect((await page.request.post(root + "/tool-policies", { headers, data: {
    name: "Review inventory for this investigation", status: "active", expiresAt: null,
    agentProfileId: "agent-lambda-investigator", subject: { kind: "members" }, scope: { kind: "any" },
    tool: { kind: "exact", id: "lambda-list", version: 2 }, effect: "approval-required"
  } })).status()).toBe(201);
  await selectAgent(page, "lambda");
  await sendQuestion(page, durationQuestion);
  await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
}
async function review(page: Page) {
  await navigate(page, "Executions");
  await page.getByRole("button", { name: "Review an operation" }).click();
  const select = page.getByLabel("Approval request");
  await expect(select.locator("option")).toHaveCount(2);
  await select.selectOption({ index: 1 });
  await expect(page.getByRole("heading", { name: "lambda-list@2" })).toBeVisible();
}
async function capture(page: Page, info: TestInfo, name: string, selector: string) {
  const path = info.outputPath(name + ".png");
  await page.locator(selector).screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}
test("a delayed approval preview cannot cross a workspace switch", async ({ page }, info) => {
  await setup(page, info);
  let entered!: () => void, release!: () => void, finished!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { finished = resolve; });
  try {
    await navigate(page, "Executions");
    await page.getByRole("button", { name: "Review an operation" }).click();
    const select = page.getByLabel("Approval request");
    await expect(select.locator("option")).toHaveCount(2);
    await page.route("**/workspace-platform/approvals/*", async route => {
      const response = await route.fetch();
      try { entered(); await gate; await route.fulfill({ response }); }
      finally { finished(); }
    });
    await select.selectOption({ index: 1 }); await held;
    await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
    release(); await done;
    await expect(page.getByRole("heading", { name: "lambda-list@2" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Approve operation" })).toHaveCount(0);
  } finally { release(); await loadScenario(page, "healthy"); }
});

for (const decision of ["approve", "deny", "cancel"] as const) test("native waiting execution · " + decision, async ({ page, browser, baseURL }, info) => {
  await setup(page, info);
  try {
    if (decision === "cancel") {
      await page.getByRole("button", { name: "Request cancellation" }).click();
      await expect(page.getByRole("status").filter({ hasText: /cancelled/ })).toBeVisible();
      await expect(page.locator(".run-result")).toHaveCount(0);
      return;
    }
    await page.getByRole("button", { name: "Disconnect progress" }).click();
    await page.getByRole("button", { name: "Reconnect progress" }).click();
    await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
    await capture(page, info, "waiting-human", '[aria-label="Execution interaction"]');
    await review(page);
    await expect(page.getByText("An independent reviewer must decide this request.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve operation" })).toHaveCount(0);
    const history = page.locator(".clean-list button").filter({ hasText: "waiting-human" });
    await history.click();
    await page.getByText(/Execution trace \(/).click();
    const trace = page.locator("details[open]");
    const identity = (await trace.locator("p").first().textContent())!.split(" · ")[0]!;
    const context = await browser.newContext(baseURL ? { baseURL } : {});
    try {
      const other = await context.newPage();
      await other.goto("/");
      await login(other, "maya");
      await review(other);
      await capture(other, info, "eligible-review", '[aria-label="Operation review"]');
      const saved = other.waitForResponse(response => response.url().endsWith("/resolve") && response.request().method() === "POST");
      await other.getByRole("button", { name: decision === "approve" ? "Approve operation" : "Deny for insufficient evidence" }).click();
      expect((await saved).status()).toBe(200);
    } finally { await context.close(); }
    if (decision === "deny") {
      await expect(page.getByRole("alert").filter({ hasText: "APPROVAL_DENIED" })).toBeVisible();
      await expect(page.locator(".run-result")).toHaveCount(0);
    } else {
      await expect(page.locator(".run-result")).toContainText("Milliseconds");
      await expect(trace).toContainText("approval-consumed");
      await expect(trace).toContainText(identity);
      await capture(page, info, "resumed-investigation", ".run-result");
      await navigate(page, "My Agents");
      await navigate(page, "Executions");
      await page.locator(".clean-list button").filter({ hasText: "succeeded" }).first().click();
      await expect(page.getByText(durationQuestion, { exact: true })).toBeVisible();
      await page.getByText(/Execution trace \(/).click();
      await expect(page.locator("details[open]")).toContainText(identity);
    }
    await logout(page);
    await login(page, "jordan");
    await navigate(page, "Executions");
    await page.getByRole("button", { name: "Review an operation" }).click();
    await expect(page.getByText("No visible approvals.")).toBeVisible();
  } finally { await loadScenario(page, "healthy"); }
});
