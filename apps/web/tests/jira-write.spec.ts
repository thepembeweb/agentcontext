import { expect, test } from "@playwright/test";
import { login, loadScenario, navigate } from "./management-journeys";
import { waitForAppReady } from "./readiness";

for (const decision of ["approve", "deny"] as const) test("synthetic Jira Task · " + decision, async ({ page, browser, baseURL }, info) => {
  test.skip(info.project.name !== "simulated", "The synthetic provider executes in the native Fastify worker.");
  await page.goto("/"); await waitForAppReady(page, info.project.name); await login(page, "daniel");
  await loadScenario(page, "jira-follow-up");
  const other = await browser.newContext(baseURL ? { baseURL } : {});
  try {
    await navigate(page, "My Agents"); await page.getByLabel("Agent profile").selectOption("agent-checkout-follow-up");
    await expect(page.getByText("Ready to execute", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Propose checkout Task" }).click();
    await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
    const result = page.locator(".run-result"); await expect(result).toHaveCount(0);
    const reviewer = await other.newPage(); await reviewer.goto("/"); await login(reviewer, "maya");
    await navigate(reviewer, "Executions"); await reviewer.getByRole("button", { name: "Review an operation" }).click();
    const select = reviewer.getByLabel("Approval request"); await expect(select.locator("option")).toHaveCount(2);
    await select.selectOption({ index: 1 }); const preview = reviewer.getByRole("region", { name: "Approval detail" });
    for (const material of ["Simulated Jira", "CHECKOUT", "Task", "Investigate checkout latency",
      "Review the synthetic checkout investigation and verify the latency regression.", "owner"]) await expect(preview).toContainText(material);
    // A different workspace member cannot inspect the pending proposal or its material payload.
    const restricted = await browser.newContext(baseURL ? { baseURL } : {});
    try {
      const member = await restricted.newPage();
      await member.goto("/"); await login(member, "jordan");
      await navigate(member, "Executions"); await member.getByRole("button", { name: "Review an operation" }).click();
      await expect(member.getByText("No visible approvals.")).toBeVisible();
      await expect(member.getByText("Investigate checkout latency")).toHaveCount(0);
    } finally { await restricted.close(); }
    if (decision === "approve") await preview.screenshot({ path: info.outputPath("jira-review.png") });
    await reviewer.getByRole("button", { name: decision === "approve" ? "Approve operation" : "Deny for insufficient evidence" }).click();
    if (decision === "deny") {
      await expect(page.getByRole("alert").filter({ hasText: "APPROVAL_DENIED" })).toBeVisible(); await expect(result).toHaveCount(0);
    } else {
      await expect(result).toContainText("Synthetic Jira Task created"); await expect(result).toContainText("CHECKOUT-1");
      await result.screenshot({ path: info.outputPath("jira-result.png") });
      await navigate(page, "Executions"); await page.getByRole("button", { name: /Checkout follow-up.*succeeded/ }).click();
      await expect(result).toContainText("CHECKOUT-1");
      await navigate(reviewer, "My Agents"); await navigate(reviewer, "Executions");
      await expect(reviewer.getByRole("button", { name: /Checkout follow-up.*succeeded/ })).toHaveCount(0);
    }
  } finally { await other.close(); await loadScenario(page, "healthy"); }
});
