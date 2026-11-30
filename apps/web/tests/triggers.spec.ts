import { test, expect, type Page } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { loadScenario, login, logout, navigate } from "./management-journeys";

const root = "/api/v1/workspaces/workspace-platform";
async function request(page: Page, path: string, body?: unknown, csrf = true) {
  return page.evaluate(async ({ path, body, csrf }) => {
    const token = document.cookie.split("; ").find(v => v.startsWith("agentcontext_csrf="))?.split("=")[1];
    const response = await fetch(path, { credentials: "same-origin", method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(csrf && token && { "x-csrf-token": token }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as unknown };
  }, { path, body, csrf });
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
    const path = root + "/connectors/connector-northstar-aws/governance";
    let access = apiContract.inspectConnectorGovernance.responses[200].parse((await request(page, path)).body).data;
    for (const target of access.targets.filter(t => t.providerResourceId.endsWith(":checkout"))) {
      const response = await request(page, path + "/grants", { expectedRevision: access.revision, principalId: "user-daniel",
        authorisation: { kind: "background-consent", agentProfileId: "agent-lambda-investigator", agentProfileVersionId: "agent-lambda-investigator-v2",
          selectionRevision: 0, delegationId: null }, expiresAt: access.observedAt + 86_400_000, target });
      expect(response.status).toBe(201);
      access = apiContract.createConnectorGrant.responses[201].parse(response.body).data;
    }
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
