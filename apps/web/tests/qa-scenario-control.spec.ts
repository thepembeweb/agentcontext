import { expect, type Page } from "@playwright/test";
import { apiContract, type DemoScenarioId, type LabSnapshot } from "@agentcontext/contracts";
import { arm, entered, installFetchBarrier, release, test } from "./qa-devui-fixture";
import { durationQuestion, selectAgent, sendQuestion } from "./execution-journeys";
import { navigate } from "./management-journeys";
import { request, root } from "./trigger-journeys";

const owner = "qa-owner@example.test";
const changePath = apiContract.changeScenarioLab.path;
const listPath = apiContract.listDemoScenarios.path;
const loadPath = (id: string) => apiContract.loadDemoScenario.path.replace(":id", id);
const resetPath = apiContract.resetDemo.path;
const panel = (page: Page) => page.getByRole("complementary", { name: "Synthetic QA tools" });
const contents = (page: Page) => panel(page).getByRole("tabpanel");
const launcher = (page: Page) => page.getByRole("button", { name: "DEVUI", exact: true });
const clock = (page: Page) => contents(page).locator("time");
const lab = (page: Page) => page.getByRole("region", { name: "Scenario Lab", exact: true });
const pin = (state: LabSnapshot) => ({ expectedGeneration: state.generation, expectedRevision: state.revision });

async function loginOwner(page: Page, displayName = "QA Owner") {
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.getByLabel("Email", { exact: true }).fill(owner);
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-demo-password-2026!");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".profile-menu summary")).toHaveText(displayName);
}

async function tab(page: Page, name: string) {
  if (await launcher(page).getAttribute("aria-expanded") === "false") await launcher(page).click();
  await panel(page).getByRole("tab", { name, exact: true }).click();
  return contents(page);
}

async function persona(page: Page, name: "Daniel" | "QA Owner") {
  const users = await tab(page, "Users");
  await users.getByRole("button", { name: name === "Daniel" ? "Switch to Daniel" : "Return to QA Owner", exact: true }).click();
  await expect(page.locator(".profile-menu summary")).toHaveText(name);
}

async function reviewLoad(page: Page, id: typeof DemoScenarioId.options[number]) {
  const scenarios = await tab(page, "Scenarios");
  await scenarios.getByRole("combobox", { name: "Scenario", exact: true }).selectOption(id);
  await scenarios.getByRole("button", { name: "Load scenario", exact: true }).click();
  return page.getByRole("dialog", { name: "Load this shared scenario?" });
}

async function load(page: Page, id: typeof DemoScenarioId.options[number], displayName?: string) {
  await (await reviewLoad(page, id)).getByRole("button", { name: "Confirm load", exact: true }).click();
  await expect(launcher(page)).toHaveCount(0);
  expect((await request(page, apiContract.currentUser.path)).status).toBe(401);
  await loginOwner(page, displayName);
}

async function state(page: Page) {
  const response = await request(page, listPath);
  expect(response.status).toBe(200);
  return apiContract.listDemoScenarios.responses[200].parse(response.body).data;
}

