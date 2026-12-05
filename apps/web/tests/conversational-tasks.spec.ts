import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { AgentTaskConfigurationDto, apiContract, TaskCreateDto, TaskReviewDto } from "@agentcontext/contracts";
import { loadScenario, login, logout, navigate } from "./management-journeys";
import { governance, grantCheckout, request, root } from "./trigger-journeys";

const tasksPath = root + "/tasks";
const profile = "agent-lambda-investigator";
const question = "What is the configuration of checkout?";
const procedure = "review the checkout Lambda configuration and summarise its memory allocation, timeout settings and any missing evidence.";

const refreshFixture = "/tests/task-replacement-refresh-fixture.ts";
type TaskRefreshFixture = typeof import("./task-replacement-refresh-fixture");

function waitForProtectedReadCache(page: Page) {
  return page.evaluate(async url => (await import(url) as TaskRefreshFixture).watchTaskReads(), refreshFixture);
}

async function clickDuringProtectedRefresh(page: Page, button: Locator, change: "equivalent" | "revision" | "consent", check: () => Promise<void>) {
  await button.evaluate(async (element, { url, change }) =>
    (await import(url) as TaskRefreshFixture).refreshBeforeClick(element, change), { url: refreshFixture, change });
  try {
    await button.click();
    await check();
  } finally {
    expect(await page.evaluate(async ({ url, restore }) =>
      (await import(url) as TaskRefreshFixture).releaseTaskReads(restore), { url: refreshFixture, restore: change !== "equivalent" })).toBe(true);
  }
}


async function setup(page: Page) {
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "lambda-task-conversation");
  expect((await request(page, root + "/members", { email: "olivia@example.test", role: "editor" })).status).toBe(201);
  await logout(page); await login(page, "olivia");
  const access = await grantCheckout(page, "user-daniel");
  await logout(page); await login(page, "daniel");
  await openConversation(page);
  return access;
}

async function openConversation(page: Page) {
  await navigate(page, "My Agents");
  await page.getByRole("combobox", { name: "Agent profile", exact: true }).selectOption(profile);
  await expect(page.getByText("Ready to execute", { exact: true })).toBeVisible();
}

async function send(page: Page, message: string) {
  const input = page.getByRole("textbox", { name: "Question", exact: true });
  await input.fill(message);
  await input.press("Enter");
}

async function owned(page: Page) {
  return apiContract.listTasks.responses[200].parse((await request(page, tasksPath)).body).data;
}

async function loseCreationAcknowledgements(page: Page, count: number) {
  const submissions: ReturnType<typeof TaskCreateDto.parse>[] = [];
  let held = 0, released = 0;
  await page.exposeFunction("recordTaskConfirmation", (body: unknown) => { submissions.push(TaskCreateDto.parse(body)); });
  await page.exposeFunction("recordHeldConfirmation", () => { held++; });
  await page.evaluate(({ path, count }) => {
    const original = window.fetch;
    let lost = 0;
    window.fetch = async (input, init) => {
      if (typeof input !== "string" || !input.endsWith(path) || init?.method !== "POST" || typeof init.body !== "string") return original(input, init);
      const hooks = window as unknown as { recordTaskConfirmation(body: unknown): Promise<void>; recordHeldConfirmation(): Promise<void> };
      await hooks.recordTaskConfirmation(JSON.parse(init.body));
      const response = await original(input, init);
      if (lost < count && response.status === 201) {
        lost++;
        await new Promise<void>(resolve => {
          window.addEventListener("release-task-acknowledgement", () => resolve(), { once: true });
          void hooks.recordHeldConfirmation();
        });
        throw new TypeError("Synthetic lost acknowledgement");
      }
      return response;
    };
  }, { path: tasksPath, count });
  return { submissions, async release() {
    await expect.poll(() => held).toBe(++released);
    await page.evaluate(() => window.dispatchEvent(new Event("release-task-acknowledgement")));
  } };
}

async function expectAlternateUnavailable(page: Page, action: string) {
  await expect(page.getByRole("button", { name: action, exact: true })).toHaveCount(0);
  await send(page, "Review checkout configuration every 15 minutes.");
  await expect(page.getByText("Finish or dismiss the current proposal before starting another task.")).toBeVisible();
}

async function advance(page: Page, milliseconds: number) {
  const status = await request(page, apiContract.listDemoScenarios.path);
  const { generation, revision } = apiContract.listDemoScenarios.responses[200].parse(status.body).data;
  expect((await request(page, apiContract.changeScenarioLab.path, {
    operation: "advance", expectedGeneration: generation, expectedRevision: revision, milliseconds
  })).status).toBe(200);
}

