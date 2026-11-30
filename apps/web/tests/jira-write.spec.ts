import { expect, test } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { login, loadScenario, navigate } from "./management-journeys";
import { readTimeline } from "./trace-journeys";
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
    const approvalId = await request.innerText();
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
      // The consumed event remains available even if the original request event is unavailable.
      const auditPath = apiContract.listAuditEvents.path;
      const params = { workspaceId: "workspace-platform", resourceType: "approval", resourceId: approvalId };
      const history = await reviewer.request.get(auditPath, { params });
      const { items } = apiContract.listAuditEvents.responses[200].parse(await history.json()).data;
      expect(items[0]?.action).toBe("approval:consumed");
      const original = items.find(e => e.action === "approval:pending")!;
      expect(original.metadata.requesterId).toBe("user-daniel");
      await navigate(reviewer, "Approval Inbox");
      await reviewer.getByLabel("Approval status").selectOption("history");
      const auditRead = () => reviewer.waitForResponse(r => new URL(r.url()).pathname === auditPath &&
        new URL(r.url()).searchParams.get("resourceId") === approvalId);
      const contextRead = auditRead();
      await request.click();
      const context = apiContract.listAuditEvents.responses[200].parse(await (await contextRead).json()).data;
      expect(context.items.map(e => e.id)).toEqual([original.id]);
      await expect(preview).toContainText("Governing policy · " + original.metadata.policyId + " · revision " + original.metadata.policyRevision);
      await reviewer.route("**/audit/events?**", async route => {
        const response = await route.fetch();
        const { data } = apiContract.listAuditEvents.responses[200].parse(await response.json());
        const available = data.items.filter(e => e.id !== original.id);
        await route.fulfill({ response, json: { data: { items: available, total: available.length } } });
      });
      await expect(preview.getByText(/Governing policy|Requester ·/)).toHaveCount(0);
      await expect(preview).toContainText("Investigate checkout latency");
      await navigate(page, "Executions"); await page.getByRole("button", { name: /Checkout follow-up.*succeeded/ }).click();
      await expect(result).toContainText("CHECKOUT-1");
      await page.getByRole("button",{name:"Open execution in Trace Explorer"}).click();
      let inspectedRequest = false;
      const observations = await readTimeline(page, async rows => {
        const pending = rows.filter({has:page.getByRole("cell",{name:"approval · pending",exact:true})});
        if (inspectedRequest || !await pending.count()) return;
        await pending.first().getByRole("button").click();
        const observation = page.getByRole("region",{name:"Selected observation"});
        await observation.getByRole("button",{name:"Inspect approval preview"}).click();
        await expect(observation).toContainText("Investigate checkout latency");
        await observation.getByRole("button",{name:"Inspect audit event"}).click();
        await expect(observation.getByRole("heading",{name:"approval:pending"})).toBeVisible();
        await observation.getByRole("button",{name:"Inspect policy revision"}).click();
        await expect(observation).toContainText(original.metadata.policyId as string);
        inspectedRequest = true;
      });
      expect(inspectedRequest).toBe(true);
      for (const name of ["approval · consumed","write-entered","write-confirmed"]) expect(observations).toContain(name);
      await navigate(reviewer, "My Agents"); await navigate(reviewer, "Executions");
      await expect(reviewer.getByRole("button", { name: /Checkout follow-up.*succeeded/ })).toHaveCount(0);
    }
  } finally { await other.close(); await loadScenario(page, "healthy"); }
});