test("uses the canonical library and confirms load and reset while retaining the configured profile and identities", async ({ page, qaOrigin }, info) => {
  await page.goto(qaOrigin);
  await loginOwner(page);
  const initial = await state(page);
  const view = await tab(page, "Scenarios");
  expect(await view.getByRole("combobox", { name: "Scenario", exact: true }).locator("option").evaluateAll(options =>
    options.map(option => (option as HTMLOptionElement).value))).toEqual(initial.scenarios.map(scenario => scenario.id));
  const dialog = await reviewLoad(page, "scout-anomaly");
  await expect(dialog).toContainText("Scheduled checkout anomaly");
  await expect(dialog).toContainText("generation " + initial.generation);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(view.getByText(/Configured profile variant/)).toContainText("Scheduled Scout and report");
  if (info.project.name === "mock") await expect(view.getByText(/Native execution for this journey/)).toBeVisible();
  expect(await state(page)).toEqual(initial);

  const changed = apiContract.updateUser.path.replace(":id", "user-olivia");
  const displayName = "QA Owner generation check";
  expect((await request(page, changed, { displayName }, true, "PATCH")).status).toBe(200);
  try {
    await load(page, "retrieval-regression", displayName);
    const replaced = await state(page);
    expect(replaced).toMatchObject({ current: "retrieval-regression", generation: initial.generation + 1, qa: { profileId: "full" } });
    const scenarios = await tab(page, "Scenarios");
    await expect(panel(page).getByText(/Configured profile full.*Active scenario retrieval-regression/)).toBeVisible();
    const reset = scenarios.getByRole("button", { name: "Reset current scenario", exact: true });
    await reset.click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await state(page)).toEqual(replaced);
    await reset.click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm reset", exact: true }).click();
    await loginOwner(page, displayName);
    expect(await state(page)).toMatchObject({ current: replaced.current, generation: replaced.generation + 1, now: replaced.now });
    const people = apiContract.listUsers.responses[200].parse((await request(page, apiContract.listUsers.path)).body).data;
    expect(people.find(person => person.id === "user-olivia")?.displayName).toBe(displayName);
    await load(page, "knowledge-assistant", displayName);
    expect((await state(page)).qa?.preparation.applied).toContain("knowledge-review");
  } finally {
    expect((await request(page, changed, { displayName: "QA Owner" }, true, "PATCH")).status).toBe(200);
  }
});

test("shares pending admission, clock and revision between the page and DEVUI", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await page.goto(qaOrigin);
  await loginOwner(page);
  await navigate(page, "Demo environment");
  await tab(page, "Clock");
  const initial = await state(page);
  await expect(clock(page)).toHaveText(initial.now);
  await expect(lab(page).locator("time")).toHaveText(initial.now);
  const pageAdvance = lab(page).getByRole("button", { name: "Advance 5 minutes", exact: true });
  const panelAdvance = contents(page).getByRole("button", { name: "Advance 5 minutes", exact: true });
  await expect(panelAdvance).toBeEnabled();
  await arm(page, "advance", changePath, "POST", "before");
  await page.evaluate(() => {
    const query = (scope: string) => [...document.querySelectorAll<HTMLButtonElement>(scope + " button")]
      .find(button => button.textContent?.trim() === "Advance 5 minutes")!;
    query('[aria-label="Scenario Lab"]').click();
    query('[aria-label="Synthetic QA tools"]').click();
  });
  await entered(page, "advance");
  await expect(pageAdvance).toBeDisabled();
  await expect(panelAdvance).toBeDisabled();
  await expect(lab(page).getByRole("button", { name: "Sign out to switch user" })).toBeDisabled();
  const users = await tab(page, "Users");
  await expect(users.getByRole("button", { name: "Switch to Daniel", exact: true })).toBeDisabled();
  await release(page, "advance");
  await tab(page, "Clock");
  expect(await page.evaluate(path => window.qaBarrier.count("POST", path), changePath)).toBe(1);

  let time = Date.parse(initial.now);
  const acknowledged = async (minutes: number) => {
    time += minutes * 60000;
    const target = new Date(time).toISOString();
    await expect(clock(page)).toHaveText(target);
    await expect(lab(page).locator("time")).toHaveText(target);
    const snapshot = await state(page);
    expect(snapshot.now).toBe(target);
    await expect(lab(page).locator("legend")).toContainText("Revision " + snapshot.revision);
  };
  await acknowledged(5);
  for (const [label, minutes] of [["15 minutes", 15], ["1 hour", 60], ["1 day", 1440]] as const) {
    await contents(page).getByRole("button", { name: "Advance " + label, exact: true }).click();
    await acknowledged(minutes);
  }
  const custom = contents(page).getByLabel("Custom minutes");
  const advance = contents(page).getByRole("button", { name: "Advance custom interval", exact: true });
  for (const invalid of ["0", "-1", "1.25", "1441"]) {
    await custom.fill(invalid);
    await expect(advance).toBeDisabled();
  }
  await custom.fill("7");
  await advance.click();
  await acknowledged(7);
  await custom.fill("1440");
  await advance.click();
  await acknowledged(1440);
  await expect(contents(page).getByRole("button", { name: "Advance to my next occurrence", exact: true })).toHaveCount(0);
});