test("reviews a weekday task, recovers its lost acknowledgement and edits a committed immutable version", async ({ page }, info) => {
  const access = await setup(page);
  try {
    await send(page, `Every weekday at 8 AM, ${procedure}`);
    const proposal = page.getByRole("article", { name: "Proposed agent task" });
    await expect(proposal).toBeFocused();
    await expect(proposal.getByLabel("IANA timezone")).toHaveValue("");
    await send(page, "Use Africa/Johannesburg");
    await expect(proposal.getByLabel("IANA timezone")).toHaveValue("Africa/Johannesburg");
    await expect(proposal.getByLabel("Investigation question")).toHaveValue(question);
    await expect(proposal.getByLabel("Investigation procedure")).toHaveValue(procedure);
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    await expect(proposal).toContainText("Weekdays at 08:00 · Africa/Johannesburg");
    await expect(proposal).toContainText(question);
    await expect(proposal).toContainText(procedure);
    await expect(proposal).toContainText("2026-01-16T06:00:00.000Z");
    if (process.env.AGENTCONTEXT_TASK_EVIDENCE === "1" && info.project.name === "simulated") {
      await proposal.screenshot({ path: "../../docs/screenshots/m5.13-task-review.png" });
    }
    expect(await owned(page)).toEqual([]);
    const confirm = proposal.getByRole("button", { name: "Confirm and activate" });
    await confirm.evaluate(button => (button as HTMLButtonElement).click());
    expect(await owned(page)).toEqual([]);

    const { submissions, release } = await loseCreationAcknowledgements(page, 1);
    await confirm.focus();
    await confirm.press("Enter");
    await expect(page.getByText("Confirming task creation…", { exact: true })).toBeVisible();
    await expect.poll(() => owned(page)).toHaveLength(1);
    await expect(page.getByRole("article", { name: "Committed agent task" })).toHaveCount(0);
    await expectAlternateUnavailable(page, "Save task as draft");
    await release();
    const recovery = page.getByRole("article", { name: "Task confirmation recovery" });
    await expect(recovery).toBeVisible();
    await expect(recovery).toContainText("Submitted action Confirm and activate");
    await expectAlternateUnavailable(page, "Save task as draft");
    expect(submissions).toHaveLength(1);
    await recovery.getByRole("button", { name: "Retry same confirmation" }).click();

    const card = page.getByRole("article", { name: "Committed agent task" });
    await expect(card).toContainText("active · Version 1");
    const [task] = await owned(page);
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toEqual(submissions[0]);
    expect(submissions[0]).toMatchObject({ activate: true, operationId: expect.stringMatching(/-activate$/u) });
    const path = tasksPath + "/" + task!.id;
    const history = async () => apiContract.listTaskRuns.responses[200].parse((await request(page, path + "/runs")).body).data;
    expect(await history()).toEqual([]);
    await logout(page); await login(page, "olivia");
    await advance(page, 18 * 60 * 60 * 1000 - 1);
    await logout(page); await login(page, "daniel");
    expect(await history()).toEqual([]);
    await logout(page); await login(page, "olivia");
    await advance(page, 1);
    await logout(page); await login(page, "daniel");
    await openConversation(page);
    await expect(card).toContainText("active · Version 1");
    await card.getByRole("button", { name: "View run history" }).click();
    await expect(card.getByRole("region", { name: "Task run history" })).toContainText("schedule · succeeded");
    const [run] = await history();
    expect(await history()).toHaveLength(1);
    const result = apiContract.getInvestigationResult.responses[200].parse((await request(page, root + "/investigations/" + run!.executionId + "/result")).body).data;
    expect(result.mode).toBe(info.project.name === "mock" ? "browser-replay" : "simulated-graph");
    expect(result.evidence).toHaveLength(info.project.name === "mock" ? 0 : 2);
    expect((await request(page, root + "/notifications")).body).toEqual({ data: { items: [], next: null, unread: 0 } });

    await send(page, "Change this task to run at 9 AM");
    const editor = page.getByRole("dialog", { name: "Task editor" });
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("button", { name: "Publish replacement version" })).toHaveCount(0);
    await editor.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(editor).toContainText("paused · Version 1 · Revision");
    await expect(editor.getByLabel("Local time")).toHaveValue("09:00");
    await editor.getByLabel("Investigation procedure").fill("Summarise the memory limit first.");
    await editor.getByRole("button", { name: "Review task configuration" }).click();
    await expect(editor.getByRole("button", { name: "Publish replacement version" })).toBeVisible();
    const publicationRequests: string[] = [];
    page.on("request", observed => {
      if (observed.method() === "POST" && observed.url().endsWith(path + "/versions")) publicationRequests.push(observed.postData() ?? "");
    });
    await editor.getByRole("button", { name: "Edit replacement" }).click();
    await editor.getByLabel("Investigation procedure").fill("Summarise the memory limit first, then the timeout and evidence gaps.");
    await expect(editor.getByRole("button", { name: "Publish replacement version" })).toHaveCount(0);
    expect(publicationRequests).toEqual([]);
    await waitForProtectedReadCache(page);
    const requests: Request[] = [];
    const recordReview = (request: Request) => {
      if (request.method() === "POST" && request.url().endsWith(tasksPath + "/review")) requests.push(request);
    };
    page.on("request", recordReview);
    try {
      await clickDuringProtectedRefresh(page, editor.getByRole("button", { name: "Review task configuration" }), "equivalent", async () => {
        await expect.poll(() => requests.length, { message: "Equivalent protected refresh permits one replacement review" }).toBe(1);
        await expect(editor.getByRole("button", { name: "Publish replacement version" })).toBeVisible();
        expect(requests).toHaveLength(1);
      });
    } finally { page.off("request", recordReview); }
    const reviewed = TaskReviewDto.parse(requests[0]!.postDataJSON());
    await editor.getByRole("button", { name: "Publish replacement version" }).click();
    await expect(card).toContainText("paused · Version 2");
    expect(publicationRequests).toHaveLength(1);
    expect(apiContract.versionTask.body.parse(JSON.parse(publicationRequests[0]!)).configuration).toEqual(reviewed.configuration);
    if (process.env.AGENTCONTEXT_TASK_EVIDENCE === "1" && info.project.name === "simulated") {
      await editor.evaluate(dialog => { dialog.scrollTop = 0; });
      await editor.screenshot({ path: "../../docs/screenshots/m5.13-task-editor.png" });
    }
    await editor.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(card).toContainText("active · Version 2");
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    const versions = apiContract.listTaskVersions.responses[200].parse((await request(page, path + "/versions")).body).data;
    expect(versions).toHaveLength(2);
    expect(versions[0]!.configuration.instructions).toBe(procedure);
    expect(versions[1]!.configuration).toEqual(reviewed.configuration);
    expect(await history()).toMatchObject([{ id: run!.id, taskVersionId: run!.taskVersionId }]);

    await logout(page); await login(page, "olivia");
    await advance(page, 60 * 60 * 1000);
    await logout(page); await login(page, "daniel");
    await expect.poll(history).toMatchObject([{ id: run!.id, taskVersionId: versions[0]!.id, status: "succeeded" },
      { taskVersionId: versions[1]!.id, status: "succeeded" }]);
    await logout(page); await login(page, "olivia");
    const consent = access.grants.find(grant => grant.principalId === "user-daniel" && grant.authorisation.kind === "background-consent")!;
    expect((await request(page, governance + "/grants/" + consent.id + "/revoke", { expectedRevision: access.revision })).status).toBe(200);
    await logout(page); await login(page, "daniel");
    await openConversation(page);
    await expect(page.getByText("Task unavailable.", { exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);
  } finally {
    if (await page.getByRole("dialog", { name: "Task editor" }).isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page, "healthy");
  }
});

test("retries a lost draft and restores the original confirmation without activating it", async ({ page }, info) => {
  await setup(page);
  try {
    await send(page, "Review checkout configuration every 15 minutes.");
    const proposal = page.getByRole("article", { name: "Proposed agent task" });
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    const { submissions, release } = await loseCreationAcknowledgements(page, 2);
    await proposal.getByRole("button", { name: "Save task as draft" }).click();
    await expect(page.getByText("Confirming task creation…", { exact: true })).toBeVisible();
    await expect.poll(() => owned(page)).toMatchObject([{ status: "draft", nextRunAt: null }]);
    await expectAlternateUnavailable(page, "Confirm and activate");
    await release();
    const recovery = page.getByRole("article", { name: "Task confirmation recovery" });
    await expect(recovery).toContainText("Submitted action Save task as draft");
    await expectAlternateUnavailable(page, "Confirm and activate");
    expect(submissions).toHaveLength(1);
    await recovery.getByRole("button", { name: "Retry same confirmation" }).click();
    await expect(page.getByText("Confirming task creation…", { exact: true })).toBeVisible();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[1]).toEqual(submissions[0]);
    expect(submissions[0]).toMatchObject({ activate: false, operationId: expect.stringMatching(/-draft$/u) });
    await release();
    await expect(recovery).toBeVisible();

    if (info.project.name === "simulated") await page.reload();
    else {
      await navigate(page, "Agents");
      await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
      await expect(recovery).toHaveCount(0);
    }
    await openConversation(page);
    await expect(recovery).toContainText("Submitted action Save task as draft");
    await expect(recovery.getByRole("button", { name: "Retry same confirmation" })).toHaveCount(0);
    await expect(page.getByRole("article", { name: "Committed agent task" })).toHaveCount(0);
    await recovery.getByRole("button", { name: "Check confirmation" }).click();
    const card = page.getByRole("article", { name: "Committed agent task" });
    await expect(card).toContainText("draft · Version 1");
    const [draft] = await owned(page);
    expect(submissions).toHaveLength(2);
    await logout(page); await login(page, "olivia");
    await advance(page, 30 * 60 * 1000);
    await logout(page); await login(page, "daniel");
    await openConversation(page);
    expect((await request(page, `${tasksPath}/${draft!.id}/runs`)).body).toEqual({ data: [] });
    await expect(card).toContainText("draft · Version 1");
    await card.getByRole("button", { name: "Activate draft" }).click();
    await expect(card).toContainText("active · Version 1");
    const after = await owned(page);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: draft!.id, triggerId: draft!.triggerId, currentVersionId: draft!.currentVersionId, status: "active" });
  } finally { await loadScenario(page, "healthy"); }
});

