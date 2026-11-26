import { expect, test } from "@playwright/test";
import { waitForAppReady } from "./readiness";

async function signIn(page: import("@playwright/test").Page, name: string) {
  await page.getByLabel("Email").fill(`${name}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText(`${name.charAt(0).toUpperCase()}${name.slice(1)}`);
}

async function signOut(page: import("@playwright/test").Page) {
  await page.locator("summary").click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
}

test.beforeEach(async ({ page }, testInfo) => {
  await page.goto("/");
  await waitForAppReady(page, testInfo.project.name);
  const health = await page.evaluate(async () => {
    const response = await fetch("/api/v1/health");
    return response.json() as Promise<{ mode: string }>;
  });
  expect(health.mode).toBe(testInfo.project.name);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Demo environment" }).click();
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.getByRole("button", { name: "Reset demo" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "daniel");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
});

test("lists seeded agents and creates a subsequent read", async ({ page }) => {
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await expect(page.getByText("Checkout Knowledge")).toBeVisible();

  await page.getByLabel("Agent name").fill("E2E Investigator");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("E2E Investigator")).toBeVisible();
  await page.getByLabel("Workspace").selectOption("workspace-cloud");
  await page.getByLabel("Workspace").selectOption("workspace-platform");
  await expect(page.getByText("E2E Investigator")).toBeVisible();
});

test("rejects invalid input with a typed error", async ({ page }) => {
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByRole("alert")).toContainText("Invalid request");
});

test("creates a workspace, invites a new user and requires password replacement", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("E2E Knowledge");
  await create.getByLabel("Workspace type").selectOption("knowledge");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true }).locator("option:checked")).toHaveText("E2E Knowledge");
  await expect(page.getByRole("heading", { name: "Workspace settings: E2E Knowledge" })).toBeVisible();
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  await page.getByRole("button", { name: "Invite member" }).click();
  const invite = page.getByRole("dialog", { name: "Invite member" });
  await invite.getByLabel("Email").fill("new-person@example.test");
  await invite.getByRole("button", { name: "Add member" }).click();
  const passwordDialog = page.getByRole("dialog", { name: "Temporary password" });
  await expect(passwordDialog).toBeVisible();
  const temporaryPassword = await passwordDialog.locator("code").innerText();
  await passwordDialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("new-person@example.test")).toBeVisible();
  await signOut(page);
  await page.getByLabel("Email").fill("new-person@example.test");
  await page.getByLabel("Password", { exact: true }).fill(temporaryPassword);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Change your temporary password" })).toBeVisible();
  await page.getByLabel("Current password").fill(temporaryPassword);
  await page.getByLabel("New password").fill("synthetic-new-password-2026");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.locator("summary")).toHaveText("new-person");
});

test("manages resource access and inspects audit events", async ({ page }) => {
  await page.getByRole("button", { name: "Roles and permissions" }).click();
  await expect(page.getByText("permission:manage")).toBeVisible();
  await page.getByRole("button", { name: "Resource access" }).click();
  await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption("agent-lambda-investigator");
  await page.getByRole("combobox", { name: "Subject", exact: true }).selectOption("user-jordan");
  await page.getByRole("button", { name: "Add grant" }).click();
  await expect(page.getByText("user-jordan", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Evaluate access" }).click();
  await expect(page.getByRole("status")).toContainText("Denied: EXPLICIT_DENY");
  await signOut(page);
  await page.getByLabel("Email").fill("jordan@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Jordan");
  await expect(page.getByText("Lambda Investigator")).not.toBeVisible();
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Audit logs" }).click();
  await page.getByLabel("Filter by action").fill("resource-grant:add");
  await page.getByRole("button", { name: "Apply filter" }).click();
  await expect(page.getByText("resource-grant:add", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Details" }).first().click();
  await expect(page.getByRole("dialog", { name: "Audit event" })).toContainText("resource-grant:add");
});

test("shows live governance data and planned navigation", async ({ page }) => {
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Platform overview" })).toBeVisible();
  await expect(page.getByText("Accessible workspaces", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Collections" }).click();
  await expect(page.getByText("Planned for a later milestone. This feature is not available yet.")).toBeVisible();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Governance", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Governance overview" })).toBeVisible();
});

test("adds existing users to an agent workspace and enforces editor and viewer roles", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("E2E Agent Workspace");
  await create.getByLabel("Workspace type").selectOption("agent");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true }).locator("option:checked"))
    .toHaveText("E2E Agent Workspace");
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  for (const [email, role] of [["alex@example.test", "editor"], ["jordan@example.test", "viewer"]] as const) {
    await page.getByRole("button", { name: "Invite member" }).click();
    const invite = page.getByRole("dialog", { name: "Invite member" });
    await invite.getByLabel("Email").fill(email);
    await invite.getByLabel("Workspace role").selectOption(role);
    await invite.getByRole("button", { name: "Add member" }).click();
    await expect(invite).not.toBeVisible();
    await expect(page.getByRole("dialog", { name: "Temporary password" })).toHaveCount(0);
    await expect(page.getByRole("row").filter({ hasText: email })).toBeVisible();
  }
  await signOut(page);
  await signIn(page, "alex");
  const selector = page.getByRole("combobox", { name: "Workspace", exact: true });
  await expect(selector.locator("option", { hasText: "E2E Agent Workspace" })).toHaveCount(1);
  await selector.selectOption({ label: "E2E Agent Workspace" });
  await page.getByLabel("Agent name").fill("Editor Agent");
  await page.getByRole("button", { name: "Create agent" }).click();
  await expect(page.getByText("Editor Agent", { exact: true })).toBeVisible();
  await selector.selectOption("workspace-platform");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
  await expect(page.getByText("Editor Agent", { exact: true })).toHaveCount(0);
  await selector.selectOption({ label: "E2E Agent Workspace" });
  await expect(page.getByText("Editor Agent", { exact: true })).toBeVisible();
  await signOut(page);
  await signIn(page, "jordan");
  await expect(selector.locator("option", { hasText: "E2E Agent Workspace" })).toHaveCount(1);
  await selector.selectOption({ label: "E2E Agent Workspace" });
  await expect(page.getByText("Editor Agent", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create agent" })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "Viewer Agent" })).toHaveCount(0);
});

test("administers user status and returns to sign-in after self-revocation", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  const alex = page.getByRole("row").filter({ hasText: "alex@example.test" });
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await alex.getByRole("button", { name: "Suspend" }).click();
  await expect(alex).toContainText("suspended");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await alex.getByRole("button", { name: "Activate" }).click();
  await expect(alex).toContainText("active");
  const olivia = page.getByRole("row").filter({ hasText: "olivia@example.test" });
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await olivia.getByRole("button", { name: "Revoke sessions" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("surfaces denied governance access without exposing controls", async ({ page }) => {
  await signOut(page);
  await page.getByLabel("Email").fill("jordan@example.test");
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("summary")).toHaveText("Jordan");
  await page.getByRole("button", { name: "Resource access" }).click();
  await expect(page.getByText("Resource access management requires an agent workspace and permission to manage grants.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add grant" })).toHaveCount(0);
});

test("labels admin-only workspaces without requesting protected agents", async ({ page }) => {
  await signOut(page);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/workspaces/workspace-platform/agents")) requests.push(request.url());
  });
  await signIn(page, "olivia");
  await expect(page.getByLabel("Workspace").locator("option:checked")).toContainText("(admin only)");
  await expect(page.getByText("Administrative access only. Join this workspace to access resources.")).toBeVisible();
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: "Platform Engineering Agents" })).toContainText("Admin only");
  expect(requests).toHaveLength(0);
});

test("shows workspace-scoped audit to a workspace owner", async ({ page }) => {
  await page.getByRole("button", { name: "Audit logs" }).click();
  await expect(page.getByText("Workspace: Platform Engineering Agents")).toBeVisible();
  await expect(page.getByRole("cell", { name: "workspace-platform" }).first()).toBeVisible();
  await expect(page.getByLabel("Filter by workspace ID")).toHaveCount(0);
  await page.getByRole("button", { name: "Details" }).first().click();
  await expect(page.getByRole("dialog", { name: "Audit event" })).toContainText("workspace-platform");
});

test("clears the previous identity after a session is revoked", async ({ page }) => {
  const status = await page.evaluate(async () => {
    const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("agentcontext_csrf="))?.split("=")[1];
    if (!csrf) throw new Error("Missing CSRF cookie");
    const response = await fetch("/api/v1/auth/logout", {
      method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: "{}"
    });
    return response.status;
  });
  expect(status).toBe(204);
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByText("Lambda Investigator")).toHaveCount(0);
  await signIn(page, "jordan");
  await expect(page.getByRole("button", { name: "Create agent" })).toHaveCount(0);
  await page.getByRole("button", { name: "Memberships", exact: true }).click();
  await expect(page.getByText("Membership administration is not available for your role.")).toBeVisible();
});

test("keeps a valid session when a password change uses an incorrect password", async ({ page }) => {
  await page.locator("summary").click();
  await page.getByRole("group").getByRole("button", { name: "Profile", exact: true }).click();
  await page.getByLabel("Current password").fill("incorrect-password");
  await page.getByLabel("New password").fill("synthetic-new-password-2026");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator("summary")).toHaveText("Daniel");
});

test("isolates a delayed protected response across an identity change", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "simulated", "The browser mock handles requests in its service worker.");
  let release!: () => void;
  let markReceived!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const received = new Promise<void>((resolve) => { markReceived = resolve; });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  await page.route("**/api/v1/workspaces/workspace-platform/members", async (route) => {
    try {
      const response = await route.fetch();
      markReceived();
      await gate;
      try {
        await route.fulfill({ response });
      } catch (error) {
        if (!(error instanceof Error) || !/aborted|closed|invalid interception/i.test(error.message)) throw error;
      }
    } finally { finish(); }
  });
  try {
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    await received;
    await signOut(page);
    await signIn(page, "jordan");
    release();
    await finished;
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    await expect(page.getByText("Membership administration is not available for your role.")).toBeVisible();
    await expect(page.getByText("daniel@example.test")).toHaveCount(0);
  } finally { release(); }
});

test("loads a scenario and restores the healthy demo", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await expect(page.getByText("Current scenario:")).toContainText("Healthy organisation");
  await expect(page.getByText("daniel@example.test")).toBeVisible();
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("new-organisation");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.getByRole("button", { name: "Load scenario" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "olivia");
  await expect(page.getByRole("combobox", { name: "Workspace" })).toHaveValue("");
  await page.getByRole("button", { name: "Demo environment" }).click();
  await expect(page.getByText("Current scenario:")).toContainText("New organisation");
  await expect(page.getByText("daniel@example.test")).toHaveCount(0);
  await page.getByRole("combobox", { name: "Scenario" }).selectOption("healthy");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.getByRole("button", { name: "Load scenario" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "daniel");
  await expect(page.getByText("Lambda Investigator")).toBeVisible();
});

test("preserves promoted organisation owners across demo reset", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  const role = page.getByRole("combobox", { name: "Organisation role for Alex" });
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await role.selectOption("organisation-owner");
  await expect(role).toHaveValue("organisation-owner");
  await page.getByRole("button", { name: "Demo environment" }).click();
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await page.getByRole("button", { name: "Reset demo" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  const restored = page.getByRole("combobox", { name: "Organisation role for Alex" });
  await expect(restored).toHaveValue("organisation-owner");
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await restored.selectOption("organisation-member");
  await expect(restored).toHaveValue("organisation-member");
});