test("changes finite and persistent faults and shows safe activity only to the actual owner", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await page.goto(qaOrigin);
  await loginOwner(page);
  await load(page, "retrieval-regression");
  const faults = await tab(page, "Faults");
  const options = faults.getByLabel("Provider fault").locator("option");
  expect(await options.allTextContents()).toEqual((await state(page)).supportedFaults);
  await faults.getByLabel("Provider fault").selectOption("model-refusal");
  await faults.getByLabel("Matching attempts").selectOption("2");
  await faults.getByRole("button", { name: "Activate fault", exact: true }).click();
  await expect(faults.getByText("model-refusal · 2 remaining")).toBeVisible();
  expect((await state(page)).activeFaults).toContainEqual({ id: "model-refusal", remaining: 2 });
  await faults.getByRole("button", { name: "Clear model-refusal", exact: true }).click();
  await expect(faults.getByRole("button", { name: "Clear model-refusal" })).toHaveCount(0);
  await faults.getByLabel("Matching attempts").selectOption("persistent");
  await faults.getByRole("button", { name: "Activate fault", exact: true }).click();
  await expect(faults.getByText("model-refusal · until cleared")).toBeVisible();
  await faults.getByRole("button", { name: "Clear all faults", exact: true }).click();
  await expect(faults.getByText("No active faults.")).toBeVisible();
  await faults.getByRole("button", { name: "Restore default faults", exact: true }).click();
  await expect(faults.getByText("retrieval-degradation · until cleared")).toBeVisible();
  expect((await state(page)).activeFaults).toEqual([{ id: "retrieval-degradation", remaining: null }]);
  const debug = await tab(page, "Debug");
  await expect(debug.locator("pre")).toContainText('"controlRevision"');
  await expect(debug.locator("pre")).toContainText('"recentControlActivity"');
  await expect(debug.getByRole("listitem").filter({ hasText: /defaults .*Generation .*Revision/ })).toBeVisible();
  await persona(page, "Daniel");
  const reads = await page.evaluate(path => window.qaBarrier.count("GET", path), listPath);
  for (const name of ["Scenarios", "Clock", "Faults"]) {
    const restricted = await tab(page, name);
    await expect(restricted.getByText(/Only organisation owners/)).toBeVisible();
    await expect(restricted.locator("fieldset")).toHaveCount(0);
  }
  await tab(page, "Debug");
  await expect(contents(page).locator("pre")).not.toContainText(/controlRevision|activeFaults|recentControlActivity/);
  expect(await page.evaluate(path => window.qaBarrier.count("GET", path), listPath)).toBe(reads);
  expect((await request(page, listPath)).status).toBe(403);
  await persona(page, "QA Owner");
});