test("preserves a conditional version in the chat editor and delivers to its separate private destination", async ({ page }, info) => {
  await setup(page);
  try {
    await send(page, "Review checkout Lambda configuration every 15 minutes.");
    const proposal = page.getByRole("article", { name: "Proposed agent task" });
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    await proposal.getByRole("button", { name: "Save task as draft" }).click();
    const card = page.getByRole("article", { name: "Committed agent task" });
    await expect(card).toContainText("draft · Version 1");
    const [draft] = await owned(page);
    const path = tasksPath + "/" + draft!.id;
    const destination = apiContract.createNotificationConversation.responses[201]
      .parse((await request(page, root + "/notification-conversations", {})).body).data;
    const original = draft!.version!.configuration;
    const conditional = AgentTaskConfigurationDto.parse({ ...original, trigger: { ...original.trigger,
      schedule: { kind: "calendar", weekday: "weekdays", timeZone: "Africa/Johannesburg", localTime: "08:00" },
      investigation: { question: "What is the checkout Lambda duration?" } },
      condition: { kind: "all", predicates: [
        { kind: "threshold", metric: "lambda.duration.p95", operator: "gte", value: 0, unit: "ms" },
        { kind: "threshold", metric: "lambda.duration.p95", operator: "lte", value: 60_000, unit: "ms" }
      ] },
      notificationPolicy: { kind: "on_match", cooldownMinutes: 30, destination: { kind: "conversation", conversationId: destination.id },
        quietHours: { timeZone: "Africa/Johannesburg", start: "22:00", end: "07:00" } },
      stopRule: { kind: "after_match" }
    });
    expect((await request(page, path + "/versions", { generation: draft!.generation, expectedRevision: draft!.revision,
      expectedVersionId: draft!.currentVersionId, confirmed: true, configuration: conditional })).status).toBe(200);
    const versioned = apiContract.getTask.responses[200].parse((await request(page, path)).body).data;
    expect((await request(page, path + "/lifecycle", { generation: versioned.generation, expectedRevision: versioned.revision,
      expectedVersionId: versioned.currentVersionId, action: "resume" })).status).toBe(200);
    if (info.project.name === "simulated") await page.reload();
    else await navigate(page, "Agents");
    await openConversation(page);
    await expect(card).toContainText("active · Version 2");
    await expect(card).toContainText("Private notification conversation");
    await expect(card).toContainText("Lambda p95 duration");
    await card.getByRole("button", { name: "Open task editor" }).click();
    const editor = page.getByRole("dialog", { name: "Task editor" });
    await editor.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(editor.getByLabel("Repeat")).toHaveValue("weekdays");
    await editor.getByLabel("Local time").fill("08:05");
    const reviewRequest = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(tasksPath + "/review"));
    await editor.getByRole("button", { name: "Review task configuration" }).click();
    const reviewed = TaskReviewDto.parse((await reviewRequest).postDataJSON());
    expect(reviewed.configuration).toEqual({ ...conditional, trigger: { ...conditional.trigger,
      schedule: { ...conditional.trigger.schedule, localTime: "08:05" } } });
    await expect(editor).toContainText(destination.id);
    await expect(editor).toContainText("22:00–07:00 · Africa/Johannesburg");
    await expect(editor).toContainText("30 minutes");
    await expect(editor).toContainText("After the first match");
    const publication = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(path + "/versions"));
    await editor.getByRole("button", { name: "Publish replacement version" }).click();
    expect(apiContract.versionTask.body.parse((await publication).postDataJSON()).configuration).toEqual(reviewed.configuration);
    await expect(card).toContainText("paused · Version 3");
    const versions = apiContract.listTaskVersions.responses[200].parse((await request(page, path + "/versions")).body).data;
    expect(versions.map(v => v.configuration)).toEqual([original, conditional, reviewed.configuration]);
    await editor.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(card).toContainText("active · Version 3");
    await page.keyboard.press("Escape");

    await logout(page); await login(page, "olivia");
    await advance(page, (18 * 60 + 5) * 60_000);
    await logout(page); await login(page, "daniel");
    await openConversation(page);
    await expect(card).toContainText("completed · Version 3");
    await card.getByRole("button", { name: "View run history" }).click();
    await expect(card.getByRole("region", { name: "Task run history" })).toContainText("Condition match");
    const messages = root + "/notification-conversations/" + destination.id + "/messages";
    const delivered = async () => apiContract.listConversationNotifications.responses[200].parse((await request(page, messages)).body).data.items;
    await expect.poll(delivered).toMatchObject([{ notification: { taskVersionId: versions[2]!.id, delivery: { status: "delivered", attempts: 1 } } }]);
    const [message] = await delivered();
    await expect(page.getByText(message!.notification.content, { exact: true })).toHaveCount(0);
  } finally {
    if (await page.getByRole("dialog", { name: "Task editor" }).isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page, "healthy");
  }
});

