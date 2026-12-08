import { expect, request as http, type Page, type Route } from "@playwright/test";
import { apiContract } from "@agentcontext/contracts";
import { arm, entered, installFetchBarrier, release, test } from "./qa-devui-fixture";
import { login, logout, navigate } from "./management-journeys";
import { request } from "./trigger-journeys";
import { waitForAppReady } from "./readiness";
import { durationQuestion, knowledgeQuestion, selectAgent, sendQuestion } from "./execution-journeys";

const fixturePassword = "Synthetic-demo-password-2026!";
const ownerEmail = "qa-owner@example.test";
const platform = "workspace-platform";
const profilesPath = apiContract.listAgents.path.replace(":id", platform);
const notificationsPath = apiContract.listTaskNotifications.path.replace(":id", platform);
const me = apiContract.currentUser.path;
const loginPath = apiContract.login.path;
const logoutPath = apiContract.logout.path;
const launcher = (page: Page) => page.getByRole("button", { name: "DEVUI", exact: true });
const devui = (page: Page) => page.getByRole("complementary", { name: "Synthetic QA tools" });

async function submitLogin(page: Page, email: string, password = fixturePassword) {
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function expectUser(page: Page, id: string, label?: string) {
  if (label) await expect(page.locator(".profile-menu summary")).toHaveText(label, { timeout: 15_000 });
  const result = await request(page, me);
  expect(result.status).toBe(200);
  expect(apiContract.currentUser.responses[200].parse(result.body).data.id).toBe(id);
}

async function openOwner(page: Page, origin: string) {
  await page.goto(origin);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible({ timeout: 20_000 });
  await submitLogin(page, ownerEmail);
  await expectUser(page, "user-olivia", "QA Owner");
}

async function openPanel(page: Page) {
  const button = launcher(page);
  await expect(button).toBeVisible();
  if (await button.getAttribute("aria-expanded") === "false") await button.click();
}

async function switchTo(page: Page, label: string, id: string) {
  await openPanel(page);
  await devui(page).getByRole("tab", { name: "Users" }).click();
  await devui(page).getByRole("button", { name: "Switch to " + label, exact: true }).click();
  await expectUser(page, id, label);
}

async function returnToOwner(page: Page) {
  await openPanel(page);
  await devui(page).getByRole("tab", { name: "Users" }).click();
  await devui(page).getByRole("button", { name: "Return to QA Owner" }).click();
  await expectUser(page, "user-olivia", "QA Owner");
}

async function workspace(page: Page, name: string) {
  await openPanel(page);
  await devui(page).getByRole("tab", { name: "Workspaces" }).click();
  const button = devui(page).getByRole("button", { name, exact: true });
  await expect(button).toBeVisible();
  if (await button.isEnabled()) await button.click();
  await expect(button).toBeDisabled();
  await devui(page).getByRole("button", { name: "Close DEVUI" }).click();
}

async function chooseScenario(page: Page, id: string) {
  await navigate(page, "Demo environment");
  await page.getByRole("combobox", { name: "Scenario", exact: true }).selectOption(id);
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: "Load scenario", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
}

test("ordinary development omits DEVUI with or without URL and browser preferences", async ({ page }, info) => {
  await page.addInitScript(() => { localStorage.setItem("VITE_QA_DEVUI", "true"); });
  await page.goto("/?qa=true&devui=1");
  await waitForAppReady(page, info.project.name);
  await login(page, "olivia");
  const health = await request(page, apiContract.health.path);
  expect(health.body).not.toHaveProperty("qa");
  expect((await request(page, apiContract.getQaFixtureContext.path)).status).toBe(404);
  await expect(launcher(page)).toHaveCount(0);
});

test("requires live runtime confirmation even on a validated QA web origin", async ({ page, qaOrigin }) => {
  await page.addInitScript(path => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (new URL(input instanceof Request ? input.url : input, location.origin).pathname !== path) return response;
      const data = await response.json() as { qa?: unknown };
      delete data.qa;
      return new Response(JSON.stringify(data), { status: response.status });
    };
  }, apiContract.health.path);
  await openOwner(page, qaOrigin);
  await expect(page.getByText("Loading workspaces...")).toHaveCount(0);
  await expect(launcher(page)).toHaveCount(0);
});