test("rejects stale commands and confirmations across Simulated sessions without replay", async ({ page, browser, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "The server generation is shared across Simulated sessions.");
  await installFetchBarrier(page);
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await Promise.all([page.goto(qaOrigin), other.goto(qaOrigin)]);
    await Promise.all([loginOwner(page), loginOwner(other)]);
    await tab(page, "Clock");
    const before = await state(other);
    await arm(page, "stale-clock", changePath, "POST", "before");
    await contents(page).getByRole("button", { name: "Advance 5 minutes", exact: true }).click();
    await entered(page, "stale-clock");
    expect((await request(other, changePath, { ...pin(before), operation: "activate", rule: { id: "model-refusal", remaining: 1 } })).status).toBe(200);
    const response = page.waitForResponse(result => new URL(result.url()).pathname === changePath && result.request().method() === "POST");
    await release(page, "stale-clock");
    expect((await response).status()).toBe(409);
    await expect(contents(page).getByRole("alert")).toContainText("Scenario controls changed");
    const changed = await state(other);
    expect(changed.now).toBe(before.now);
    expect(changed.revision).toBe(before.revision + 1);
    expect(await page.evaluate(path => window.qaBarrier.count("POST", path), changePath)).toBe(1);

    await tab(page, "Scenarios");
    await contents(page).getByRole("button", { name: "Reset current scenario" }).click();
    expect((await request(other, changePath, { ...pin(changed), operation: "advance", milliseconds: 60000 })).status).toBe(200);
    await page.getByRole("dialog").getByRole("button", { name: "Confirm reset" }).click();
    await expect(contents(page).getByRole("alert")).toContainText(/Review the current state and retry/);
    expect(await page.evaluate(path => window.qaBarrier.count("POST", path), resetPath)).toBe(0);

    const pending = await reviewLoad(page, "retrieval-regression");
    await expect(pending).toBeVisible();
    await load(other, "knowledge-assistant");
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await expect(pending).toHaveCount(0);
    const current = await state(other);
    expect(current.generation).toBe(before.generation + 1);
    expect((await request(other, resetPath, pin(changed))).status).toBe(409);
    expect((await request(page, resetPath, pin(changed))).status).toBe(401);
    expect(await state(other)).toEqual(current);
  } finally { await otherContext.close(); }
});

test("reconciles a lost replacement response and retires both control surfaces", async ({ page, qaOrigin }) => {
  await installFetchBarrier(page);
  await page.goto(qaOrigin);
  await loginOwner(page);
  await navigate(page, "Demo environment");
  await expect(lab(page).getByRole("heading", { name: "Scenario library" })).toBeVisible();
  const path = loadPath("retrieval-regression");
  const before = await state(page);
  const dialog = await reviewLoad(page, "retrieval-regression");
  await arm(page, "lost-load", path, "POST", "after");
  await dialog.getByRole("button", { name: "Confirm load" }).click();
  await entered(page, "lost-load");
  await release(page, "lost-load", "fail");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(lab(page)).toHaveCount(0);
  await expect(launcher(page)).toHaveCount(0);
  expect((await request(page, apiContract.currentUser.path)).status).toBe(401);
  expect(await page.evaluate(path => window.qaBarrier.count("POST", path), path)).toBe(1);
  await loginOwner(page);
  expect(await state(page)).toMatchObject({ generation: before.generation + 1, current: "retrieval-regression" });
});

test("discards a delayed clock receipt after an independent generation replacement", async ({ page, browser, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "The server generation is shared across Simulated sessions.");
  await installFetchBarrier(page);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await Promise.all([page.goto(qaOrigin), other.goto(qaOrigin)]);
    await Promise.all([loginOwner(page), loginOwner(other)]);
    await tab(page, "Clock");
    await arm(page, "late-clock", changePath, "POST", "after");
    await contents(page).getByRole("button", { name: "Advance 5 minutes", exact: true }).click();
    await entered(page, "late-clock");
    const changed = await state(other);
    await arm(page, "late-state", listPath, "GET", "after");
    await entered(page, "late-state");
    await load(other, "knowledge-assistant");
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(await page.evaluate(() => window.qaBarrier.aborted("late-state"))).toBe(true);
    await release(page, "late-state");
    await release(page, "late-clock");
    await loginOwner(page);
    await tab(page, "Clock");
    const next = await state(page);
    expect(next.generation).toBe(changed.generation + 1);
    await expect(clock(page)).toHaveText(next.now);
    await expect(contents(page).getByText(/Acknowledged advance/)).toHaveCount(0);
  } finally { await context.close(); }
});