test("integrated checkout watch links one committed chat message to its task, inbox and protected evidence", async ({ page }, info) => {
  await setup(page);
  const shot = async (locator: ReturnType<Page["locator"]>, name: string) => {
    if (process.env.AGENTCONTEXT_M511_EVIDENCE === "1" && info.project.name === "simulated")
      await locator.screenshot({ path: "../../docs/screenshots/m5.11-" + name + ".png" });
  };
  try {
    await logout(page); await login(page, "olivia");
    await navigate(page, "Demo environment");
    const guide = page.locator("details").filter({ has: page.getByText("Integrated showcase · Checkout reliability", { exact: true }) });
    await guide.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(guide.getByRole("heading", { name: "Schedule a private checkout watch" })).toBeVisible();
    await shot(guide, "showcase");
    await advance(page, 45 * 60000);
    await logout(page); await login(page, "daniel"); await openConversation(page);
    await send(page, "Notify me when checkout Lambda p95 exceeds 500 ms.");
    const panel = page.getByRole("article", { name: "Proposed agent task" });
    await expect(panel).toBeFocused();
    await expect(panel.getByLabel("Threshold (ms)")).toHaveValue("500");
    await send(page, "Every 15 minutes");
    const resource = panel.getByLabel("Lambda resource and region");
    await resource.selectOption((await resource.locator("option").filter({ hasText: "checkout · eu-west-1" }).getAttribute("value"))!);
    await expect(panel.getByLabel("Investigation question")).toHaveValue("How has duration changed for checkout?");
    await panel.getByRole("button", { name: "Use this My Agents conversation" }).click();
    await expect(panel.getByText(/Private notification conversation · notification-conversation/u)).toBeVisible();
    await shot(panel, "conditional-proposal");
    await panel.getByRole("button", { name: "Review task configuration" }).click();
    await expect(panel).toContainText("Review ready");
    await shot(panel, "review");
    expect(await owned(page)).toEqual([]);
    const triggers = async () => apiContract.listTriggers.responses[200].parse((await request(page, root + "/triggers")).body).data;
    const prior = await triggers();
    await panel.getByRole("button", { name: "Confirm and activate" }).click();
    const card = page.getByRole("article", { name: "Committed agent task" });
    await expect(card).toContainText("active · Version 1");
    await shot(card, "committed-card");
    const committed = await owned(page);
    expect(committed).toHaveLength(1);
    const task = committed[0]!;
    // Task-owned triggers are deliberately absent from the standalone Triggers surface.
    expect(await triggers()).toEqual(prior);
    const path = tasksPath + "/" + task.id;
    const versions = apiContract.listTaskVersions.responses[200].parse((await request(page, path + "/versions")).body).data;
    expect(versions).toMatchObject([{ id: task.currentVersionId, triggerId: task.triggerId, triggerVersion: 1 }]);
    const history = async () => apiContract.listTaskRuns.responses[200].parse((await request(page, path + "/runs")).body).data;
    const inbox = async () => apiContract.listTaskNotifications.responses[200].parse((await request(page, root + "/notifications")).body).data;
    const destination = apiContract.getInteractionDestination.responses[200].parse((await request(page, root + "/agents/" + profile + "/notification-destination")).body).data!;
    const messagesPath = root + "/notification-conversations/" + destination.id + "/messages";
    const messages = async () => apiContract.listConversationNotifications.responses[200].parse((await request(page, messagesPath)).body).data.items;
    for (const verdict of ["no-match", "match"]) {
      await logout(page); await login(page, "olivia"); await advance(page, 15 * 60000);
      await logout(page); await login(page, "daniel");
      await expect.poll(async () => (await history()).at(-1)?.conditionVerdict).toBe(verdict);
      if (verdict === "no-match") {
        expect(await inbox()).toEqual({ items: [], unread: 0, next: null });
        expect(await messages()).toEqual([]);
      }
    }
    await openConversation(page);
    const chat = page.getByRole("region", { name: "Delivered messages in this chat" });
    const delivered = chat.getByRole("article");
    await expect(delivered).toHaveCount(1);
    const [message] = await messages();
    expect(await inbox()).toMatchObject({ unread: 1, items: [{ id: message!.notificationId, delivery: { status: "delivered", attempts: 1 } }] });
    const runs = await history();
    expect(new Set(runs.map(run => run.executionId)).size).toBe(2);
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map(run => run.triggerId))).toEqual(new Set([task.triggerId]));
    const result = apiContract.getInvestigationResult.responses[200].parse((await request(page, root + "/investigations/" + message!.notification.executionId + "/result")).body).data;
    expect(result.mode).toBe(info.project.name === "mock" ? "browser-replay" : "simulated-graph");
    if (info.project.name === "simulated") expect(result.evidence.length).toBeGreaterThan(0);
    const capture = await request(page, root + "/artifacts/capture", { source: { kind: "lambda-investigation", executionId: message!.notification.executionId },
      idempotencyKey: "showcase-checkout-result", generation: task.generation });
    const artifact = apiContract.captureArtifact.responses[201].parse(capture.body).data;
    expect(artifact.version).toBe(1);
    await expect(delivered).toContainText(message!.notification.taskRunId);
    await shot(chat, "originating-message");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await chat.evaluate(element => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 720 });
    await delivered.getByRole("link", { name: "Inspect notification and delivery" }).click();
    await page.getByRole("button", { name: "Mark read" }).click();
    await expect.poll(async () => (await inbox()).unread).toBe(0);
    expect((await request(page, root + "/notifications/" + message!.notificationId + "/read", {})).status).toBe(200);
    await page.getByRole("link", { name: "Open private notification conversation" }).click();
    await page.getByRole("button", { name: "Open originating My Agents conversation" }).click();
    await expect(delivered).toHaveCount(1);
    if (info.project.name === "simulated") {
      await page.reload(); await openConversation(page); await expect(delivered).toHaveCount(1);
    }
    await logout(page); await login(page, "taylor");
    expect((await request(page, messagesPath)).status).toBe(404);
    expect((await request(page, path)).status).toBe(404);
    for (const evidence of [path + "/runs", root + "/notifications/" + message!.notificationId,
      root + "/investigations/" + message!.notification.executionId + "/result",
      root + "/agent-executions/" + message!.notification.executionId + "/trace", root + "/artifacts/" + artifact.artifactId + "/versions/1",
      root + "/agents/" + profile + "/configuration"]) {
      expect([403, 404]).toContain((await request(page, evidence)).status);
    }
    expect(await inbox()).toEqual({ next: null, unread: 0, items: [] });
    expect(await owned(page)).toEqual([]);
    const admission = await request(page, root + "/agent-executions", { agentProfileId: profile, idempotencyKey: "showcase-restricted",
      investigation: { question: "How has duration changed for checkout?", resource: "checkout", region: "eu-west-1" } });
    expect([403, 404]).toContain(admission.status);
    expect(apiContract.listAgentRuns.responses[200].parse((await request(page, root + "/agent-executions")).body).data.runs).toEqual([]);
    await page.evaluate(({ id, ws }) => { location.hash = "/conversation?" + new URLSearchParams({ id, ws }); }, { id: destination.id, ws: "workspace-platform" });
    await expect(page.getByRole("heading", { name: message!.notification.content })).toHaveCount(0);
    await expect(page.getByText(/Private notification conversation unavailable|Access denied for private notification conversation|link is unavailable/i)).toBeVisible();
    await shot(page.locator("main"), "restricted");
    await logout(page); await login(page, "olivia");
    for (const action of ["notification:read", "notification:deliver"]) {
      const query = new URLSearchParams({ workspaceId: "workspace-platform", action });
      expect(apiContract.listAuditEvents.responses[200].parse((await request(page, apiContract.listAuditEvents.path + "?" + query)).body).data.total).toBe(1);
    }
  } finally { await loadScenario(page, "healthy"); }
});

