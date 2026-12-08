import { expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { apiContract } from "@agentcontext/contracts";
import { arm, entered, installFetchBarrier, release, test } from "./qa-devui-fixture";
import { logout, navigate } from "./management-journeys";
import { request } from "./trigger-journeys";

const owner = "qa-owner@example.test";
const ownerPassword = "Synthetic-demo-password-2026!";
const launcher = (page: Page) => page.getByRole("button", { name: "DEVUI", exact: true });
const panel = (page: Page) => page.getByRole("complementary", { name: "Synthetic QA tools" });
const manual = (page: Page) => panel(page).getByRole("region", { name: "Manual QA", exact: true });
const fixturePath = apiContract.getQaFixtureContext.path;

async function signIn(page: Page, password = ownerPassword) {
  await page.getByLabel("Email", { exact: true }).fill(owner);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  if (password === ownerPassword) await expect(page.locator(".profile-menu summary")).toHaveText("QA Owner");
}

async function signOut(page: Page) {
  const close = panel(page).getByRole("button", { name: "Close DEVUI", exact: true });
  if (await close.count()) await close.click();
  await logout(page);
}

async function tab(page: Page, name: string) {
  await expect(launcher(page)).toBeVisible();
  if (await launcher(page).getAttribute("aria-expanded") === "false") await launcher(page).click();
  await panel(page).getByRole("tab", { name, exact: true }).click();
  return panel(page).getByRole("tabpanel");
}

async function choose(page: Page, id: string) {
  const qa = manual(page);
  await qa.getByRole("button", { name: "Tests", exact: true }).click();
  await qa.getByRole("searchbox", { name: "Search tests" }).fill(id);
  await qa.getByRole("button", { name: new RegExp("^" + id + " ·") }).click();
  await expect(qa.getByRole("heading", { name: new RegExp("^" + id + " ·") })).toBeVisible();
  return qa;
}

async function chooseJourney(page: Page, id: string) {
  const qa = manual(page);
  await qa.getByRole("button", { name: "Journeys", exact: true }).click();
  await qa.getByRole("searchbox", { name: "Search journeys" }).fill(id);
  await qa.getByRole("button", { name: new RegExp("^" + id + " ·") }).click();
  return qa;
}

async function start(page: Page) {
  await tab(page, "QA");
  const qa = manual(page);
  await qa.getByRole("button", { name: "Start QA session" }).click();
  await expect(qa.getByText("Local QA session", { exact: true })).toBeVisible();
}

async function add(page: Page, kind = "case") {
  const button = manual(page).getByRole("button", { name: "Add " + kind + " to session" });
  await button.click();
  await expect(button).toHaveCount(0);
}

async function save(page: Page, outcome: "pass" | "fail" | "blocked", notes: string, defect?: string, action: "Record outcome" | "Record rerun" = "Record outcome") {
  const qa = manual(page);
  await qa.getByRole("button", { name: action, exact: true }).click();
  await qa.getByRole("combobox", { name: "Manual outcome" }).selectOption(outcome);
  await qa.getByRole("textbox", { name: /Observation|Failure reason|Blocking reason/ }).fill(notes);
  if (defect) await qa.getByRole("textbox", { name: "Defect reference" }).fill(defect);
  if (outcome !== "blocked") await qa.getByRole("checkbox", { name: /I verified/ }).check();
  await qa.getByRole("button", { name: "Save outcome" }).click();
  await expect(qa.getByRole("button", { name: "Save outcome", exact: true })).toHaveCount(0);
  await expect(qa.getByText("Latest outcome · " + outcome[0]!.toUpperCase() + outcome.slice(1), { exact: true })).toBeVisible();
}

async function replaceScenario(page: Page, id: string) {
  const qa = await tab(page, "Scenarios");
  await qa.getByRole("combobox", { name: "Scenario", exact: true }).selectOption(id);
  await qa.getByRole("button", { name: "Load scenario", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm load", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  await signIn(page);
}

async function switchTo(page: Page, label: string, id: string) {
  const users = await tab(page, "Users");
  await users.getByRole("button", { name: "Switch to " + label, exact: true }).click();
  await expect(page.locator(".profile-menu summary")).toHaveText(label);
  const actor = await request(page, apiContract.currentUser.path);
  expect(apiContract.currentUser.responses[200].parse(actor.body).data.id).toBe(id);
}

test("discovers catalogue entries, records all case outcomes and downloads a safe report", async ({ page, qaOrigin }, info) => {
  await page.goto(qaOrigin);
  await signIn(page);
  await replaceScenario(page, "healthy");
  await start(page);
  const qa = manual(page);
  await qa.getByRole("combobox", { name: "Runtime" }).selectOption("outside");
  await qa.getByRole("combobox", { name: "Priority" }).selectOption("P1");
  await qa.getByRole("searchbox", { name: "Search tests" }).fill("QA-EXEC-004");
  await expect(qa.getByText("1 matching cases", { exact: true })).toBeVisible();
  await qa.getByRole("button", { name: /^QA-EXEC-004 ·/ }).click();
  await expect(qa.getByText(/Unsupported in DEVUI. Durable local, API-only/)).toBeVisible();
  await add(page);
  await qa.getByRole("button", { name: "Record outcome" }).click();
  await expect(qa.getByRole("combobox", { name: "Manual outcome" }).locator('option[value="pass"]')).toHaveAttribute("disabled", "");
  await qa.getByRole("button", { name: "Cancel", exact: true }).click();
  await save(page, "blocked", "Requires the durable integration fixture.");
  await qa.getByRole("button", { name: "Tests", exact: true }).click();
  await qa.getByRole("combobox", { name: "Runtime" }).selectOption(info.project.name);
  await qa.getByRole("combobox", { name: "Priority" }).selectOption("P0");
  await qa.getByRole("combobox", { name: "Feature" }).selectOption("Authentication");
  await qa.getByRole("combobox", { name: "Persona" }).selectOption("P-ORG-OWNER");
  await choose(page, "QA-AUTH-001");
  await expect(qa.getByText("Step 1 of 3", { exact: true })).toBeVisible();
  await expect(qa.getByText("Authentication fails and no workspace or account content is shown.")).toBeVisible();
  await qa.getByRole("button", { name: "Next step" }).click();
  await expect(qa.getByText("Step 2 of 3", { exact: true })).toBeVisible();
  await add(page);

  await signOut(page);
  const rejection = page.waitForResponse(response => new URL(response.url()).pathname === apiContract.login.path);
  await signIn(page, "qa-intentionally-wrong");
  expect((await rejection).status()).toBe(401);
  await expect(launcher(page)).toHaveCount(0);
  await signIn(page);
  await signOut(page);
  await expect(launcher(page)).toHaveCount(0);
  await signIn(page);
  await tab(page, "QA");
  await choose(page, "QA-AUTH-001");
  const recorded = apiContract.getQaFixtureContext.responses[200].parse((await request(page, fixturePath)).body).data;
  await save(page, "pass", "Expected rejection and subsequent sign-out observed.");

  await choose(page, "QA-AUTH-001");
  await qa.getByRole("button", { name: "Correct latest outcome" }).click();
  await qa.getByRole("textbox", { name: "Observation" }).fill("Expected wrong-password denial and session retirement observed.");
  await qa.getByRole("checkbox", { name: /I verified/ }).check();
  await qa.getByRole("button", { name: "Save outcome" }).click();
  await expect(qa.getByText("Attempt history (2)")).toBeVisible();

  await qa.getByRole("button", { name: "Tests", exact: true }).click();
  await qa.getByRole("combobox", { name: "Feature" }).selectOption("");
  await qa.getByRole("combobox", { name: "Priority" }).selectOption("");
  await qa.getByRole("combobox", { name: "Persona" }).selectOption("");
  await switchTo(page, "Daniel", "user-daniel");
  await tab(page, "QA");
  await choose(page, "QA-USR-001");
  await add(page);
  await save(page, "fail", "Synthetic mismatch\nAuthorization: Bearer fake-credential-value\n[bad](javascript:alert(1))\n<script>bad</script>", "QA-123");
  await choose(page, "QA-USR-002");
  await add(page);
  await qa.getByRole("button", { name: "Results", exact: true }).click();
  await expect(qa.getByText("Selected cases · 4 · Pass 1 · Fail 1 · Blocked 1 · Not run 1")).toBeVisible();
  await expect(qa.getByText("Recorded progress · 3/4")).toBeVisible();
  await qa.getByRole("combobox", { name: "Result outcome" }).selectOption("fail");
  await expect(qa.getByRole("button", { name: /^QA-USR-001 ·/ })).toBeVisible();
  await expect(qa.getByRole("button", { name: /^QA-AUTH-001 ·/ })).toHaveCount(0);

  const downloading = page.waitForEvent("download");
  await qa.getByRole("button", { name: "Download Markdown report" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^qa-run-[a-f0-9-]+\.md$/u);
  const report = await readFile((await download.path())!, "utf8");
  expect(report).toContain("Recorded progress · 3/4");
  expect(report).toContain("## Test cases");
  expect(report).toContain("QA-AUTH-001");
  expect(report).toContain("QA-EXEC-004");
  expect(report).toContain("Synthetic mismatch");
  expect(report).toContain("generation " + recorded.generation);
  expect(report).toContain("revision " + recorded.revision);
  expect(report).toMatch(/redacted/u);
  expect(report).not.toMatch(/fake-credential-value|javascript:|<script>|sessionToken|providerResponse/u);
});

async function evaluateTaylorAccess(page: Page, addMatchingAllow = false) {
  await panel(page).getByRole("button", { name: "Close DEVUI" }).click();
  await navigate(page, "Agents");
  await expect(page.getByRole("row").filter({ hasText: "Lambda Investigator" })).toBeVisible();
  await navigate(page, "Resource access");
  await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption({ label: "Lambda Investigator" });
  await page.getByRole("combobox", { name: "Subject", exact: true }).selectOption({ label: "Taylor" });
  await page.getByRole("combobox", { name: "Action", exact: true }).selectOption("agent:read");
  if (addMatchingAllow) {
    await page.getByRole("combobox", { name: "Effect", exact: true }).selectOption("allow");
    await page.getByRole("button", { name: "Add grant", exact: true }).click();
  }
  await expect(page.getByRole("row", { name: /user-taylor agent:read allow/u })).toBeVisible();
  await page.getByRole("button", { name: "Evaluate access", exact: true }).click();
  await expect(page.getByText(/^Denied:/u)).toBeVisible();
}

async function verifyRestrictedViews(page: Page) {
  await switchTo(page, "Taylor", "user-taylor");
  await navigate(page, "Agents");
  const agents = await request(page, apiContract.listAgents.path.replace(":id", "workspace-platform"));
  expect(agents.status).toBe(200);
  expect(JSON.stringify(agents.body)).not.toContain("agent-lambda-investigator");
  await expect(page.getByRole("row").filter({ hasText: "Lambda Investigator" })).toHaveCount(0);
  await switchTo(page, "Jordan", "user-jordan");
  const workspaces = await request(page, apiContract.listWorkspaces.path);
  expect(workspaces.status).toBe(200);
  expect(JSON.stringify(workspaces.body)).not.toContain("workspace-restricted");
}

test("tracks documented cross-role progress across real workspace and session transitions", async ({ page, qaOrigin }) => {
  await page.goto(qaOrigin);
  await signIn(page);
  await replaceScenario(page, "explicit-resource-denial");
  await switchTo(page, "Daniel", "user-daniel");
  await start(page);
  const qa = await chooseJourney(page, "UJ-025");
  await add(page, "journey");
  await expect(qa.getByRole("heading", { name: /Stage 1/ })).toBeVisible();
  await evaluateTaylorAccess(page, true);
  await tab(page, "QA");
  await chooseJourney(page, "UJ-025");
  await save(page, "pass", "Synthetic Daniel-only observation");
  await verifyRestrictedViews(page);
  await tab(page, "QA");
  await chooseJourney(page, "UJ-025");
  await qa.getByText("Attempt history (1)", { exact: true }).click();
  await expect(qa.getByText(/P-AGENT-OWNER \(user-daniel\)/u)).toBeVisible();
  await expect(qa.getByText("Private notes belong to the recording actor.")).toBeVisible();
  await expect(qa.getByText("Synthetic Daniel-only observation")).toHaveCount(0);
  await qa.getByRole("button", { name: "Next stage" }).click();
  await expect(qa.getByRole("heading", { name: /Stage 2/ })).toBeVisible();
  await save(page, "pass", "Expected access boundaries were observed through both sign-ins.");
  await qa.getByText("Attempt history (1)", { exact: true }).click();
  await expect(qa.getByRole("listitem").filter({ hasText: /P-VIEWER \(user-jordan\)/u })).toBeVisible();
  await qa.getByRole("button", { name: "Results", exact: true }).click();
  const complete = qa.getByText("2/2 stages recorded · All required stages manually passed");
  await expect(complete).toBeVisible();

  await switchTo(page, "Daniel", "user-daniel");
  await tab(page, "QA");
  await chooseJourney(page, "UJ-025");
  await qa.getByRole("button", { name: "Correct latest outcome", exact: true }).click();
  await qa.getByRole("textbox", { name: "Observation", exact: true }).fill("Corrected: the matching allow did not supersede the explicit deny.");
  await qa.getByRole("textbox", { name: "Defect reference", exact: true }).fill("QA-78");
  await qa.getByRole("checkbox", { name: /I verified/ }).check();
  await qa.getByRole("button", { name: "Save outcome", exact: true }).click();
  await qa.getByText("Attempt history (2)", { exact: true }).click();
  await expect(qa.getByText("Synthetic Daniel-only observation", { exact: true })).toBeVisible();
  await expect(qa.getByText(/Corrected: the matching allow/)).toBeVisible();
  await qa.getByRole("button", { name: "Results", exact: true }).click();
  await expect(complete).toBeVisible();

  const downloading = page.waitForEvent("download");
  await qa.getByRole("button", { name: "Download Markdown report", exact: true }).click();
  const report = await readFile((await (await downloading).path())!, "utf8");
  expect(report).toContain("Completion · All required stages manually passed");
  expect(report).toMatch(/Attempt 1 · Pass · initial · Execution (\d+)[\s\S]+Attempt 2 · Pass · correction · Execution \1\b/u);
  expect(report).toContain("Synthetic Daniel");

  await chooseJourney(page, "UJ-025");
  await evaluateTaylorAccess(page);
  await tab(page, "QA");
  await chooseJourney(page, "UJ-025");
  await save(page, "pass", "Rechecked the real grant decision.", undefined, "Record rerun");
  await expect(qa.getByText("Attempt history (3)", { exact: true })).toBeVisible();
  await qa.getByRole("button", { name: "Results", exact: true }).click();
  await expect(qa.getByText("2/2 stages recorded · Incomplete")).toBeVisible();

  await verifyRestrictedViews(page);
  await tab(page, "QA");
  await chooseJourney(page, "UJ-025");
  await qa.getByRole("button", { name: "Next stage" }).click();
  await save(page, "pass", "Both restricted views were verified again.", undefined, "Record rerun");
  await expect(qa.getByText("Attempt history (2)", { exact: true })).toBeVisible();
  await qa.getByRole("button", { name: "Results", exact: true }).click();
  await expect(complete).toBeVisible();

  await signOut(page);
  await signIn(page);
  await tab(page, "QA");
  await expect(qa.getByRole("button", { name: "Start QA session" })).toBeVisible();
  await expect(qa.getByText("Local QA session", { exact: true })).toHaveCount(0);
});

test("keeps old result provenance across fixture revision and ambiguous replacement", async ({ page, qaOrigin }, info) => {
  await installFetchBarrier(page);
  await page.goto(qaOrigin);
  await signIn(page);
  await start(page);
  const qa = await choose(page, "QA-AUTH-001");
  await add(page);
  await save(page, "blocked", "Waiting for the documented scenario.");
  const initial = apiContract.getQaFixtureContext.responses[200].parse((await request(page, fixturePath)).body).data;
  const clock = await tab(page, "Clock");
  await clock.getByRole("button", { name: "Advance 5 minutes", exact: true }).click();
  await expect.poll(async () => apiContract.getQaFixtureContext.responses[200].parse((await request(page, fixturePath)).body).data.revision)
    .toBeGreaterThan(initial.revision);
  await tab(page, "QA");
  await choose(page, "QA-AUTH-001");
  await expect(qa.getByText(/Fixture context changed since this session began/)).toBeVisible();
  await expect(qa.getByRole("button", { name: "Correct latest outcome" })).toHaveCount(0);
  await expect(qa.getByRole("button", { name: "Record rerun" })).toBeVisible();

  const scenarios = await tab(page, "Scenarios");
  await scenarios.getByRole("combobox", { name: "Scenario", exact: true }).selectOption("healthy");
  await scenarios.getByRole("button", { name: "Load scenario", exact: true }).click();
  const path = apiContract.loadDemoScenario.path.replace(":id", "healthy");
  const count = () => page.evaluate(path => window.qaBarrier.count("POST", path), path);
  const before = await count();
  let outage = false;
  let failedSessionReads = 0;
  if (info.project.name === "simulated") {
    // Start the outage at commit admission, before a background fixture read
    // can see the revoked cookie and retire the original realm independently.
    await page.route("**/api/**", route => {
      const request = route.request();
      const requestedPath = new URL(request.url()).pathname;
      if (request.method() === "POST" && requestedPath === path) outage = true;
      if (outage && request.method() === "GET") {
        if (requestedPath === apiContract.currentUser.path) failedSessionReads++;
        return route.abort("failed");
      }
      return route.continue();
    });
  }
  await arm(page, "lost-qa-report-context", path, "POST", "after");
  await page.getByRole("dialog").getByRole("button", { name: "Confirm load", exact: true }).click();
  await entered(page, "lost-qa-report-context");
  if (info.project.name === "simulated") {
    const health = apiContract.health.responses[200].parse(await (await page.request.get(qaOrigin + apiContract.health.path)).json());
    expect(health.qa?.generation).toBe(initial.generation + 1);
    expect((await page.request.get(qaOrigin + apiContract.currentUser.path)).status()).toBe(401);
  }
  await release(page, "lost-qa-report-context", "fail");

  if (info.project.name === "simulated") {
    const retry = page.getByRole("button", { name: "Check current session", exact: true });
    await expect(retry).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Download Markdown report" })).toHaveCount(0);
    await expect(retry).toBeEnabled();
    const previousFailures = failedSessionReads;
    await retry.click();
    await expect.poll(() => failedSessionReads).toBeGreaterThan(previousFailures);
    await expect(retry).toBeEnabled();
    expect(await count()).toBe(before + 1);
    outage = false;
    await retry.click();
  }
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(launcher(page)).toHaveCount(0);
  expect(await count()).toBe(before + 1);
  await signIn(page);
  await tab(page, "QA");
  await choose(page, "QA-AUTH-001");
  await expect(qa.getByText(/Runtime and recognized context match/)).toBeVisible();
  await qa.getByText("Attempt history (1)", { exact: true }).click();
  await expect(qa.getByText(new RegExp("Generation " + initial.generation + " · Revision " + initial.revision + " · P-ORG-OWNER"))).toBeVisible();
  await expect(qa.getByText("Waiting for the documented scenario.")).toBeVisible();
  await expect(qa.getByRole("button", { name: "Record rerun" })).toBeVisible();
});

test("rejects a result whose fixture revision changed behind its delivered read", async ({ page, browser, qaOrigin }, info) => {
  test.skip(info.project.name !== "simulated", "A second browser needs the shared Simulated QA runtime to change the revision.");
  await installFetchBarrier(page);
  await page.goto(qaOrigin);
  await signIn(page);
  await start(page);
  const qa = await choose(page, "QA-AUTH-001");
  await add(page);
  await qa.getByRole("button", { name: "Record outcome" }).click();
  await qa.getByRole("combobox", { name: "Manual outcome" }).selectOption("blocked");
  await qa.getByRole("textbox", { name: "Blocking reason", exact: true }).fill("Synthetic draft before a revision change.");

  const independent = await browser.newContext();
  try {
    const other = await independent.newPage();
    await other.goto(qaOrigin);
    await signIn(other);
    const clock = await tab(other, "Clock");
    const advance = clock.getByRole("button", { name: "Advance 5 minutes", exact: true });
    await expect(advance).toBeEnabled();
    const previous = apiContract.getQaFixtureContext.responses[200].parse((await request(other, fixturePath)).body).data;
    const holds = ["outcome-observation", "outcome-poll"];
    await page.evaluate(({ ids, path }) => {
      const form = document.querySelector(".qa-run-form");
      form?.addEventListener("submit", () => {
        for (const id of ids) window.qaBarrier.arm(id, path, "GET", "after");
      }, { once: true });
    }, { ids: holds, path: fixturePath });
    await qa.getByRole("button", { name: "Save outcome" }).click();
    await entered(page, holds[0]!);
    await advance.click();
    await expect.poll(async () => apiContract.getQaFixtureContext.responses[200].parse((await request(other, fixturePath)).body).data.revision)
      .toBeGreaterThan(previous.revision);
    for (const id of holds) await release(page, id);
    await expect(qa.getByText(/result was not saved|context could not be verified/i)).toBeVisible();
    await expect(qa.getByText("Latest outcome · Not run", { exact: true })).toBeVisible();
    await expect(qa.getByRole("button", { name: "Restart outcome form" })).toBeVisible();
  } finally {
    await independent.close();
  }
});


declare global {
  interface Window {
    qaWorkspaceCheck: { start(): void; entered: Promise<void>; resume(): void; done(): void };
  }
}

async function coordinateWorkspaceCheck(page: Page, button: ReturnType<Page["getByRole"]>) {
  await page.evaluate(async ({ workspaces, fixture }) => {
    const original = window.fetch.bind(window);
    let pollSignal: AbortSignal | undefined;
    let started = false;
    let initialRead = false;
    function gate() {
      let resolve!: () => void;
      const promise = new Promise<void>(release => { resolve = release; });
      return { promise, resolve };
    }
    const idle = gate();
    const entered = gate();
    const fixtureDelivery = gate();
    const pollDelivery = gate();
    window.qaWorkspaceCheck = {
      start() { started = true; },
      entered: entered.promise,
      resume: () => fixtureDelivery.resolve(),
      done: () => pollDelivery.resolve()
    };
    window.fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input, location.origin).pathname;
      if (path === workspaces) {
        const signal = init?.signal;
        if (!started && signal && !pollSignal) {
          pollSignal = signal;
          const response = await original(input, init);
          idle.resolve();
          return response;
        }
        if (started && signal === pollSignal) {
          // Keep the UI's ordinary cached selection in place during the operation.
          // The verifier uses its own composed signal and still reaches the API.
          await pollDelivery.promise;
          return original(input, init);
        }
        const response = await original(input, init);
        if (started && response.ok) initialRead = true;
        return response;
      }
      if (started && initialRead && path === fixture) {
        const response = await original(input, init);
        entered.resolve();
        await fixtureDelivery.promise;
        return response;
      }
      return original(input, init);
    };
    await idle.promise;
  }, { workspaces: apiContract.listWorkspaces.path, fixture: fixturePath });
  await button.evaluate(node => node.addEventListener("click", () => window.qaWorkspaceCheck.start(), { once: true }));
  return {
    entered: () => page.evaluate(() => window.qaWorkspaceCheck.entered),
    resume: () => page.evaluate(() => window.qaWorkspaceCheck.resume()),
    done: () => page.evaluate(() => window.qaWorkspaceCheck.done())
  };
}

for (const change of ["remove membership during recording", "reduce resource permissions during recording",
  "remove membership during export"] as const) {
  test("R01 rejects stale workspace verification when an administrator can " + change, async ({ page, browser, qaOrigin }, info) => {
    test.skip(info.project.name !== "simulated", "This authorization change requires a second genuine session against the shared Simulated API.");
    await page.goto(qaOrigin);
    await signIn(page);
    await replaceScenario(page, "healthy");
    await switchTo(page, "Alex", "user-alex");
    await start(page);
    const qa = await choose(page, "QA-USR-002");
    await add(page);
    await expect(qa.getByText(/Runtime and recognized context match/)).toBeVisible();

    const exportResult = change.endsWith("export");
    const resourceChange = change.startsWith("reduce");
    const originalNote = "Synthetic observation retained after a rejected export";
    let act;
    if (exportResult) {
      await save(page, "pass", originalNote);
      await qa.getByRole("button", { name: "Results", exact: true }).click();
      act = qa.getByRole("button", { name: "Download Markdown report" });
    } else {
      await qa.getByRole("button", { name: "Record outcome", exact: true }).click();
      await qa.getByRole("textbox", { name: "Observation", exact: true }).fill("This synthetic draft should remain unsaved.");
      await qa.getByRole("checkbox", { name: /I verified/ }).check();
      act = qa.getByRole("button", { name: "Save outcome", exact: true });
    }

    const fixture = async () => apiContract.getQaFixtureContext.responses[200].parse(
      await (await page.request.get(qaOrigin + fixturePath)).json()).data;
    const platform = async () => apiContract.listWorkspaces.responses[200].parse(
      await (await page.request.get(qaOrigin + apiContract.listWorkspaces.path)).json()).data.find(w => w.id === "workspace-platform");
    const first = await fixture();
    const allowed = await platform();
    expect(allowed?.access).toMatchObject({ membershipRole: "editor", canAccessResources: true, permissions: expect.arrayContaining(["agent:update"]) });

    const administrator = await browser.newContext();
    try {
      const other = await administrator.newPage();
      await other.goto(qaOrigin);
      await signIn(other);
      await switchTo(other, "Daniel", "user-daniel");
      await navigate(other, resourceChange ? "Workspace settings" : "Memberships");
      const changeControl = resourceChange ? other.getByRole("button", { name: "Archive workspace", exact: true }) :
        other.getByRole("row", { name: /Alex alex@example\.test/ }).getByRole("button", { name: "Remove", exact: true });
      await expect(changeControl).toBeEnabled();

      const downloads: string[] = [];
      page.on("download", download => downloads.push(download.suggestedFilename()));
      const held = await coordinateWorkspaceCheck(page, act);
      try {
        await act.click();
        await held.entered();
        other.once("dialog", dialog => void dialog.accept());
        await changeControl.click();
        if (resourceChange) {
          await expect.poll(platform).toMatchObject({ status: "archived", access: { membershipRole: "editor", canAccessResources: true } });
          expect((await platform())?.access.permissions).not.toContain("agent:update");
        } else {
          await expect.poll(platform).toBeUndefined();
        }
        expect(await fixture()).toMatchObject({ actorId: first.actorId, generation: first.generation, revision: first.revision });
        await held.resume();
        await expect(qa.getByText(/result was not saved or exported/i)).toBeVisible();
        expect(downloads).toEqual([]);
        if (!exportResult) await expect(qa.getByText("Latest outcome · Not run", { exact: true })).toBeVisible();
      } finally {
        await held.resume();
        await held.done();
      }

      if (exportResult) {
        await qa.getByText("Attempt history (1)", { exact: true }).click();
        await expect(qa.getByText(originalNote, { exact: true })).toBeVisible();
        await other.getByRole("button", { name: "Invite member" }).click();
        const invite = other.getByRole("dialog", { name: "Invite member" });
        await invite.getByRole("textbox", { name: "Email" }).fill("alex@example.test");
        await invite.getByRole("combobox", { name: "Workspace role" }).selectOption("editor");
        await invite.getByRole("button", { name: "Add member" }).click();
        await expect.poll(platform).toMatchObject({ access: { membershipRole: "editor", canAccessResources: true } });
        const picker = page.getByRole("combobox", { name: "Workspace", exact: true });
        await picker.selectOption("workspace-platform");
        const retry = page.waitForEvent("download");
        await act.click();
        const report = await readFile((await (await retry).path())!, "utf8");
        expect(report).toContain(originalNote);
        expect(report).toContain("Attempt 1 · Pass");
        expect(report).not.toContain("Attempt 2");
      }
    } finally {
      await administrator.close();
    }
  });
}

test("R01 discards an in-flight export after the workspace selection is retired", async ({ page, qaOrigin }) => {
  await page.goto(qaOrigin);
  await signIn(page);
  await start(page);
  const qa = await choose(page, "QA-AUTH-001");
  await add(page);
  await save(page, "blocked", "Waiting for the documented scenario.");
  await qa.getByRole("button", { name: "Results", exact: true }).click();
  const act = qa.getByRole("button", { name: "Download Markdown report", exact: true });
  const downloads: string[] = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));

  const held = await coordinateWorkspaceCheck(page, act);
  try {
    await act.click();
    await held.entered();
    const picker = page.getByRole("combobox", { name: "Workspace", exact: true });
    await picker.selectOption("workspace-cloud");
    await expect(picker).toHaveValue("workspace-cloud");
    await picker.selectOption("workspace-platform");
    await expect(picker).toHaveValue("workspace-platform");
    await held.resume();
    await expect(qa.getByText(/result was not saved or exported/i)).toBeVisible();
    expect(downloads).toEqual([]);
    await expect(qa.getByText("Latest outcome · Blocked", { exact: true })).toBeVisible();
  } finally {
    await held.resume();
    await held.done();
  }
});