test("shows native Scout evidence and advances only an authorised next occurrence", async ({ page, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "Native Scout execution requires the Simulated graph.");
  await page.goto(qaOrigin);
  await loginOwner(page);
  await load(page, "scout-anomaly");
  await tab(page, "Clock");
  await expect(clock(page)).toHaveText("2026-01-15T13:00:00.000Z");
  await expect(contents(page).getByRole("button", { name: "Advance to my next occurrence" })).toHaveCount(0);
  await contents(page).getByRole("button", { name: "Advance 15 minutes", exact: true }).click();
  await expect(clock(page)).toHaveText("2026-01-15T13:15:00.000Z");
  await persona(page, "Daniel");

  const triggersPath = apiContract.listTriggers.path.replace(":id", "workspace-platform");
  const [trigger] = apiContract.listTriggers.responses[200].parse((await request(page, triggersPath)).body).data;
  if (!trigger?.input) throw new Error("Expected Daniel's visible Scout trigger");
  await navigate(page, "Scouts");
  await page.getByLabel("Monitoring schedule", { exact: true }).selectOption(trigger.id);
  await expect(page.getByRole("heading", { name: "Open episode" })).toBeVisible();
  const scoutPath = root + "/triggers/" + trigger.id + "/scout";
  const scout = apiContract.inspectScout.responses[200].parse((await request(page, scoutPath)).body).data;
  expect(scout.readings).toHaveLength(1);
  expect(scout.episodes).toMatchObject([{ state: "open" }]);
  await page.getByRole("button", { name: "Inspect execution" }).first().click();
  await expect(page.getByRole("heading", { name: "Lambda measurement evidence" })).toBeVisible();

  await persona(page, "QA Owner");
  const current = await state(page);
  const next = { ...pin(current), operation: "advance-next", workspaceId: "workspace-platform",
    triggerId: trigger.id, expectedTriggerRevision: trigger.revision };
  expect([403, 404]).toContain((await request(page, changePath, next)).status);
  expect((await state(page)).now).toBe(current.now);
  const person = apiContract.updateUser.path.replace(":id", "user-daniel");
  expect((await request(page, person, { organisationRole: "organisation-owner" }, true, "PATCH")).status).toBe(200);
  try {
    await persona(page, "Daniel");
    await tab(page, "Clock");
    await contents(page).getByRole("button", { name: "Advance to my next occurrence", exact: true }).click();
    await expect(clock(page)).toHaveText("2026-01-15T13:30:00.000Z");
    await expect.poll(async () => {
      const result = await request(page, scoutPath);
      return apiContract.inspectScout.responses[200].parse(result.body).data.readings.length;
    }).toBe(2);
  } finally {
    await persona(page, "QA Owner");
    expect((await request(page, person, { organisationRole: "organisation-member" }, true, "PATCH")).status).toBe(200);
  }
});

async function investigation(page: Page, previous: string[] = []) {
  const runs = async () => apiContract.listAgentRuns.responses[200].parse(
    (await request(page, apiContract.listAgentRuns.path.replace(":id", "workspace-platform"))).body).data.runs;
  await selectAgent(page, "lambda");
  await page.getByText("Investigation scope and UTC windows", { exact: true }).click();
  await page.getByRole("combobox", { name: "Region", exact: true }).selectOption("eu-west-1");
  await page.getByRole("combobox", { name: "Function", exact: true }).selectOption({ label: "arn:aws:lambda:eu-west-1:000000000000:function:checkout · eu-west-1" });
  await sendQuestion(page, durationQuestion);
  await expect.poll(async () => (await runs()).find(run => !previous.includes(run.id))?.status, { timeout: 20000 })
    .toMatch(/^(failed|succeeded)$/);
  return (await runs()).find(run => !previous.includes(run.id))!;
}

