import { currentControlPin } from "./management-journeys";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { login, logout, loadScenario, navigate } from "./management-journeys";
import { durationQuestion, selectAgent, sendQuestion } from "./execution-journeys";
import { waitForAppReady } from "./readiness";
import type {} from "./protected-read-fixture";

async function setup(page: Page, info: TestInfo) {
  test.skip(info.project.name !== "simulated", "Native interrupts run in the simulated Fastify worker.");
  await page.goto("/");
  await waitForAppReady(page, info.project.name);
  await login(page, "daniel");
  await loadScenario(page, "lambda-investigation");
  const cookies = await page.context().cookies(), csrf = cookies.find(c => c.name === "agentcontext_csrf");
  if (!csrf) throw new Error("Expected an authenticated management session");
  const headers = { "x-csrf-token": csrf.value };
  const root = "/api/v1/workspaces/workspace-platform";
  const membership = await page.request.post(root + "/members", { headers, data: { email: "maya@example.test", role: "owner" } });
  expect(membership.status()).toBe(201);
  expect((await page.request.post(root + "/tool-policies", { headers, data: {
    name: "Review inventory for this investigation", status: "active", expiresAt: null,
    agentProfileId: "agent-lambda-investigator", subject: { kind: "members" }, scope: { kind: "any" },
    tool: { kind: "exact", id: "lambda-list", version: 2 }, effect: "approval-required"
  } })).status()).toBe(201);
  await selectAgent(page, "lambda");
  await sendQuestion(page, durationQuestion);
  await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
  return (await membership.json()).data.membership.id as string;
}
async function review(page: Page) {
  await navigate(page, "Executions");
  await page.getByRole("button", { name: "Review an operation" }).click();
  const select = page.getByLabel("Approval request");
  await expect(select.locator("option")).toHaveCount(2);
  await select.selectOption({ index: 1 });
  await expect(page.getByRole("heading", { name: "lambda-list@2" })).toBeVisible();
}
// Hold already validated API responses, including responses delivered after transport cancellation.
async function installBarriers(page: Page) {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 500));
  await page.evaluate(async () => {
    const path = "/tests/protected-read-fixture.ts";
    const module: typeof import("./protected-read-fixture") = await import(path);
    window.protectedReads = module.installProtectedReadBarriers();
  });
}
type ReadOp = "approvalList" | "approvalDetail" | "resolution";
const arm = (p: Page, op: ReadOp, id: string) => p.evaluate(([op, id]) => window.protectedReads.arm(op as ReadOp, id!), [op, id]);
const entered = (p: Page, id: string) => expect.poll(() => p.evaluate(key => window.protectedReads.state(key).entered, id)).toBe(true);
const focus = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event("focus")));
const aborted = (p: Page, id: string) => p.evaluate(key => window.protectedReads.state(key).aborted, id);
async function release(p: Page, id: string, outcome: "success" | "network" | "denied") {
  await p.evaluate(([id, outcome]) => window.protectedReads.release(id!, outcome as "success" | "network" | "denied"), [id, outcome]);
  await expect.poll(() => p.evaluate(key => window.protectedReads.state(key).completed, id)).toBe(true);
}
const preview = (p: Page) => p.getByRole("region", { name: "Approval detail" });
async function cleanup(page: Page) {
  await page.clock.resume();
  if (await page.getByRole("heading", { name: "Welcome back" }).isVisible()) await login(page, "daniel");
  await loadScenario(page, "healthy");
}