test("completed watch stays silent in its original chat until quiet hours end", async ({ page }) => {
  await setup(page);
  try {
    await send(page, "Monitor checkout duration hourly and stop after the first match.");
    const panel = page.getByRole("article", { name: "Proposed agent task" });
    const threshold = panel.getByLabel("Threshold (ms)");
    await expect(threshold).toHaveValue("");
    await threshold.fill("0");
    const resource = panel.getByLabel("Lambda resource and region");
    await resource.selectOption((await resource.locator("option").filter({ hasText: "checkout · eu-west-1" }).getAttribute("value"))!);
    await expect(panel.getByLabel("Stop rule")).toHaveValue("after_match");
    await panel.getByRole("button", { name: "Use this My Agents conversation" }).click();
    await panel.getByLabel("Defer delivery during quiet hours").check();
    await panel.getByLabel("Quiet hours IANA timezone").fill("UTC");
    await panel.getByLabel("Quiet hours start").fill("12:00");
    await panel.getByLabel("Quiet hours end").fill("13:15");
    await panel.getByRole("button", { name: "Review task configuration" }).click();
    await panel.getByRole("button", { name: "Confirm and activate" }).click();
    const card = page.getByRole("article", { name: "Committed agent task" });
    await expect(card).toContainText("active · Version 1");
    const [task] = await owned(page);
    const inbox = async () => apiContract.listTaskNotifications.responses[200].parse((await request(page, root + "/notifications")).body).data.items;
    const chat = page.getByRole("region", { name: "Delivered messages in this chat" });
    const tick = async (minutes: number) => {
      await logout(page); await login(page, "olivia"); await advance(page, minutes * 60000);
      await logout(page); await login(page, "daniel"); await openConversation(page);
    };
    await tick(60);
    await expect(card).toContainText("completed · Version 1");
    await expect.poll(inbox).toMatchObject([{ delivery: { status: "deferred", attempts: 0 } }]);
    await expect(chat.getByText("No delivered messages on this page.")).toBeVisible();
    await tick(15);
    await expect(chat.getByRole("article")).toHaveCount(1);
    await chat.getByRole("button", { name: "Ask a follow-up investigation question" }).click();
    await expect(page.getByRole("textbox", { name: "Question", exact: true })).toBeFocused();
    await tick(60);
    await expect(chat.getByRole("article")).toHaveCount(1);
    expect(apiContract.listTaskRuns.responses[200].parse((await request(page, tasksPath + "/" + task!.id + "/runs")).body).data).toHaveLength(1);
    await card.getByRole("link", { name: "Manage task" }).click();
    await expect(page.getByRole("article", { name: "Committed agent task" })).toContainText("completed · Version 1");
  } finally { await loadScenario(page, "healthy"); }
});

