import { test, expect, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { loadScenario, login, logout, navigate } from "./management-journeys";

const root = "/api/v1/workspaces/workspace-platform";
const governance = root + "/connectors/connector-northstar-aws/governance";
async function request(page: Page, path: string, body?: unknown, csrf = true) {
  return page.evaluate(async ({ path, body, csrf }) => {
    const token = document.cookie.split("; ").find(v => v.startsWith("agentcontext_csrf="))?.split("=")[1];
    const response = await fetch(path, { credentials: "same-origin", method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(csrf && token && { "x-csrf-token": token }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as unknown };
  }, { path, body, csrf });
}
async function grantCheckout(page: Page, principalId: string) {
  let access = apiContract.inspectConnectorGovernance.responses[200].parse((await request(page, governance)).body).data;
  for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
    const response = await request(page, governance + "/grants", { expectedRevision: access.revision, principalId,
      authorisation: { kind: "background-consent", agentProfileId: "agent-lambda-investigator", agentProfileVersionId: "agent-lambda-investigator-v2",
        selectionRevision: 0, delegationId: null }, expiresAt: access.observedAt + 86_400_000, target });
    expect(response.status).toBe(201);
    access = apiContract.createConnectorGrant.responses[201].parse(response.body).data;
  }
  return access;
}
test("creates a consent-scoped webhook, deduplicates events and opens protected execution history", async ({ page }, info) => {
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "lambda-investigation");
  try {
    await navigate(page, "Triggers");
    await expect(page.getByText(/Creation requires current background consent/)).toBeVisible();
    expect((await request(page, root + "/members", { email: "olivia@example.test", role: "editor" })).status).toBe(201);
    await logout(page); await login(page, "olivia");
    await grantCheckout(page, "user-daniel");
    await logout(page); await login(page, "daniel");
    await navigate(page, "Triggers");
    await page.getByLabel("Background binding").selectOption({ index: 1 });
    await page.getByLabel("Investigation question").fill("What is the configuration of checkout?");
    await page.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("webhook");
    const created = page.waitForResponse(r => r.url().endsWith("/triggers") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Create trigger", exact: true }).click();
    const t = apiContract.createTrigger.responses[201].parse(await (await created).json()).data;
    await page.getByRole("button", { name: "Authenticated webhook", exact: true }).click();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    const events = root + "/triggers/" + t.id + "/webhook";
    const event = { triggerId: t.id, generation: t.generation, version: t.version, eventId: "checkout-configuration" };
    expect((await request(page, events, event, false)).status).toBe(403);
    expect((await request(page, events, { ...event, triggerId: "other" })).status).toBe(400);
    expect((await request(page, events, { ...event, generation: t.generation + 1 })).status).toBe(409);
    expect((await request(page, events.replace("workspace-platform", "workspace-cloud"), event)).status).toBe(404);
    expect((await request(page, events, { ...event, principalId: "user-olivia" })).status).toBe(400);
    expect((await request(page, events, { ...event, eventId: "x".repeat(2048) })).status).toBe(400);
    await page.getByLabel("Simulated event ID").fill(event.eventId);
    const accepted = page.waitForResponse(r => r.url().endsWith("/webhook") && r.status() === 202);
    await page.getByRole("button", { name: "Submit webhook event" }).click();
    const occurrence = apiContract.simulateTriggerWebhook.responses[202].parse(await (await accepted).json()).data;
    expect((await request(page, events, event)).body).toEqual({ data: occurrence });
    const run = page.getByRole("button", { name: /^View execution / });
    await expect(run).toHaveCount(1);
    await run.scrollIntoViewIfNeeded();
    if (process.env.AGENTCONTEXT_TRIGGER_EVIDENCE === "1") await page.screenshot({ path: "../../docs/screenshots/m5.01-" + info.project.name + "-triggers.png", fullPage: true });
    await run.click();
    await expect(page.getByRole("heading", { name: /Trace Explorer/i }).first()).toBeVisible();
  } finally { await loadScenario(page, "healthy"); }
});

test("cancels from a redacted receipt and explicitly rebinds a separate blocked trigger", async ({ page }) => {
  await page.goto("/"); await login(page, "daniel"); await loadScenario(page, "lambda-investigation");
  try {
    expect((await request(page, root + "/members", { email: "olivia@example.test", role: "owner" })).status).toBe(201);
    await logout(page); await login(page, "olivia");
    const access = await grantCheckout(page, "user-olivia");
    await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-platform");
    await navigate(page, "Triggers");
    const create = page.locator("form").filter({ has: page.getByRole("heading", { name: "Create trigger" }) });
    const original = "Review the original checkout configuration";
    async function createWebhook(question: string) {
      await create.getByLabel("Background binding").selectOption({ index: 1 });
      await create.getByLabel("Investigation question").fill(question);
      await create.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("webhook");
      const response = page.waitForResponse(r => r.url().endsWith("/triggers") && r.request().method() === "POST");
      await create.getByRole("button", { name: "Create trigger" }).click();
      return apiContract.createTrigger.responses[201].parse(await (await response).json()).data;
    }
    const first = await createWebhook(original), second = await createWebhook("Check the retired checkout schedule");
    await page.getByRole("button", { name: "Authenticated webhook", exact: true }).first().click();
    const detail = page.getByRole("article");
    await expect(detail.getByRole("heading", { name: original })).toBeVisible();
    const draft = "Independent draft for the next investigation";
    await create.getByLabel("Investigation question").fill(draft);
    await create.getByLabel("Background binding").selectOption({ index: 1 });
    const grant = access.grants.find(g => g.id === first.input.consentIds[0])!;
    await expect(create.getByText(/Private selection/)).toContainText(grant.id);
    await page.evaluate(async () => {
      const path = "/tests/protected-read-fixture.ts";
      const module: typeof import("./protected-read-fixture") = await import(path);
      window.protectedReads = module.installProtectedReadBarriers();
      window.protectedReads.arm("triggerList", "original");
    });
    await page.evaluate(() => window.protectedReads.whenEntered("original"));
    const revoked = await request(page, governance + "/grants/" + grant.id + "/revoke", { expectedRevision: access.revision });
    expect(revoked.status).toBe(200);
    const revision = apiContract.revokeConnectorGrant.responses[200].parse(revoked.body).data.revision;
    await expect(detail.getByRole("heading", { name: first.id })).toBeVisible();
    await expect(page.getByText(original)).toHaveCount(0);
    await expect(page.getByText(grant.id, { exact: false })).toHaveCount(0);
    await expect(detail.getByText("Occurrence history")).toHaveCount(0);
    await expect(detail.getByRole("button", { name: "Resume" })).toHaveCount(0);
    expect(await page.evaluate(() => window.protectedReads.state("original").aborted)).toBe(true);
    await page.evaluate(() => window.protectedReads.release("original", "success"));
    await expect.poll(() => page.evaluate(() => window.protectedReads.state("original").completed)).toBe(true);
    await expect(detail.getByRole("heading", { name: first.id })).toBeVisible();
    await expect(page.getByText(original)).toHaveCount(0);
    await detail.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(detail).toContainText("paused");
    await detail.getByRole("button", { name: "Cancel trigger" }).click();
    await expect(detail).toContainText("cancelled");
    await expect(detail.getByRole("button")).toHaveCount(0);

    const path = root + "/triggers/" + second.id;
    const event = { triggerId: second.id, generation: second.generation, version: 1, eventId: "after-withdrawal" };
    expect((await request(page, path + "/webhook", event)).status).toBe(404);
    await page.getByRole("button", { name: second.id, exact: true }).click();
    await expect(detail).toContainText("AUTHORITY_UNAVAILABLE");
    const replacement = await request(page, governance + "/grants", { expectedRevision: revision, target: grant.target,
      expiresAt: grant.expiresAt, principalId: grant.principalId, authorisation: grant.authorisation });
    expect(replacement.status).toBe(201);
    await expect(create.getByLabel("Background binding")).toHaveValue("");
    await expect(create.getByLabel("Investigation question")).toHaveValue(draft);
    await expect(detail).toContainText("blocked");
    await expect(detail.getByRole("button", { name: "Resume" })).toHaveCount(0);
    await detail.getByRole("button", { name: "Review new configuration" }).click();
    const editor = detail.locator("form");
    await expect(editor.getByLabel("Background binding")).toHaveValue("");
    await expect(editor.getByLabel("Investigation question")).toHaveValue("");
    await editor.getByLabel("Investigation question").fill("Inspect checkout with the newly reviewed consent");
    await editor.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("webhook");
    await expect(editor.getByRole("button", { name: "Save configuration version" })).toBeDisabled();
    await editor.getByLabel("Background binding").selectOption({ index: 1 });
    await editor.getByRole("button", { name: "Save configuration version" }).click();
    await expect(detail).toContainText("Configuration 2 · blocked");
    await detail.getByRole("button", { name: "Resume" }).click();
    await expect(detail).toContainText("Configuration 2 · active");
    const reviewed = apiContract.getTrigger.responses[200].parse((await request(page, path)).body).data;
    expect(reviewed.input?.consentIds).not.toContain(grant.id);
    await expect(detail.getByRole("button", { name: /^View execution/ })).toHaveCount(0);
    await detail.getByLabel("Simulated event ID").fill("reviewed-event");
    await detail.getByRole("button", { name: "Submit webhook event" }).click();
    await expect(detail.getByRole("button", { name: /^View execution/ })).toHaveCount(1);
  } finally { await loadScenario(page, "healthy"); }
});