test("operates the panel by keyboard and copies only safe generation context", async ({ page, context, qaOrigin }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: qaOrigin });
  await page.setViewportSize({ width: 375, height: 520 });
  await page.emulateMedia({ colorScheme: "light" });
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  await expect(launcher(page)).toBeVisible();
  await arm(page, "keyboard fixture", apiContract.getQaFixtureContext.path, "GET", "after");
  await launcher(page).focus();
  await page.keyboard.press("Enter");
  const panel = devui(page);
  const region = panel.getByRole("region", { name: "Synthetic QA", exact: true });
  const content = panel.getByRole("tabpanel");
  await entered(page, "keyboard fixture");
  await expect(content.getByRole("status")).toHaveText("Checking QA fixture context…");
  await expect(panel.getByRole("button", { name: "Close DEVUI" })).toBeFocused();
  await release(page, "keyboard fixture");
  await expect(content.getByRole("button", { name: "Switch to Daniel", exact: true })).toBeVisible();
  const bounds = (await region.boundingBox())!;
  expect(bounds.width).toBeLessThanOrEqual(375);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(await content.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const lightBackground = await region.evaluate(element => getComputedStyle(element).backgroundColor);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(region).toHaveCSS("color-scheme", "dark");
  await expect(region).not.toHaveCSS("background-color", lightBackground);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(region).toHaveCSS("background-color", lightBackground);
  await panel.getByRole("searchbox").fill("P-AGENT-OPERATOR");
  await expect(panel.getByRole("button", { name: "Switch to Daniel" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Switch to Alex" })).toHaveCount(0);
  await panel.getByRole("searchbox").fill("temporary@example.test");
  await expect(panel.getByText(/Temporary password fixture/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Switch to Temporary User" })).toHaveCount(0);
  await panel.getByRole("tab", { name: "Users" }).focus();
  await page.keyboard.press("End");
  await expect(panel.getByRole("tab", { name: "Debug" })).toBeFocused();
  await panel.getByRole("button", { name: "Copy debug context" }).click();
  await expect(panel.getByRole("status")).toHaveText("Debug context copied.");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(JSON.parse(copied)).toMatchObject({
    runtimeMode: info.project.name, qaActive: true, fixtureVersion: 1,
    configuredProfile: "full", activeScenario: "knowledge-assistant", generation: 1, accountId: "user-olivia"
  });
  expect(copied).not.toMatch(/password|token|initializationId|@example\.test/iu);
  await page.keyboard.press("Escape");
  await expect(launcher(page)).toBeFocused();
  await expect(launcher(page)).toHaveAttribute("aria-expanded", "false");
});

test("switches owner, editor, viewer and no-membership sessions with real cross-role writes and audit", async ({ page, qaOrigin }) => {
  await openOwner(page, qaOrigin);
  await switchTo(page, "Daniel", "user-daniel");
  await workspace(page, "Platform Engineering Agents");
  await openPanel(page);
  await expect(devui(page).getByText("Platform Engineering Agents · owner", { exact: true })).toBeVisible();
  expect((await request(page, apiContract.listDemoScenarios.path)).status).toBe(403);
  await switchTo(page, "Alex", "user-alex");
  await workspace(page, "Platform Engineering Agents");
  const replacement = { name: "QA cross-role handoff", archetype: "investigator" };
  const created = await request(page, profilesPath, replacement);
  expect(created.status).toBe(201);
  const agent = apiContract.createAgent.responses[201].parse(created.body).data;
  await switchTo(page, "Jordan", "user-jordan");
  expect((await request(page, profilesPath + "/" + agent.id)).status).toBe(200);
  expect((await request(page, profilesPath, { ...replacement, name: "Viewer must be denied" })).status).toBe(403);
  await workspace(page, "Checkout Knowledge");
  await switchTo(page, "Emma", "user-emma");
  expect((await request(page, profilesPath + "/" + agent.id)).status).toBe(403);
  await openPanel(page);
  await devui(page).getByRole("tab", { name: "Workspaces" }).click();
  await expect(devui(page).getByRole("tabpanel")).toHaveText("No accessible workspaces.");
  await returnToOwner(page);
  const audit = await request(page, apiContract.listAuditEvents.path + "?" + new URLSearchParams({
    workspaceId: platform, resourceId: agent.id, action: "agent:create"
  }));
  expect(audit.status).toBe(200);
  expect(apiContract.listAuditEvents.responses[200].parse(audit.body).data.items).toContainEqual(
    expect.objectContaining({ actorId: "user-alex", resourceId: agent.id, action: "agent:create" })
  );
});

test("preserves exact denial and independent workspace boundaries after switching", async ({ page, qaOrigin }) => {
  await openOwner(page, qaOrigin);
  await switchTo(page, "James", "user-james");
  const selected = await request(page, profilesPath + "/agent-lambda-investigator");
  expect(selected.status).toBe(200);
  const runs = apiContract.startAgentRun.path.replace(":id", platform);
  expect((await request(page, runs, {
    agentProfileId: "agent-knowledge-assistant", idempotencyKey: "qa-devui-james-knowledge", knowledgeQuestion: { question: knowledgeQuestion }
  })).status).toBe(403);
  expect((await request(page, profilesPath.replace(platform, "workspace-cloud"))).status).toBe(403);
  await returnToOwner(page);
  await chooseScenario(page, "lambda-investigation");
  await submitLogin(page, ownerEmail);
  await expectUser(page, "user-olivia", "QA Owner");
  await switchTo(page, "James", "user-james");
  const investigation = apiContract.startInvestigation.path.replace(":id", platform);
  expect((await request(page, investigation, {
    agentProfileId: "agent-lambda-investigator", idempotencyKey: "qa-devui-james-lambda", investigation: { question: durationQuestion }
  })).status).toBe(202);
  await switchTo(page, "Thomas", "user-thomas");
  expect((await request(page, profilesPath + "/agent-lambda-investigator")).status).toBe(403);
  await switchTo(page, "Priya", "user-priya");
  await workspace(page, "Repository Intelligence");
  expect((await request(page, profilesPath.replace(platform, "workspace-qa-repository"))).status).toBe(200);
  expect((await request(page, profilesPath)).status).toBe(403);
  await returnToOwner(page);
  await chooseScenario(page, "knowledge-assistant");
});

test("removes old requests, workspace and deep link before login and ignores a concurrent click", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  await switchTo(page, "Daniel", "user-daniel");
  await workspace(page, "Platform Engineering Agents");
  await arm(page, "agents", profilesPath, "GET", "after");
  await navigate(page, "Agents");
  await entered(page, "agents");
  await arm(page, "notification poll", notificationsPath, "GET", "after");
  await arm(page, "creation", profilesPath, "POST", "after");
  await page.getByRole("textbox", { name: "Agent name" }).fill("Previous realm agent");
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  await entered(page, "creation");
  await entered(page, "notification poll");
  await page.evaluate(() => history.replaceState(null, "", "/#/source?id=workspace-checkout&documentId=private-document&revisionId=private-revision&chunkId=private-chunk"));
  await arm(page, "logout", logoutPath, "POST", "before");
  await arm(page, "login", loginPath, "POST", "after");
  await openPanel(page);
  await devui(page).getByRole("tab", { name: "Users" }).click();
  const loginCalls = await page.evaluate(path => window.qaBarrier.count("POST", path), loginPath);
  await devui(page).getByRole("button", { name: "Switch to Emma" }).evaluate(button => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await entered(page, "logout");
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("Switching session…");
  expect(new URL(page.url()).hash).toBe("");
  await release(page, "logout");
  await entered(page, "login");
  await expect(page.getByRole("navigation", { name: "Main navigation" })).toHaveCount(0);
  await release(page, "login");
  await expectUser(page, "user-emma", "Emma");
  await release(page, "agents");
  await release(page, "creation");
  await release(page, "notification poll", "denied");
  await expect(page.getByRole("combobox", { name: "Workspace", exact: true })).toHaveValue("");
  await expect(page.getByRole("heading", { name: "Platform overview" })).toBeVisible();
  await expect(page.getByText("Previous realm agent")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Notifications, .* unread/ })).toHaveCount(0);
  await expect(page.getByText("private-document")).toHaveCount(0);
  expect((await request(page, profilesPath)).status).toBe(403);
  expect(await page.evaluate(path => window.qaBarrier.count("POST", path), loginPath)).toBe(loginCalls + 1);
  await switchTo(page, "Daniel", "user-daniel");
  const after = await request(page, profilesPath);
  expect(apiContract.listAgents.responses[200].parse(after.body).data).toContainEqual(
    expect.objectContaining({ name: "Previous realm agent" })
  );
});

test("retires an old private execution stream across the handoff", async ({ page, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "The Fastify composition serves the physical execution stream.");
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  await switchTo(page, "Daniel", "user-daniel");
  await workspace(page, "Platform Engineering Agents");
  await selectAgent(page, "knowledge");
  await arm(page, "old stream", apiContract.readRunEvents.path.replace(":id", platform), "GET", "before");
  await sendQuestion(page, knowledgeQuestion);
  await entered(page, "old stream");
  await switchTo(page, "Emma", "user-emma");
  expect(await page.evaluate(() => window.qaBarrier.aborted("old stream"))).toBe(true);
  await release(page, "old stream", "denied");
  await expect(page.getByRole("region", { name: "Execution interaction" })).toHaveCount(0);
  await expect(page.getByText(knowledgeQuestion, { exact: true })).toHaveCount(0);
  await expectUser(page, "user-emma", "Emma");
});

test("reconciles logout and login failures through the current cookie session", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  await arm(page, "failed logout", logoutPath, "POST", "before");
  await openPanel(page);
  await devui(page).getByRole("button", { name: "Switch to Daniel" }).click();
  await entered(page, "failed logout");
  await release(page, "failed logout", "fail");
  await expect(page.getByText(/Sign-out could not be confirmed/)).toBeVisible();
  await expectUser(page, "user-olivia", "QA Owner");

  await arm(page, "ambiguous login", loginPath, "POST", "after");
  await openPanel(page);
  await devui(page).getByRole("button", { name: "Switch to Daniel" }).click();
  await entered(page, "ambiguous login");
  await release(page, "ambiguous login", "fail");
  await expectUser(page, "user-daniel", "Daniel");

  await arm(page, "rejected login", loginPath, "POST", "before");
  await openPanel(page);
  await devui(page).getByRole("button", { name: "Return to QA Owner" }).click();
  await entered(page, "rejected login");
  await release(page, "rejected login", "fail");
  await expect(page.getByText(/Fixture sign-in failed/)).toBeVisible();
  await expect(page.getByLabel("Email")).toHaveValue(ownerEmail);
  expect((await request(page, me)).status).toBe(401);
});

for (const operation of ["login", "logout"] as const) {
  test(`keeps sign-in unavailable while Simulated ${operation} response headers are held`, async ({ page, qaOrigin }, info) => {
    test.skip(info.project.name !== "simulated", "Simulated exercises Fastify Set-Cookie delivery.");
    await openOwner(page, qaOrigin);
    if (operation === "logout") await switchTo(page, "Daniel", "user-daniel");
    await openPanel(page);

    const upstream = await http.newContext();
    const path = operation === "login" ? loginPath : logoutPath;
    const pattern = "**" + path;
    let releaseDelivery!: () => void;
    const delivery = new Promise<void>(resolve => { releaseDelivery = resolve; });
    let requests = 0;
    let preparedAt = 0;
    let status: number | undefined;
    let setsCookies = false;
    const hold = async (route: Route) => {
      requests++;
      const incoming = route.request();
      const data = incoming.postDataBuffer();
      const response = await upstream.fetch(incoming.url(), {
        method: incoming.method(),
        headers: await incoming.allHeaders(),
        ...(data && { data })
      });
      setsCookies = response.headersArray().some(header => header.name.toLowerCase() === "set-cookie");
      preparedAt = Date.now();
      status = response.status();
      await delivery;
      if (operation === "login") await route.fulfill({ response });
      else await route.abort("failed");
    };

    await page.route(pattern, hold);
    try {
      await devui(page).getByRole("button", {
        name: operation === "login" ? "Switch to Daniel" : "Return to QA Owner"
      }).click();
      await expect.poll(() => status).toBe(operation === "login" ? 200 : 204);
      expect(setsCookies).toBe(true);
      expect((await request(page, me)).status).toBe(401);
      const progress = page.getByRole("status").filter({ hasText: "Switching session" });
      await expect(progress).toBeVisible();
      // Keep response headers held through the former mutation deadline.
      await expect.poll(() => Date.now() - preparedAt, { timeout: 15_000 }).toBeGreaterThan(12_000);
      await expect(progress).toBeVisible();
      await expect(page.locator(".profile-menu summary")).toHaveCount(0);
      await expect(launcher(page)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
      expect(requests).toBe(1);
    } finally {
      releaseDelivery();
      await page.unrouteAll({ behavior: "wait" });
      await upstream.dispose();
    }

    if (operation === "login") {
      await expectUser(page, "user-daniel", "Daniel");
    } else {
      await expect(page.getByText(/sign-out response could not be confirmed/)).toBeVisible();
      expect((await request(page, me)).status).toBe(401);
      await submitLogin(page, "emma@example.test");
      await expectUser(page, "user-emma", "Emma");
    }
  });
}

test("recovers safely after a current-user observation times out", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  await openPanel(page);
  await arm(page, "timed observation", me, "GET", "before");
  await devui(page).getByRole("button", { name: "Switch to Daniel" }).click();
  await entered(page, "timed observation");
  await expect.poll(() => page.evaluate(() => window.qaBarrier.aborted("timed observation")), { timeout: 15_000 }).toBe(true);
  await release(page, "timed observation");
  await expect(page.getByRole("button", { name: "Retry sign out" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await expectUser(page, "user-olivia");
  await page.getByRole("button", { name: "Retry sign out" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  expect((await request(page, me)).status).toBe(401);
  await submitLogin(page, "daniel@example.test");
  await expectUser(page, "user-daniel", "Daniel");
});

test("discards a delivered fixture response when a newer generation is active", async ({ page, browser, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "Only Simulated shares a generation across browser contexts.");
  await installFetchBarrier(page);
  const fixtureContext = apiContract.getQaFixtureContext.path;
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await openOwner(other, qaOrigin);
    await openOwner(page, qaOrigin);
    await openPanel(page);
    await devui(page).getByRole("button", { name: "Close DEVUI" }).click();
    await arm(page, "delivered context", fixtureContext, "GET", "after");
    await openPanel(page);
    await entered(page, "delivered context");
    // Keep a competing workspace poll from retiring the realm before the held fixture response is checked.
    const workspaces = "**" + apiContract.listWorkspaces.path;
    await page.route(workspaces, route => route.abort("failed"));
    const before = apiContract.health.responses[200].parse((await request(other, apiContract.health.path)).body);
    const generation = before.qa?.generation;
    expect(generation).toBeDefined();
    await chooseScenario(other, "new-organisation");
    const after = apiContract.health.responses[200].parse((await request(other, apiContract.health.path)).body);
    expect(after.qa?.generation).toBe((generation ?? 0) + 1);
    expect((await request(page, me)).status).toBe(401);

    const healthReads = () => page.evaluate(path => window.qaBarrier.count("GET", path), apiContract.health.path);
    const beforeDelivery = await healthReads();
    await release(page, "delivered context");
    await expect.poll(healthReads).toBeGreaterThan(beforeDelivery);
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await page.unroute(workspaces);
    await expect(launcher(page)).toHaveCount(0);
    expect((await request(page, me)).status).toBe(401);

    await submitLogin(page, ownerEmail);
    await expectUser(page, "user-olivia", "QA Owner");
    await openPanel(page);
    await expect(devui(page).getByRole("button", { name: "Switch to Daniel" })).toHaveCount(0);
    await devui(page).getByRole("tab", { name: "Debug" }).click();
    await expect(devui(page).locator("pre")).toContainText('"activeScenario": "new-organisation"');
    await expect(devui(page).locator("pre")).toContainText('"reason": "empty-scenario"');
    await devui(page).getByRole("button", { name: "Close DEVUI" }).click();
    await chooseScenario(page, "knowledge-assistant");
  } finally { await otherContext.close(); }
});

test("shows changed generation receipt and availability only after normal sign-in", async ({ page, qaOrigin }) => {
  await openOwner(page, qaOrigin);
  await chooseScenario(page, "new-organisation");
  expect((await request(page, me)).status).toBe(401);
  await submitLogin(page, ownerEmail);
  await expectUser(page, "user-olivia", "QA Owner");
  await openPanel(page);
  await expect(devui(page).getByRole("button", { name: "Switch to Daniel" })).toHaveCount(0);
  await devui(page).getByRole("tab", { name: "Debug" }).click();
  await expect(devui(page).locator("pre")).toContainText('"activeScenario": "new-organisation"');
  await expect(devui(page).locator("pre")).toContainText('"reason": "empty-scenario"');
  await devui(page).getByRole("button", { name: "Close DEVUI" }).click();
  await chooseScenario(page, "knowledge-assistant");
  await submitLogin(page, ownerEmail);
  await expectUser(page, "user-olivia", "QA Owner");
  await openPanel(page);
  await expect(devui(page).getByRole("button", { name: "Switch to Daniel" })).toBeVisible();
  await devui(page).getByRole("tab", { name: "Debug" }).click();
  await expect(devui(page).locator("pre")).toContainText('"activeScenario": "knowledge-assistant"');
  await expect(devui(page).locator("pre")).toContainText("knowledge-review");
  await expect(devui(page).locator("pre")).not.toContainText("empty-scenario");
});

test("leaves negative fixtures on normal sign-in and requires a temporary password change", async ({ page, qaOrigin }) => {
  await openOwner(page, qaOrigin);
  await openPanel(page);
  await devui(page).getByRole("searchbox").fill("suspended");
  await expect(devui(page).getByText(/Suspended fixture/)).toBeVisible();
  await expect(devui(page).getByRole("button", { name: "Switch to Suspended User" })).toHaveCount(0);
  await devui(page).getByRole("button", { name: "Close DEVUI" }).click();
  await logout(page);
  await submitLogin(page, "suspended@example.test");
  await expect(page.getByLabel("Email")).toBeVisible();
  expect((await request(page, me)).status).toBe(401);
  await submitLogin(page, "temporary@example.test");
  await expect(page.getByRole("heading", { name: "Change your temporary password" })).toBeVisible();
  await expectUser(page, "user-temporary");
  expect((await request(page, profilesPath)).status).toBe(403);
  await expect(launcher(page)).toHaveCount(0);
  await page.getByLabel("Current password").fill(fixturePassword);
  await page.getByLabel("New password").fill("Synthetic-temporary-changed-2026!");
  await page.getByRole("button", { name: "Change password" }).click();
  await expectUser(page, "user-temporary", "Temporary User");
  expect((await request(page, profilesPath)).status).toBe(200);
});

test("cleans up a login result that cannot verify the intended current user", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  await arm(page, "login receipt", loginPath, "POST", "after");
  await openPanel(page);
  await devui(page).getByRole("button", { name: "Switch to Daniel" }).click();
  await entered(page, "login receipt");
  await arm(page, "verification", me, "GET", "after");
  await release(page, "login receipt");
  await entered(page, "verification");
  await release(page, "verification", "wrong");
  await expect(page.getByText(/intended QA session could not be confirmed/)).toBeVisible();
  expect((await request(page, me)).status).toBe(401);
});

test("rejects a delayed login across a concurrent generation replacement", async ({ page, browser, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "Only Simulated shares a generation across browser contexts.");
  await installFetchBarrier(page);
  await openOwner(page, qaOrigin);
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await openOwner(other, qaOrigin);
    await arm(page, "pending login", loginPath, "POST", "before");
    await openPanel(page);
    await devui(page).getByRole("button", { name: "Switch to Daniel" }).click();
    await entered(page, "pending login");
    await chooseScenario(other, "explicit-resource-denial");
    await release(page, "pending login");
    await expect(page.getByText(/intended QA session could not be confirmed/)).toBeVisible();
    expect((await request(page, me)).status).toBe(401);
    await submitLogin(other, ownerEmail);
    await expectUser(other, "user-olivia", "QA Owner");
    await chooseScenario(other, "knowledge-assistant");
  } finally { await otherContext.close(); }
});

test("keeps actual owner role and changed or suspended account credentials authoritative", async ({ page, qaOrigin }) => {
  await openOwner(page, qaOrigin);
  const change = (id: string, body: unknown) =>
    request(page, apiContract.updateUser.path.replace(":id", id), body, true, "PATCH");
  expect((await change("user-daniel", { organisationRole: "organisation-owner" })).status).toBe(200);
  await switchTo(page, "Daniel", "user-daniel");
  expect((await change("user-olivia", { organisationRole: "organisation-member" })).status).toBe(200);
  await returnToOwner(page);
  await openPanel(page);
  await expect(devui(page).getByText(/Signed in as QA Owner.*organisation member/su)).toBeVisible();
  expect((await request(page, apiContract.listDemoScenarios.path)).status).toBe(403);
  await switchTo(page, "Daniel", "user-daniel");
  expect((await change("user-olivia", { organisationRole: "organisation-owner" })).status).toBe(200);
  expect((await change("user-taylor", { status: "suspended" })).status).toBe(200);
  await returnToOwner(page);
  await openPanel(page);
  await devui(page).getByRole("button", { name: "Switch to Taylor" }).click();
  await expect(page.getByText(/Fixture sign-in failed/)).toBeVisible();
  expect((await request(page, me)).status).toBe(401);
  await submitLogin(page, ownerEmail);
  await expectUser(page, "user-olivia", "QA Owner");
  expect((await change("user-taylor", { status: "active" })).status).toBe(200);

  const rotated = "Synthetic-owner-rotated-2026!";
  await navigate(page, "Profile");
  await page.getByLabel("Current password").fill(fixturePassword);
  await page.getByLabel("New password").fill(rotated);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("heading", { name: "Profile", exact: true })).toHaveCount(0);
  await switchTo(page, "Daniel", "user-daniel");
  await openPanel(page);
  await devui(page).getByRole("button", { name: "Return to QA Owner" }).click();
  await expect(page.getByText(/Fixture sign-in failed/)).toBeVisible();
  expect((await request(page, me)).status).toBe(401);
  await submitLogin(page, ownerEmail, rotated);
  await expectUser(page, "user-olivia", "QA Owner");
  expect((await request(page, apiContract.changePassword.path, { currentPassword: rotated, newPassword: fixturePassword })).status).toBe(200);
  expect((await change("user-daniel", { organisationRole: "organisation-member" })).status).toBe(200);
});