for (const failed of ["list denied", "detail denied", "list network"] as const)
test("approval disclosure invalidates both reads on " + failed, async ({ page }, info) => {
  await setup(page, info); await installBarriers(page);
  try {
    await review(page);
    await arm(page, "approvalList", "list"); await arm(page, "approvalDetail", "detail"); await focus(page);
    await entered(page, "list"); await entered(page, "detail");
    const invalid = failed === "detail denied" ? "detail" : "list", old = invalid === "list" ? "detail" : "list";
    await release(page, invalid, failed === "list network" ? "network" : "denied");
    await expect(preview(page)).toHaveCount(0);
    await expect(page.getByLabel("Approval request")).toHaveCount(0);
    expect(await aborted(page, old)).toBe(true);
    await release(page, old, "success");
    await expect(preview(page)).toHaveCount(0);
    await expect(page.getByLabel("Approval request")).toHaveCount(0);
    await arm(page, "approvalDetail", "fresh"); await focus(page); await entered(page, "fresh");
    await expect(preview(page)).toHaveCount(0);
    await release(page, "fresh", "success"); await expect(preview(page)).toContainText("lambda-list@2");
  } finally { await cleanup(page); }
});

test("approval disclosure permits an in-budget refresh to finish across polling intervals", async ({ page }, info) => {
  await setup(page, info); await installBarriers(page);
  try {
    await review(page);
    await page.clock.runFor(500);
    await arm(page, "approvalList", "list"); await arm(page, "approvalDetail", "detail"); await focus(page);
    await entered(page, "list"); await entered(page, "detail");
    await page.clock.runFor(1600);
    await expect(preview(page)).toHaveCount(0);
    expect(await aborted(page, "detail")).toBe(false);
    await release(page, "list", "success"); await expect(preview(page)).toHaveCount(0);
    await release(page, "detail", "success"); await expect(preview(page)).toContainText("lambda-list@2");
  } finally { await cleanup(page); }
});

