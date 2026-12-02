import { expect, test } from "@playwright/test";
import { loadScenario, login, navigate } from "./management-journeys";
import { readTimeline } from "./trace-journeys";

test("the explorer keeps the original unknown Jira outcome beside later operational confirmation", async ({
  page,
  browser,
  request,
  baseURL
}, info) => {
  test.skip(info.project.name !== "simulated", "Requires the native Jira reconciliation fixture.");
  const headers = { "x-e2e-shutdown-token": process.env.AGENTCONTEXT_E2E_SHUTDOWN_TOKEN! };
  const control = `http://127.0.0.1:${Number(process.env.AGENTCONTEXT_E2E_API_PORT ?? 3001)}/__e2e/jira-reply/`;
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "jira-follow-up");
  const context = await browser.newContext(baseURL ? { baseURL } : {});
  try {
    await navigate(page, "My Agents");
    await page.getByLabel("Agent profile").selectOption("agent-checkout-follow-up");
    await page.getByRole("button", { name: "Propose checkout Task" }).click();
    await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
    const reviewer = await context.newPage();
    await reviewer.goto("/");
    await login(reviewer, "maya");
    await navigate(reviewer, "Approval Inbox");
    await reviewer.getByRole("button", { name: /^g\d+-approval-/ }).click();
    await reviewer.getByRole("button", { name: "Approve operation" }).click();
    expect((await request.post(control + "lose-next", { headers })).status()).toBe(204);
    await reviewer.getByRole("button", { name: "Confirm this operation" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "TOOL_OUTCOME_UNKNOWN" })).toBeVisible();
    await page.getByRole("button", { name: "Open execution in Trace Explorer" }).click();
    await expect(page.getByText(/Original execution · failed/)).toContainText("TOOL_OUTCOME_UNKNOWN");
    const events = await readTimeline(page);
    for (const event of ["approval · consumed", "write-entered", "write-reconciliation-confirmed"])
      expect(events).toContain(event);
    await expect(page.getByText(/Original execution · failed/)).toBeVisible();
  } finally {
    await request.post(control + "restore", { headers });
    await context.close();
    await loadScenario(page, "healthy");
  }
});
