import { apiContract } from "@agentcontext/contracts";
import { expect, test, type Page } from "@playwright/test";
import { loadScenario, login, logout, navigate } from "./management-journeys";
import { waitForAppReady } from "./readiness";

async function openEditor(page: Page, mode: string, scenario: "lambda-investigation" | "jira-follow-up") {
  await page.goto("/"); await waitForAppReady(page, mode); await login(page, "daniel");
  await loadScenario(page, scenario);
  await navigate(page, "Governance");
  await page.getByRole("button", { name: "Open Tool Policies" }).click();
  await page.getByRole("button", { name: "Create policy", exact: true }).click();
  return page.getByRole("dialog", { name: "Create tool policy" });
}

test("owner creates, edits, disables, enables and retires a scoped policy", async ({ page }, info) => {
  const dialog = await openEditor(page, info.project.name, "lambda-investigation");
  try {
    await dialog.getByLabel("Policy name").fill("Checkout inventory review");
    await dialog.getByLabel("Subject", { exact: true }).selectOption({ label: "Role · owner" });
    await dialog.getByLabel("Tool or family").selectOption({ label: "lambda-list@2" });
    await dialog.getByLabel("Agent profile").selectOption("agent-lambda-investigator");
    const scope = dialog.getByLabel("Connector and resource scope");
    const option = scope.locator("option").filter({ hasText: /eu-west-1/ }).first();
    await scope.selectOption({ label: await option.innerText() });
    await dialog.getByLabel("Effect", { exact: true }).selectOption("approval-required");
    await dialog.getByLabel("Custom approval settings").check();
    await dialog.getByLabel("Approval lifetime").fill("180000");
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 1280, height: 1500 });
    await dialog.screenshot({ path: info.outputPath("m4.09a-policy-editor.png") });
    if (viewport) await page.setViewportSize(viewport);
    await dialog.getByRole("button", { name: "Save policy" }).click();
    let row = page.getByRole("row").filter({ hasText: "Checkout inventory review" });
    await expect(row).toContainText("approval-required");
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Policy name").fill("Checkout inventory control");
    await page.getByLabel("Effect", { exact: true }).selectOption("deny");
    await page.getByRole("button", { name: "Save policy" }).click();
    row = page.getByRole("row").filter({ hasText: "Checkout inventory control" });
    await expect(row).toContainText("deny");
    await row.getByRole("button", { name: "Disable" }).click();
    await expect(row).toContainText("disabled");
    await row.getByRole("button", { name: "Enable" }).click();
    await expect(row).toContainText("active");
    await row.getByRole("button", { name: "Retire" }).click();
    await page.getByRole("button", { name: "Confirm retirement" }).click();
    await expect(page.getByRole("status")).toHaveText("Policy change saved.");
    await expect(page.getByRole("button", { name: "Create policy", exact: true })).toBeEnabled();
    await expect(row).toHaveCount(0);
  } finally { await loadScenario(page, "healthy"); }
});

test("a project deny created in Governance prevents the native Jira operation", async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "Native Jira requires the Fastify worker.");
  const dialog = await openEditor(page, info.project.name, "jira-follow-up");
  try {
    await dialog.getByLabel("Policy name").fill("Block checkout issue creation");
    await dialog.getByLabel("Tool or family").selectOption({ label: "jira-create-issue@1" });
    const scope = dialog.getByLabel("Connector and resource scope");
    await scope.selectOption({ label: await scope.locator("option").filter({ hasText: "CHECKOUT" }).innerText() });
    await dialog.getByRole("button", { name: "Save policy" }).click();
    await expect(page.getByRole("row").filter({ hasText: "Block checkout issue creation" })).toBeVisible();
    await navigate(page, "My Agents");
    await page.getByLabel("Agent profile").selectOption("agent-checkout-follow-up");
    await page.getByRole("button", { name: "Propose checkout Task" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "TOOL_POLICY_DENIED" })).toBeVisible();
    await expect(page.locator(".run-result")).toHaveCount(0);
    await navigate(page, "Approval Inbox");
    await expect(page.getByText("No visible approvals.")).toBeVisible();
  } finally { await loadScenario(page, "healthy"); }
});