async function metricsAttempts(page: Page, id: string) {
  const path = apiContract.readExecutionTrace.path.replace(":id", "workspace-platform").replace(":executionId", id);
  const trace = async (after?: string) => apiContract.readExecutionTrace.responses[200].parse(
    (await request(page, path + (after ? "?after=" + encodeURIComponent(after) : ""))).body).data;
  let current = await trace();
  const events = [...current.events];
  while (current.next) {
    current = await trace(current.next);
    events.push(...current.events);
  }
  const ids = events.flatMap(({ detail }) => detail.kind === "invocation" && detail.tool.id === "lambda-metrics" ? [detail.invocationId] : []);
  return events.flatMap(({ detail }) => detail.kind === "attempt" && ids.includes(detail.invocationId) ? [detail.state] : []);
}

test("retains failed metrics evidence after clearing an outage and running a fresh investigation", async ({ page, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "Native metrics calls require the Simulated graph.");
  await page.goto(qaOrigin);
  await loginOwner(page);
  await load(page, "connector-outage");
  const faults = await tab(page, "Faults");
  await expect(faults.getByText("metrics-unavailable · until cleared")).toBeVisible();
  await persona(page, "Daniel");
  const first = await investigation(page);
  expect(first.status).toBe("failed");
  const historicalAttempts = await metricsAttempts(page, first.id);
  expect(historicalAttempts).toContain("outcome-unknown");
  await persona(page, "QA Owner");
  await tab(page, "Faults");
  await faults.getByRole("button", { name: "Clear metrics-unavailable" }).click();
  await expect(faults.getByText("No active faults.")).toBeVisible();
  await faults.getByLabel("Provider fault").selectOption("metrics-latency");
  await faults.getByRole("button", { name: "Activate fault", exact: true }).click();
  await expect(faults.getByText("metrics-latency · 1 remaining")).toBeVisible();
  await persona(page, "Daniel");
  const recovered = await investigation(page, [first.id]);
  expect(recovered.status).toBe("succeeded");
  expect(await metricsAttempts(page, recovered.id)).toContain("succeeded");
  expect(await metricsAttempts(page, first.id)).toEqual(historicalAttempts);
  await persona(page, "QA Owner");
  const actual = await state(page);
  expect(actual.activeFaults).toEqual([]);
  expect(actual.activity.some(item => item.operation === "consumed metrics-latency")).toBe(true);
});

test("retires a pending control on owner demotion and denies the default owner after normal sign-in", async ({ page, browser, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "Owner demotion revokes sessions across one Simulated API.");
  await installFetchBarrier(page);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await Promise.all([page.goto(qaOrigin), other.goto(qaOrigin)]);
    await Promise.all([loginOwner(page), loginOwner(other)]);
    const role = (name: string, organisationRole: string, target = other) =>
      request(target, apiContract.updateUser.path.replace(":id", "user-" + name), { organisationRole }, true, "PATCH");

    expect((await role("daniel", "organisation-owner")).status).toBe(200);
    await persona(other, "Daniel");
    const faults = await tab(page, "Faults");
    await faults.getByLabel("Provider fault").selectOption("model-refusal");
    await arm(page, "demotion", changePath, "POST", "before");
    await faults.getByRole("button", { name: "Activate fault" }).click();
    await entered(page, "demotion");
    const before = await state(other);
    expect((await role("olivia", "organisation-member")).status).toBe(200);
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    expect(await page.evaluate(() => window.qaBarrier.aborted("demotion"))).toBe(true);
    await release(page, "demotion");
    expect((await request(page, apiContract.currentUser.path)).status).toBe(401);
    expect(await state(other)).toEqual(before);
    await loginOwner(page);
    await expect((await tab(page, "Faults")).getByText(/Only organisation owners/)).toBeVisible();
    expect((await request(page, changePath, { ...pin(before), operation: "clear-all" })).status).toBe(403);
    expect((await role("olivia", "organisation-owner")).status).toBe(200);
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await loginOwner(page);
    expect((await role("daniel", "organisation-member", page)).status).toBe(200);
  } finally { await context.close(); }
});