test("clarifies incomplete schedules, rejects unsupported monitoring and preserves immediate investigations", async ({ page }) => {
  await setup(page);
  try {
    await send(page, "Notify me when checkout Lambda p95 exceeds 500ms and sales fall.");
    await expect(page.getByText(/outside the scripted examples/)).toBeVisible();
    expect(await owned(page)).toEqual([]);
    await send(page, "Check checkout configuration regularly.");
    const proposal = page.getByRole("article", { name: "Proposed agent task" });
    await expect(proposal.getByText(/When should this investigation run/)).toBeVisible();
    await send(page, "Every weekday at 8 AM Mars/Olympus");
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    await expect(proposal.getByRole("alert")).toContainText("IANA timezone");
    await proposal.getByLabel("IANA timezone").fill("Africa/Johannesburg");
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    await expect(proposal.getByRole("button", { name: "Confirm and activate" })).toBeVisible();
    await proposal.getByRole("button", { name: "Edit proposal" }).click();
    await proposal.getByLabel("Investigation procedure").fill("Review timeout and list observations from the selected Lambda settings.");
    await expect(proposal.getByRole("button", { name: "Confirm and activate" })).toHaveCount(0);
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    await expect(proposal).toContainText("Review timeout and list observations from the selected Lambda settings.");
    await proposal.getByRole("button", { name: "Dismiss proposal" }).click();
    await expect(proposal).toHaveCount(0);
    expect(await owned(page)).toEqual([]);
    await send(page, question);
    await expect(page.getByRole("button", { name: "Open execution in Trace Explorer" })).toBeVisible();
    await expect(proposal).toHaveCount(0);
    expect(await owned(page)).toEqual([]);
  } finally { await loadScenario(page, "healthy"); }
});

