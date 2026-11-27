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

test("selects and changes workspace connector modes", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("Mode browser workspace");
  await create.getByLabel("Workspace type").selectOption("knowledge");
  await expect(create.getByLabel("Connector access mode")).toHaveValue("managed");
  await create.getByLabel("Connector access mode").selectOption("independent");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Workspace settings: Mode browser workspace" })).toBeVisible();
  await expect(page.getByLabel("Connector access mode")).toHaveValue("independent");
  await page.getByLabel("Connector access mode").selectOption("managed");
  await page.getByRole("button", { name: "Save workspace" }).click();
  const workspaceId = await page.getByRole("combobox", { name: "Workspace", exact: true }).inputValue();
  await expect.poll(() => page.evaluate(async (id) => {
    const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(id)}`);
    if (!response.ok) throw new Error(`Workspace request failed: ${response.status}`);
    return (await response.json() as { data: { connectorAccessMode: string } }).data.connectorAccessMode;
  }, workspaceId)).toBe("managed");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByText("Managed workspaces use resources explicitly shared by the organisation.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create connector" })).toHaveCount(0);
});

test("shares a simulated organisation connector with a managed workspace", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  await page.getByLabel("Organisation connector name").fill("Browser shared Git");
  await page.getByRole("button", { name: "Create organisation connector" }).click();
  const card = page.locator("article").filter({ has: page.getByRole("heading", { name: "Browser shared Git (github)" }) });
  await expect(card).toBeVisible();
  await card.getByLabel("Share workspace").selectOption("workspace-engineering");
  await card.getByLabel("Checkout repository").check();
  await card.getByRole("button", { name: "Save connector share" }).click();
  await expect(card.getByText("Share status: active")).toBeVisible();
  await signOut(page);
  await signIn(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Browser shared Git (github, active)" })).toBeVisible();
  await page.getByLabel("Source type").selectOption("git");
  await page.getByLabel("Source name").fill("Shared browser source");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption({ label: "Browser shared Git" });
  await page.getByLabel("Shared resource").selectOption({ label: "Checkout repository" });
  await expect(page.getByLabel("Shared resource").locator("option")).toHaveCount(2);
  await page.getByRole("button", { name: "Create source" }).click();
  await expect(page.getByRole("heading", { name: "Edit source: Shared browser source" })).toBeVisible();
  await page.getByRole("button", { name: "Synchronize saved source" }).click();
  await expect(page.getByText("Snapshots created; ingestion job queued.")).toBeVisible();
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  const restoredCard = page.locator("article").filter({ has: page.getByRole("heading", { name: "Browser shared Git (github)" }) });
  await restoredCard.getByLabel("Share workspace").selectOption("workspace-engineering");
  await restoredCard.getByRole("button", { name: "Revoke connector share" }).click();
  await expect(restoredCard.getByText("Share status: revoked")).toBeVisible();
  await signOut(page);
  await signIn(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await expect(page.getByText("No sources configured.")).toBeVisible();
  await expect(page.getByText("Shared browser source")).toHaveCount(0);
});

test("selects explicitly shared Confluence pages and page trees in Managed mode", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  await page.getByLabel("Organisation connector name").fill("Browser shared Confluence");
  await page.getByLabel("Organisation connector provider").selectOption("confluence");
  await page.getByRole("button", { name: "Create organisation connector" }).click();
  const card = page.locator("article").filter({
    has: page.getByRole("heading", { name: "Browser shared Confluence (confluence)" })
  });
  await expect(card).toBeVisible();
  await card.getByLabel("Share workspace").selectOption("workspace-engineering");
  await card.getByLabel("Checkout architecture page", { exact: true }).check();
  await card.getByLabel("Checkout architecture page tree", { exact: true }).check();
  await card.getByRole("button", { name: "Save connector share" }).click();
  await expect(card.getByText("Share status: active")).toBeVisible();

  await signOut(page);
  await signIn(page, "maya");
  await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-engineering");
  await page.getByRole("button", { name: "Knowledge Sources", exact: true }).click();
  await page.getByLabel("Source type").selectOption("confluence");
  await page.getByLabel("Source name").fill("Shared page tree");
  await page.getByRole("combobox", { name: "Connector", exact: true }).selectOption({ label: "Browser shared Confluence" });
  await page.getByLabel("Shared resource").selectOption({ label: "Checkout architecture page tree" });
  await page.getByRole("button", { name: "Preview selection" }).click();
  await expect(page.getByText("Synthetic Confluence page tree", { exact: false })).toBeVisible();
});

test("allows an organisation owner to restrict and restore independent connectors", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  await expect(page.getByText("Independent connectors: allowed")).toBeVisible();
  try {
    await page.getByRole("button", { name: "Block independent connectors" }).click();
    await expect(page.getByText("Independent connectors: blocked")).toBeVisible();
    await page.getByRole("button", { name: "Allow independent connectors" }).click();
    await expect(page.getByText("Independent connectors: allowed")).toBeVisible();
  } finally {
    const allow = page.getByRole("button", { name: "Allow independent connectors" });
    if (await allow.isVisible()) {
      await allow.click();
      await expect(page.getByText("Independent connectors: allowed")).toBeVisible();
    }
  }
});

test("configures publication policy", async ({ page }) => {
  await signOut(page);
  await signIn(page, "olivia");
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  await page.getByRole("button", { name: "Create workspace" }).click();
  const create = page.getByRole("dialog", { name: "Create workspace" });
  await create.getByLabel("Workspace name").fill("Publication policy workspace");
  await create.getByLabel("Workspace type").selectOption("knowledge");
  await create.getByRole("button", { name: "Create workspace", exact: true }).click();
  await expect(page.getByLabel("Configured publication policy")).toHaveValue("require-independent-reviewer");
  await page.getByLabel("Configured publication policy").selectOption("allow-owner-self-approval");
  await page.getByRole("button", { name: "Save publication policy" }).click();
  await expect(page.getByText("Effective policy: allow-owner-self-approval.")).toBeVisible();
  await page.getByRole("button", { name: "Organisation", exact: true }).click();
  try {
    await page.getByRole("button", { name: "Require independent review" }).click();
    await expect(page.getByText("Independent review: required")).toBeVisible();
    await page.getByRole("button", { name: "Workspaces", exact: true }).click();
    await expect(page.getByText("Effective policy: require-independent-reviewer.")).toBeVisible();
  } finally {
    await page.getByRole("button", { name: "Organisation", exact: true }).click();
    const allow = page.getByRole("button", { name: "Allow workspace choice" });
    if (await allow.isVisible()) {
      await allow.click();
      await expect(page.getByText("Independent review: workspace choice")).toBeVisible();
    }
  }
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
  await expect(page.getByText("Select a knowledge workspace.")).toBeVisible();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Knowledge Workspace", exact: true })).toBeVisible();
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
  await expect(page.getByText("Resource access management requires workspace resource access and permission to manage grants.")).toBeVisible();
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