test("an unrelated selector change and a transient inventory failure preserve the policy draft", async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "Uses live member inventory from Fastify.");
  const dialog = await openEditor(page, info.project.name, "lambda-investigation");
  try {
    await dialog.getByLabel("Policy name").fill("Unsaved inventory review");
    await dialog.getByLabel("Tool or family").selectOption({ label: "lambda-list@2" });
    const scope = dialog.getByLabel("Connector and resource scope");
    const resource = await scope.locator("option").filter({ hasText: /eu-west-1/ }).first().innerText();
    await scope.selectOption({ label: resource });
    await dialog.getByLabel("Effect", { exact: true }).selectOption("approval-required");
    await dialog.getByLabel("Custom approval settings").check();
    await dialog.getByLabel("Approval lifetime").fill("123456");
    const csrf = (await page.context().cookies()).find(c => c.name === "agentcontext_csrf")!.value;
    expect((await page.request.post("/api/v1/workspaces/workspace-platform/members", {
      headers: { "x-csrf-token": csrf }, data: { email: "maya@example.test", role: "viewer" }
    })).status()).toBe(201);
    await expect(dialog.getByLabel("Subject", { exact: true }).locator("option").filter({ hasText: /Maya/ })).toHaveCount(1);
    await expect(dialog.getByLabel("Policy name")).toHaveValue("Unsaved inventory review");
    await expect(scope.locator("option:checked")).toHaveText(resource);

    const path = "**/tool-policies/jira-scopes";
    await page.route(path, route => route.abort());
    await expect(dialog.getByText("Checking eligible selectors…")).toBeVisible();
    await expect(dialog.getByText(resource, { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Save policy" })).toHaveCount(0);
    await page.unroute(path);
    await expect(dialog.getByLabel("Policy name")).toHaveValue("Unsaved inventory review");
    await expect(scope.locator("option:checked")).toHaveText(resource);
    await expect(dialog.getByLabel("Approval lifetime")).toHaveValue("123456");
    await expect(dialog.getByRole("button", { name: "Save policy" })).toBeEnabled();
  } finally {
    if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close Create tool policy" }).click();
    await loadScenario(page, "healthy");
  }
});

test("a withdrawn project scope requires an explicit choice even after access returns", async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "Changes a real connector grant in Fastify.");
  const dialog = await openEditor(page, info.project.name, "jira-follow-up");
  try {
    await dialog.getByLabel("Policy name").fill("Draft project rule");
    await dialog.getByLabel("Tool or family").selectOption({ label: "jira-create-issue@1" });
    const scope = dialog.getByLabel("Connector and resource scope");
    const project = await scope.locator("option").filter({ hasText: "CHECKOUT" }).innerText();
    await scope.selectOption({ label: project });
    const base = "/api/v1/workspaces/workspace-platform";
    const scopes = await page.request.get(base + "/tool-policies/jira-scopes");
    const { connectorId } = apiContract.listJiraPolicyScopes.responses[200].parse(await scopes.json()).data[0]!;
    const csrf = (await page.context().cookies()).find(c => c.name === "agentcontext_csrf")!.value;
    const headers = { "x-csrf-token": csrf };
    const grant = await page.request.post(base + "/resource-grants", { headers, data: { subjectType: "user", subjectId: "user-daniel",
      resourceType: "connector", resourceId: connectorId, actions: ["connector:read"], effect: "deny", expiresAt: null } });
    expect(grant.status()).toBe(201);
    await expect(scope.locator("option").filter({ hasText: "CHECKOUT" })).toHaveCount(0);
    await expect(dialog.locator(".selected-scope")).toHaveCount(0);
    await expect(scope).toHaveValue("");
    await expect(dialog.getByLabel("Policy name")).toHaveValue("Draft project rule");
    const save = dialog.getByRole("button", { name: "Save policy" });
    await expect(save).toBeDisabled();
    expect((await page.request.delete(base + "/resource-grants/" + (await grant.json()).data.id, { headers })).status()).toBe(204);
    await expect(scope.locator("option").filter({ hasText: "CHECKOUT" })).toHaveCount(1);
    await expect(scope).toHaveValue(""); await expect(save).toBeDisabled();
    await scope.selectOption({ label: project }); await save.click();
    await expect(page.getByRole("row").filter({ hasText: "Draft project rule" })).toContainText("CHECKOUT");
  } finally {
    if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close Create tool policy" }).click();
    await loadScenario(page, "healthy");
  }
});