test("replacement publication is fenced by a queued task revision or consent change", async ({ page }) => {
  await setup(page);
  try {
    await send(page, "Review checkout configuration every 15 minutes.");
    const proposal = page.getByRole("article", { name: "Proposed agent task" });
    await proposal.getByRole("button", { name: "Review task configuration" }).click();
    await proposal.getByRole("button", { name: "Save task as draft" }).click();

    const card = page.getByRole("article", { name: "Committed agent task" });
    await card.getByRole("button", { name: "Open task editor" }).click();
    const editor = page.getByRole("dialog", { name: "Task editor" });
    const [task] = await owned(page);
    const versionsPath = `${tasksPath}/${task!.id}/versions`;
    const publications: Request[] = [], reviews: Request[] = [];
    page.on("request", request => {
      if (request.method() !== "POST") return;
      if (request.url().endsWith(versionsPath)) publications.push(request);
      if (request.url().endsWith(tasksPath + "/review")) reviews.push(request);
    });
    await waitForProtectedReadCache(page);
    for (const change of ["revision", "consent"] as const) {
      await editor.getByLabel("Investigation procedure").fill("Review the timeout and document any missing evidence.");
      const review = editor.getByRole("button", { name: "Review task configuration" });
      const publish = editor.getByRole("button", { name: "Publish replacement version" });
      const before = reviews.length;
      await clickDuringProtectedRefresh(page, review, change, async () => {
        await expect(editor.getByRole("alert")).toContainText("Check the current task and review the replacement again.");
        expect(reviews).toHaveLength(before);
      });
      await clickDuringProtectedRefresh(page, review, "equivalent", async () => { await expect(publish).toBeVisible(); });
      await clickDuringProtectedRefresh(page, publish, change, async () => {
        await expect(editor.getByRole("alert")).toContainText("Task changed. Review the current revision");
        await expect(publish).toHaveCount(0);
        expect(publications).toHaveLength(0);
      });
    }
    expect(apiContract.listTaskVersions.responses[200].parse((await request(page, versionsPath)).body).data).toHaveLength(1);
  } finally {
    if (await page.getByRole("dialog", { name: "Task editor" }).isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page, "healthy");
  }
});

