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
    await navigate(reviewer, "Approval Inbox");
    const request = reviewer.getByRole("button", { name: /^g\d+-approval-/ });
    await expect(request).toHaveCount(1);
    await request.click(); const preview = reviewer.getByRole("region", { name: "Approval detail" });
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
    await expect(preview).toContainText("Requester · user-daniel");
    await expect(preview).toContainText("Governing policy");
    if (decision === "approve") await reviewer.locator("main").screenshot({ path: info.outputPath("m4.09a-approval-inbox.png") });
    if (decision === "approve") await preview.screenshot({ path: info.outputPath("jira-review.png") });
    await reviewer.getByRole("button", { name: decision === "approve" ? "Approve operation" : "Deny for insufficient evidence" }).click();
    if (decision === "approve") {
      const confirmation = reviewer.getByRole("dialog", { name: "Confirm approval" });
      await expect(confirmation).toContainText("Investigate checkout latency");
      await confirmation.getByRole("button", { name: "Confirm this operation" }).click();
    }
    if (decision === "deny") {
      await expect(page.getByRole("alert").filter({ hasText: "APPROVAL_DENIED" })).toBeVisible(); await expect(result).toHaveCount(0);
    } else {
      await expect(result).toContainText("Synthetic Jira Task created"); await expect(result).toContainText("CHECKOUT-1");
      await result.screenshot({ path: info.outputPath("jira-result.png") });
      await navigate(reviewer, "Audit logs");
      await reviewer.getByLabel("Filter by action").fill("approval:consumed");
      await reviewer.getByLabel("Resource type").fill("approval");
      await reviewer.getByLabel("Outcome", { exact: true }).selectOption("success");
      await reviewer.getByRole("button", { name: "Apply filter" }).click();
      const event = reviewer.getByRole("row").filter({ hasText: "approval:consumed" });
      await event.getByRole("button", { name: "Details" }).click();
      const detail = reviewer.getByRole("dialog", { name: "Audit event" });
      for (const field of ["Execution ID", "invocationId", "attemptId", "policyId", "user-daniel"]) await expect(detail).toContainText(field);
      await detail.screenshot({ path: info.outputPath("m4.09a-audit-detail.png") });
      await detail.getByRole("button", { name: "Close Audit event" }).click();
      await navigate(page, "Executions"); await page.getByRole("button", { name: /Checkout follow-up.*succeeded/ }).click();
      await expect(result).toContainText("CHECKOUT-1");
      await navigate(reviewer, "My Agents"); await navigate(reviewer, "Executions");
      await expect(reviewer.getByRole("button", { name: /Checkout follow-up.*succeeded/ })).toHaveCount(0);
    }
  } finally { await other.close(); await loadScenario(page, "healthy"); }
});