for (const held of ["approvalList", "approvalDetail"] as const)
test("an overdue " + held + " cannot restore a withdrawn reviewer's preview or confirmation", async ({ page, browser, baseURL }, info) => {
  const membership = await setup(page, info);
  const context = await browser.newContext(baseURL ? { baseURL } : {});
  try {
    const reviewer = await context.newPage();
    await reviewer.goto("/"); await login(reviewer, "maya"); await installBarriers(reviewer);
    await navigate(reviewer, "Approval Inbox");
    const request = reviewer.getByRole("button", { name: /^g\d+-approval-/ });
    const id = await request.innerText();
    await request.click();
    const approve = reviewer.getByRole("button", { name: "Approve operation" });
    await approve.click();
    const confirmation = reviewer.getByRole("dialog", { name: "Confirm approval" });
    await expect(confirmation).toBeVisible();
    await arm(reviewer, held, "old"); await focus(reviewer); await entered(reviewer, "old");
    const base = "/api/v1/workspaces/workspace-platform";
    const csrf = (await page.context().cookies()).find(c => c.name === "agentcontext_csrf")!.value;
    const role = (role: "owner" | "viewer") => page.request.patch(base + "/members/" + membership, {
      headers: { "x-csrf-token": csrf }, data: { role }
    });
    expect((await role("viewer")).status()).toBe(204);
    expect([403, 404]).toContain((await reviewer.request.get(base + "/approvals/" + id)).status());
    await reviewer.clock.runFor(2000);
    await expect(preview(reviewer)).toHaveCount(0); await expect(confirmation).toHaveCount(0);
    const disclosure = await reviewer.evaluateHandle(() => {
      const state = { restored: false };
      new MutationObserver(() => {
        if (document.querySelector('[aria-label="Approval detail"], [role="dialog"]') ||
          document.body.textContent?.includes("Approve operation")) state.restored = true;
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
      return state;
    });
    await release(reviewer, "old", "success");
    await expect(preview(reviewer)).toHaveCount(0); await expect(approve).toHaveCount(0);
    expect(await disclosure.evaluate(s => s.restored)).toBe(false);
    expect(await aborted(reviewer, "old")).toBe(true);
    expect((await role("owner")).status()).toBe(204);
    await arm(reviewer, held, "fresh");
    await reviewer.clock.runFor(800); await entered(reviewer, "fresh");
    await expect(preview(reviewer)).toHaveCount(0);
    await release(reviewer, "fresh", "success");
    await expect(preview(reviewer)).toContainText("lambda-list@2");
    await expect(approve).toBeEnabled(); await expect(confirmation).toHaveCount(0);
  } finally { await context.close(); await loadScenario(page, "healthy"); }
});

for (const change of ["close", "workspace", "identity", "reset", "selection"] as const)
test("approval disclosure fences a delayed preview across " + change, async ({ page, request }, info) => {
  await setup(page, info);
  if (change === "selection") {
    await navigate(page, "Executions"); await selectAgent(page, "lambda"); await sendQuestion(page, durationQuestion);
    await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
  }
  await installBarriers(page);
  try {
    await navigate(page, "Executions"); await page.getByRole("button", { name: "Review an operation" }).click();
    const select = page.getByLabel("Approval request");
    await expect(select.locator("option")).toHaveCount(change === "selection" ? 3 : 2);
    await select.selectOption({ index: 1 }); await expect(preview(page)).toBeVisible();
    const oldTime = await preview(page).getByText(/Expires/).textContent();
    await arm(page, "approvalDetail", "old"); await focus(page); await entered(page, "old");
    if (change === "workspace") await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
    if (change === "close") await page.getByRole("button", { name: "Review an operation" }).click();
    if (change === "identity") { await page.clock.resume(); await logout(page); await login(page, "jordan"); }
    if (change === "selection") {
      await select.selectOption({ index: 2 });
      await expect(preview(page)).toBeVisible();
      await expect(preview(page)).not.toContainText(oldTime!);
    }
    if (change === "reset") {
      await page.clock.resume();
      expect((await request.post("/api/v1/auth/login", { data: { email: "olivia@example.test", password: "Synthetic-demo-password-2026!" } })).status()).toBe(200);
      const csrf = (await request.storageState()).cookies.find(c => c.name === "agentcontext_csrf")!.value;
      expect((await request.post("/api/v1/demo/scenarios/healthy/load", { headers: { "x-csrf-token": csrf }, data: await currentControlPin(request) })).status()).toBe(204);
      await focus(page); await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    }
    expect(await aborted(page, "old")).toBe(true);
    await release(page, "old", "success");
    if (change === "selection") await expect(preview(page)).not.toContainText(oldTime!);
    else await expect(preview(page)).toHaveCount(0);
  } finally { await cleanup(page); }
});

for (const timing of ["before resolution", "after commit"] as const)
test("approval disclosure clears reviewer actions when access changes " + timing, async ({ page, browser, baseURL }, info) => {
  const membership = await setup(page, info);
  const context = await browser.newContext(baseURL ? { baseURL } : {});
  try {
    const other = await context.newPage(); await other.goto("/"); await login(other, "maya"); await installBarriers(other);
    await review(other);
    const button = other.getByRole("button", { name: "Approve operation" });
    await expect(button).toBeVisible();
    if (timing === "after commit") {
      await arm(other, "resolution", "receipt"); await button.click(); await entered(other, "receipt");
    }
    const csrf = (await page.context().cookies()).find(c => c.name === "agentcontext_csrf")!.value;
    expect((await page.request.patch("/api/v1/workspaces/workspace-platform/members/" + membership, {
      headers: { "x-csrf-token": csrf }, data: { role: "viewer" }
    })).status()).toBe(204);
    if (timing === "before resolution") {
      const response = other.waitForResponse(r => r.url().endsWith("/resolve")); await button.click();
      expect([403, 404, 409]).toContain((await response).status());
    } else { await focus(other); await expect.poll(() => aborted(other, "receipt")).toBe(true); await release(other, "receipt", "success"); }
    await expect(preview(other)).toHaveCount(0); await expect(button).toHaveCount(0);
  } finally { await context.close(); await loadScenario(page, "healthy"); }
});

async function capture(page: Page, info: TestInfo, name: string, selector: string) {
  const path = info.outputPath(name + ".png");
  await page.locator(selector).screenshot({ path });
  await info.attach(name, { path, contentType: "image/png" });
}
test("a delayed approval preview cannot cross a workspace switch", async ({ page }, info) => {
  await setup(page, info);
  let entered!: () => void, release!: () => void, finished!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const done = new Promise<void>(resolve => { finished = resolve; });
  try {
    await navigate(page, "Executions");
    await page.getByRole("button", { name: "Review an operation" }).click();
    const select = page.getByLabel("Approval request");
    await expect(select.locator("option")).toHaveCount(2);
    await page.route("**/workspace-platform/approvals/*", async route => {
      const response = await route.fetch();
      try { entered(); await gate; await route.fulfill({ response }); }
      finally { finished(); }
    });
    await select.selectOption({ index: 1 }); await held;
    await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-cloud");
    release(); await done;
    await expect(page.getByRole("heading", { name: "lambda-list@2" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Approve operation" })).toHaveCount(0);
  } finally { release(); await loadScenario(page, "healthy"); }
});

for (const decision of ["approve", "deny", "cancel"] as const) test("native waiting execution · " + decision, async ({ page, browser, baseURL }, info) => {
  await setup(page, info);
  try {
    if (decision === "cancel") {
      await page.getByRole("button", { name: "Request cancellation" }).click();
      await expect(page.getByRole("status").filter({ hasText: /cancelled/ })).toBeVisible();
      await expect(page.locator(".run-result")).toHaveCount(0);
      return;
    }
    await page.getByRole("button", { name: "Disconnect progress" }).click();
    await page.getByRole("button", { name: "Reconnect progress" }).click();
    await expect(page.getByText(/Awaiting an independent decision/)).toBeVisible();
    await capture(page, info, "waiting-human", '[aria-label="Execution interaction"]');
    await review(page);
    await expect(page.getByText("An independent reviewer must decide this request.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve operation" })).toHaveCount(0);
    const history = page.locator(".clean-list button").filter({ hasText: "waiting-human" });
    await history.click();
    await page.getByText(/Execution trace \(/).click();
    const trace = page.locator("details[open]");
    await expect(trace.getByLabel("Correlated observations")).toContainText("in-progress");
    const identity = (await trace.locator("p").first().textContent())!.split(" · ")[0]!;
    const context = await browser.newContext(baseURL ? { baseURL } : {});
    try {
      const other = await context.newPage();
      await other.goto("/");
      await login(other, "maya");
      await review(other);
      await capture(other, info, "eligible-review", '[aria-label="Operation review"]');
      const saved = other.waitForResponse(response => response.url().endsWith("/resolve") && response.request().method() === "POST");
      await other.getByRole("button", { name: decision === "approve" ? "Approve operation" : "Deny for insufficient evidence" }).click();
      expect((await saved).status()).toBe(200);
    } finally { await context.close(); }
    if (decision === "deny") {
      await expect(page.getByRole("alert").filter({ hasText: "APPROVAL_DENIED" })).toBeVisible();
      await expect(page.locator(".run-result")).toHaveCount(0);
    } else {
      await expect(page.locator(".run-result")).toContainText("Milliseconds");
      await expect(trace).toContainText("approval-consumed");
      await expect(trace).toContainText(identity);
      await capture(page, info, "resumed-investigation", ".run-result");
      await navigate(page, "My Agents");
      await navigate(page, "Executions");
      await page.locator(".clean-list button").filter({ hasText: "succeeded" }).first().click();
      await expect(page.getByText(durationQuestion, { exact: true })).toBeVisible();
      await page.getByText(/Execution trace \(/).click();
      await expect(page.locator("details[open]")).toContainText(identity);
    }
    await logout(page);
    await login(page, "jordan");
    await navigate(page, "Executions");
    await page.getByRole("button", { name: "Review an operation" }).click();
    await expect(page.getByText("No visible approvals.")).toBeVisible();
  } finally { await loadScenario(page, "healthy"); }
});