test("recovers a review error, saves an inactive draft and rejects a stale replacement", async ({ page }) => {
  await setup(page);
  try {
    await send(page, "Review checkout configuration every 15 minutes.");
    const proposal = page.getByRole("article", { name: "Proposed agent task" });
    await page.evaluate(path => {
      const original = window.fetch;
      let interrupted = false;
      window.fetch = async (input, init) => {
        if (!interrupted && typeof input === "string" && input.endsWith(path) && init?.method === "POST") {
          interrupted = true;
          await new Promise<void>(resolve => window.addEventListener("release-task-review", () => resolve(), { once: true }));
          throw new TypeError("Synthetic intermittent review failure");
        }
        return original(input, init);
      };
    }, tasksPath + "/review");
    const review = proposal.getByRole("button", { name: "Review task configuration" });
    await review.click();
    await expect(proposal.getByRole("button", { name: "Reviewing…" })).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("release-task-review")));
    await expect(page.getByRole("alert").filter({ hasText: "Task review was interrupted" })).toBeVisible();
    expect(await owned(page)).toEqual([]);
    await review.click();
    await proposal.getByRole("button", { name: "Save task as draft" }).click();

    const card = page.getByRole("article", { name: "Committed agent task" });
    await expect(card).toContainText("draft · Version 1");
    await expect(card.getByRole("button", { name: "Run now" })).toHaveCount(0);
    const [task] = await owned(page);
    expect(task!.nextRunAt).toBeNull();
    await card.getByRole("button", { name: "Open task editor" }).click();
    const editor = page.getByRole("dialog", { name: "Task editor" });
    await editor.getByLabel("Investigation procedure").fill("Review timeout and record missing evidence.");
    await editor.getByRole("button", { name: "Review task configuration" }).click();
    await page.evaluate(path => {
      const original = window.fetch;
      let raced = false;
      window.fetch = async (input, init) => {
        if (!raced && typeof input === "string" && input.endsWith(path) && init?.method === "POST" && typeof init.body === "string") {
          raced = true;
          const request = JSON.parse(init.body);
          const other = await original(input, { ...init, body: JSON.stringify({ ...request,
            configuration: { ...request.configuration, instructions: "Review memory allocation and record missing evidence." } }) });
          if (other.status !== 200) throw new Error("Synthetic competing version was not committed");
        }
        return original(input, init);
      };
    }, `${tasksPath}/${task!.id}/versions`);
    await editor.getByRole("button", { name: "Publish replacement version" }).click();
    await expect(editor.getByRole("alert")).toContainText("Task changed. Review the current revision");
    await expect(card).toContainText("draft · Version 2");
    await expect(editor.getByRole("button", { name: "Publish replacement version" })).toHaveCount(0);
    await expect(editor.getByLabel("Investigation procedure")).toHaveValue("Review memory allocation and record missing evidence.");
    const versionsPath = `${tasksPath}/${task!.id}/versions`;
    const versions = apiContract.listTaskVersions.responses[200].parse((await request(page, versionsPath)).body).data;
    expect(versions).toHaveLength(2);
    expect(versions[0]!.configuration).toEqual(task!.version!.configuration);
    expect((await request(page, `${tasksPath}/${task!.id}/runs`)).body).toEqual({ data: [] });
    await editor.getByRole("button", { name: "Activate draft" }).click();
    await expect(card).toContainText("active · Version 2");
  } finally {
    if (await page.getByRole("dialog", { name: "Task editor" }).isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page, "healthy");
  }
});