test("a competing edit closes the draft and revoked selectors leave only the retirement summary", async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "Uses a second authenticated Fastify writer.");
  await page.goto("/"); await login(page, "daniel"); await loadScenario(page, "jira-follow-up");
  const base = "/api/v1/workspaces/workspace-platform";
  const csrf = (await page.context().cookies()).find(c => c.name === "agentcontext_csrf")!.value;
  const headers = { "x-csrf-token": csrf };
  try {
    const list = await page.request.get(base + "/tool-policies");
    const policy = apiContract.listToolPolicies.responses[200].parse(await list.json()).data[0]!;
    await navigate(page, "Tool Policies");
    await page.getByRole("row").filter({ hasText: policy.name }).getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByLabel("Policy name")).toHaveValue(policy.name);
    await page.getByLabel("Policy name").fill("Unsaved previous revision");
    const input = { name: "Concurrent revision", subject: policy.subject, tool: policy.tool, scope: policy.scope, agentProfileId: policy.agentProfileId,
      effect: policy.effect, status: policy.status, expiresAt: policy.expiresAt, approval: policy.approval };
    expect((await page.request.put(base + "/tool-policies/" + policy.id, { headers, data: { expectedRevision: policy.revision, policy: input } })).status()).toBe(200);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText("Reopen its current revision");
    await page.getByRole("row").filter({ hasText: input.name }).getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByLabel("Policy name")).toHaveValue(input.name);
    const saved = page.waitForRequest(r => r.url().endsWith("/tool-policies/" + policy.id) && r.method() === "PUT");
    await page.getByRole("button", { name: "Save policy" }).click();
    expect((await saved).postDataJSON().expectedRevision).toBe(policy.revision + 1);
    await expect(page.getByRole("status")).toHaveText("Policy change saved.");
    expect((await page.request.post(base + "/resource-grants", { headers, data: { subjectType: "user", subjectId: "user-daniel", resourceType: "tool",
      resourceId: policy.tool.id, actions: ["tool:read"], effect: "deny", expiresAt: null } })).status()).toBe(201);
    const redacted = page.getByRole("row").filter({ hasText: "Protected selectors unavailable" });
    await expect(redacted).toContainText(policy.id);
    await expect(page.getByText("Concurrent revision")).toHaveCount(0);
    await expect(redacted.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await redacted.getByRole("button", { name: "Retire" }).click();
    await page.getByRole("button", { name: "Confirm retirement" }).click();
    await expect(page.getByRole("button", { name: "Create policy", exact: true })).toBeEnabled();
    await expect(redacted).toHaveCount(0);
  } finally { await loadScenario(page, "healthy"); }
});

test("organisation restrictions persist by revision and navigation follows workspace authority", async ({ page }, info) => {
  await page.goto("/"); await login(page, "olivia");
  await navigate(page, "Governance");
  await expect(page.getByRole("button", { name: "Open Tool Policies" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open Audit logs" })).toBeVisible();
  await expect(page.getByText("Permission denials", { exact: true })).toBeVisible();
  await page.locator("main").screenshot({ path: info.outputPath("m4.09a-governance-overview.png") });
  await navigate(page, "AWS connectors");
  const panel = page.locator("details").filter({ hasText: "Organisation connector restrictions" });
  await panel.locator("summary").click();
  const background = panel.getByLabel("Allow background use");
  await expect(background).toBeChecked();
  const save = panel.getByRole("button", { name: "Save restrictions" });
  try {
    await background.uncheck(); await save.click();
    await expect(panel.getByRole("status")).toHaveText("Restrictions saved.");
    await expect(background).not.toBeChecked();
    await panel.screenshot({ path: info.outputPath("m4.09a-connector-restrictions.png") });
  } finally {
    await background.check(); await save.click();
    await expect(background).toBeChecked();
  }
  await logout(page); await login(page, "jordan");
  await expect(page.getByRole("navigation").getByRole("button", { name: "Tool Policies" })).toHaveCount(0);
  await navigate(page, "Approval Inbox");
  await expect(page.getByText("No visible approvals.")).toBeVisible();
});

test("a delayed workspace policy list cannot repopulate the next workspace", async ({ page }, info) => {
  test.skip(info.project.name !== "simulated", "Holds a validated response from Fastify.");
  await page.goto("/"); await login(page, "daniel"); await loadScenario(page, "jira-follow-up");
  let hold!: () => void, release!: () => void, finish!: () => void;
  const captured = new Promise<void>(resolve => { hold = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { finish = resolve; });
  await page.route("**/workspace-platform/tool-policies", async route => {
    const response = await route.fetch();
    try { hold(); await gate; await route.fulfill({ response }); } finally { finish(); }
  }, { times: 1 });
  try {
    await navigate(page, "Tool Policies"); await captured;
    await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
    release(); await done;
    await expect(page.getByText("Independent review of checkout Tasks")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally { release(); await loadScenario(page, "healthy"); }
});
