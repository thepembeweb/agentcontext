import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { apiContract, TaskReviewDto, TaskVersionDto } from "@agentcontext/contracts";
import { loadScenario, login, logout, navigate } from "./management-journeys";
import { governance, grantCheckout, request, root } from "./trigger-journeys";

const tasksPath = root + "/tasks";
const profile = "agent-lambda-investigator";
const tasks = async (page: Page) => apiContract.listTasks.responses[200].parse((await request(page, tasksPath)).body).data;
const notifications = async (page: Page) =>
  apiContract.listTaskNotifications.responses[200].parse((await request(page, root + "/notifications")).body).data;
const runs = async (page: Page, id: string) =>
  apiContract.listTaskRuns.responses[200].parse((await request(page, `${tasksPath}/${id}/runs`)).body).data;
const versions = async (page: Page, id: string) =>
  apiContract.listTaskVersions.responses[200].parse((await request(page, `${tasksPath}/${id}/versions`)).body).data;
const triggers = async (page: Page) => apiContract.listTriggers.responses[200].parse((await request(page, root + "/triggers")).body).data;
const inboxEntry = (page: Page) => page.getByRole("banner").getByRole("button", { name: /^Notifications/u });
const taskCard = (page: Page) => page.getByRole("article", { name: "Committed agent task" });

async function setup(page: Page) {
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "lambda-task-conversation");
  expect((await request(page, root + "/members", { email: "olivia@example.test", role: "editor" })).status).toBe(201);
  await logout(page); await login(page, "olivia");
  const consent = await grantCheckout(page, "user-daniel", 3 * 86_400_000);
  await logout(page); await login(page, "daniel");
  await navigate(page, "Tasks");
  return consent;
}

async function configuration(page: Page, name: string, question: string) {
  await page.getByRole("button", { name: "Create task", exact: true }).click();
  const proposal = page.getByRole("article", { name: "Proposed agent task" });
  await proposal.getByLabel("Eligible agent").selectOption(profile);
  const resource = proposal.getByLabel("Lambda resource and region");
  const option = resource.locator("option").filter({ hasText: "checkout · eu-west-1" });
  await resource.selectOption((await option.getAttribute("value"))!);
  await proposal.getByLabel("Task name").fill(name);
  await proposal.getByLabel("Investigation question").fill(question);
  await proposal.getByLabel("Investigation procedure").fill("Inspect the selected checkout Lambda and report the relevant observations.");
  await proposal.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("interval");
  await proposal.getByRole("combobox", { name: "Interval", exact: true }).selectOption("15");
  return proposal;
}

async function review(page: Page, panel: Locator) {
  const submitted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(tasksPath + "/review"));
  await panel.getByRole("button", { name: "Review task configuration" }).click();
  return TaskReviewDto.parse((await submitted).postDataJSON()).configuration;
}

async function advance(page: Page, minutes: number) {
  const status = await request(page, apiContract.listDemoScenarios.path);
  const { generation, revision } = apiContract.listDemoScenarios.responses[200].parse(status.body).data;
  expect((await request(page, apiContract.changeScenarioLab.path, {
    operation: "advance", expectedGeneration: generation, expectedRevision: revision, milliseconds: minutes * 60_000
  })).status).toBe(200);
}

async function audit(page: Page, action: string) {
  const query = new URLSearchParams({ workspaceId: "workspace-platform", action });
  return apiContract.listAuditEvents.responses[200].parse((await request(page, apiContract.listAuditEvents.path + "?" + query)).body).data;
}

async function screenshot(target: Page | Locator, info: TestInfo, name: string) {
  if (process.env.AGENTCONTEXT_M515_EVIDENCE === "1" && info.project.name === "simulated") {
    const path = `../../docs/screenshots/m5.15-${name}.png`;
    if ("setViewportSize" in target) await target.screenshot({ path, fullPage: true });
    else await target.screenshot({ path });
  }
}

test("reviews, saves and activates one weekday draft through management after a lost receipt", async ({ page }) => {
  await setup(page);
  try {
    await expect(page.getByText("You have no tasks in this workspace.")).toBeVisible();
    const before = await triggers(page);
    const proposal = await configuration(page, "Weekday checkout review", "What is the configuration of checkout?");
    await proposal.getByRole("combobox", { name: "Schedule", exact: true }).selectOption("calendar");
    await proposal.getByLabel("Repeat").selectOption("weekdays");
    await proposal.getByLabel("Local time").fill("12:10");
    await proposal.getByLabel("IANA timezone", { exact: true }).fill("UTC");
    const reviewed = await review(page, proposal);
    await expect(proposal).toContainText("Weekdays at 12:10 · UTC");
    expect(await tasks(page)).toEqual([]);
    expect(await triggers(page)).toEqual(before);
    await proposal.getByRole("button", { name: "Edit proposal" }).click();
    await expect(proposal.getByRole("button", { name: "Save task as draft" })).toHaveCount(0);
    expect(await review(page, proposal)).toEqual(reviewed);

    await page.evaluate(path => {
      const fetchOriginal = window.fetch;
      window.fetch = async (input, init) => {
        const response = await fetchOriginal(input, init);
        if (typeof input === "string" && input.endsWith(path) && init?.method === "POST" && response.status === 201) {
          window.fetch = fetchOriginal;
          throw new TypeError("Synthetic lost task acknowledgement");
        }
        return response;
      };
    }, tasksPath);
    await proposal.getByRole("button", { name: "Save task as draft" }).click();
    const recovery = page.getByRole("article", { name: "Task confirmation recovery" });
    await expect(recovery).toContainText("Submitted action Save task as draft");
    await expect(page.getByRole("button", { name: "Confirm and activate" })).toHaveCount(0);
    await recovery.getByRole("button", { name: "Check confirmation" }).click();
    await expect(taskCard(page)).toContainText("draft · Version 1");
    const [task] = await tasks(page);
    expect(task!.version!.configuration).toEqual(reviewed);
    expect(await versions(page, task!.id)).toHaveLength(1);
    await logout(page); await login(page, "olivia");
    expect(await audit(page, "task:create")).toMatchObject({ total: 1, items: [
      { resourceId: task!.id, metadata: { triggerId: task!.triggerId, revisionId: task!.currentVersionId } }
    ] });
    await advance(page, 15);
    await logout(page); await login(page, "daniel");
    expect(await runs(page, task!.id)).toEqual([]);
    await taskCard(page).getByRole("button", { name: "Activate draft" }).click();
    await expect(taskCard(page)).toContainText("active · Version 1");
    expect(await tasks(page)).toMatchObject([{ id: task!.id, triggerId: task!.triggerId, currentVersionId: task!.currentVersionId }]);

    await logout(page); await login(page, "olivia");
    await advance(page, 1440);
    await logout(page); await login(page, "daniel");
    await expect.poll(() => runs(page, task!.id)).toMatchObject([{ source: "schedule", status: "succeeded", conditionVerdict: null }]);
    await logout(page); await login(page, "olivia");
    await advance(page, 1440);
    await logout(page); await login(page, "daniel");
    expect(await runs(page, task!.id)).toHaveLength(1);
  } finally { await loadScenario(page, "healthy"); }
});

test("preserves monitoring on schedule edits and publishes exactly the newly reviewed condition", async ({ page }) => {
  await setup(page);
  try {
    const proposal = await configuration(page, "Checkout duration bounds", "What is the checkout Lambda duration?");
    await proposal.getByRole("combobox", { name: "Condition", exact: true }).selectOption("all");
    const lower = proposal.getByRole("group", { name: "Predicate 1", exact: true });
    const upper = proposal.getByRole("group", { name: "Predicate 2", exact: true });
    await lower.getByLabel("Threshold (ms)").fill("60000");
    await upper.getByLabel("Metric").selectOption("lambda.errorRate");
    await upper.getByLabel("Operator").selectOption("lte");
    await upper.getByLabel("Threshold (%)").fill("2");
    await proposal.getByLabel("Notification policy").selectOption("on_match");
    await proposal.getByLabel("Cooldown (minutes)").fill("30");
    await proposal.getByRole("button", { name: "Use notification collection" }).click();
    const original = await review(page, proposal);
    expect(original.condition).toMatchObject({ kind: "all", predicates: [{ value: 60000, unit: "ms" }, { value: 0.02, unit: "ratio" }] });
    await proposal.getByRole("button", { name: "Confirm and activate" }).click();
    await expect(taskCard(page)).toContainText("active · Version 1");
    const [task] = await tasks(page);
    expect(task!.version!.configuration).toEqual(original);
    await taskCard(page).getByRole("button", { name: "Run now" }).click();
    await expect.poll(() => runs(page, task!.id)).toMatchObject([{ source: "manual", status: "succeeded", conditionVerdict: "no-match" }]);
    expect(await notifications(page)).toEqual({ items: [], next: null, unread: 0 });

    const [settled] = await tasks(page);
    await expect(page.getByText(`Owner Daniel · Revision ${settled!.revision} · Virtual demo time`, { exact: true })).toBeVisible();
    await taskCard(page).getByRole("button", { name: "Pause", exact: true }).click();
    await expect(taskCard(page)).toContainText("paused · Version 1");
    await taskCard(page).getByRole("button", { name: "Open task editor" }).click();
    const editor = page.getByRole("dialog", { name: "Task editor" });
    await editor.getByRole("combobox", { name: "Interval", exact: true }).selectOption("60");
    const scheduleEdit = await review(page, editor);
    expect(scheduleEdit).toEqual({ ...original, trigger: { ...original.trigger, schedule: { kind: "interval", minutes: 60 } } });
    await editor.getByRole("button", { name: "Publish replacement version" }).click();
    await expect(taskCard(page)).toContainText("paused · Version 2");

    await editor.getByLabel("Edit condition, notification and stop rule").check();
    const first = editor.getByRole("group", { name: "Predicate 1", exact: true });
    await first.getByLabel("Operator").selectOption("gte");
    await first.getByLabel("Threshold (ms)").fill("0");
    const monitoringEdit = await review(page, editor);
    await expect(editor.getByRole("button", { name: "Publish replacement version" })).toBeVisible();
    const publish = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(`${tasksPath}/${task!.id}/versions`));
    await editor.getByRole("button", { name: "Publish replacement version" }).click();
    expect(TaskVersionDto.parse((await publish).postDataJSON()).configuration).toEqual(monitoringEdit);
    await expect(taskCard(page)).toContainText("paused · Version 3");
    expect((await versions(page, task!.id)).map(version => version.configuration)).toEqual([original, scheduleEdit, monitoringEdit]);
    expect(await runs(page, task!.id)).toHaveLength(1);
    await editor.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(taskCard(page)).toContainText("active · Version 3");
    await page.keyboard.press("Escape");
    await navigate(page, "Tasks");
    await page.getByLabel("Search tasks").fill("missing");
    await expect(page.getByText("No tasks match these filters.")).toBeVisible();
    await page.getByRole("button", { name: "Reset filters" }).click();
    await page.getByLabel("Condition filter").selectOption("conditional");
    await page.getByLabel("Notification filter").selectOption("enabled");
    await page.getByLabel("Lifecycle status").selectOption("active");
    await expect(page.getByRole("row", { name: /Checkout duration bounds/u })).toBeVisible();
  } finally {
    if (await page.getByRole("dialog", { name: "Task editor" }).isVisible()) await page.keyboard.press("Escape");
    await loadScenario(page, "healthy");
  }
});

test("shows deferred and delivered history, one private message, read state and protected links", async ({ page }, info) => {
  const consent = await setup(page);
  try {
    const proposal = await configuration(page, "Checkout latency watch", "What is the checkout Lambda duration?");
    await proposal.getByRole("combobox", { name: "Condition", exact: true }).selectOption("threshold");
    await proposal.getByLabel("Operator").selectOption("gte");
    await proposal.getByLabel("Threshold (ms)").fill("0");
    await proposal.getByLabel("Notification policy").selectOption("first_match");
    await proposal.getByRole("button", { name: "Create and select private conversation" }).click();
    await expect(proposal.getByText(/Private notification conversation · notification-conversation/u)).toBeVisible();
    await proposal.getByLabel("Defer delivery during quiet hours").check();
    await proposal.getByLabel("Quiet hours IANA timezone").fill("UTC");
    await proposal.getByLabel("Quiet hours start").fill("12:00");
    await proposal.getByLabel("Quiet hours end").fill("13:00");
    await proposal.getByLabel("Stop rule").selectOption("after_match");
    await screenshot(proposal.getByRole("group", { name: "Condition and delivery" }), info, "conditional-configuration");
    const reviewed = await review(page, proposal);
    await expect(proposal).toContainText("Reviewed monitoring metrics");
    await screenshot(proposal, info, "authoritative-review");
    expect(await tasks(page)).toEqual([]);
    await proposal.getByRole("button", { name: "Confirm and activate" }).click();
    await expect(taskCard(page)).toContainText("active · Version 1");
    const [task] = await tasks(page);
    expect(task!.version!.configuration).toEqual(reviewed);
    const destination = reviewed.notificationPolicy;
    if (destination.kind === "none" || destination.destination.kind !== "conversation") throw new Error("Private destination missing");
    const messagesPath = root + "/notification-conversations/" + destination.destination.conversationId + "/messages";
    const messages = async () => apiContract.listConversationNotifications.responses[200].parse((await request(page, messagesPath)).body).data.items;

    await navigate(page, "Tasks");
    await expect(page.getByRole("row", { name: /Checkout latency watch/u })).toBeVisible();
    await screenshot(page, info, "task-management");
    await logout(page); await login(page, "olivia");
    await advance(page, 15);
    await logout(page); await login(page, "daniel");
    await expect.poll(() => notifications(page)).toMatchObject({
      items: [{ delivery: { status: "deferred", attempts: 0, nextAttemptAt: "2026-01-15T13:00:00.000Z" } }], unread: 1
    });
    expect(await messages()).toEqual([]);
    await expect(inboxEntry(page)).toContainText("1");
    await inboxEntry(page).click();
    await page.getByLabel("Delivery status").selectOption("deferred");
    const notification = page.getByRole("link", { name: "The task's monitoring condition matched." });
    await expect(notification).toBeVisible();
    await screenshot(page, info, "notification-centre");
    await notification.click();
    const notificationUrl = page.url();
    const delivery = page.getByRole("region", { name: "Delivery history" });
    await expect(delivery).toContainText("Deferred");
    await expect(delivery).toContainText("2026-01-15T13:00:00.000Z");
    await screenshot(page, info, "notification-delivery");
    await page.getByRole("link", { name: "Inspect task run" }).click();
    await expect(taskCard(page)).toContainText("completed · Version 1");
    await expect(page.getByRole("region", { name: "Task run history" })).toContainText("Condition match");
    await screenshot(page, info, "task-run-history");
    await taskCard(page).getByRole("button", { name: "Inspect execution" }).click();
    await expect(page.getByRole("heading", { name: "Task execution evidence" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Execution interaction" })).toBeVisible();
    await page.goBack();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Notification details" })).toBeVisible();

    await logout(page); await login(page, "olivia");
    await expect(page.getByText("Notification unavailable.", { exact: true })).toBeVisible();
    await expect(inboxEntry(page)).toContainText("0");
    await advance(page, 45);
    await logout(page); await login(page, "daniel");
    await expect(delivery).toContainText("Delivered");
    await expect.poll(messages).toMatchObject([{ notification: { taskId: task!.id, delivery: { attempts: 1, status: "delivered" } } }]);
    expect(await runs(page, task!.id)).toHaveLength(1);
    await page.getByRole("link", { name: "Open private notification conversation" }).click();
    await expect(page.getByRole("heading", { name: "The task's monitoring condition matched." })).toHaveCount(1);
    await page.getByRole("link", { name: "Inspect notification and delivery" }).click();
    await page.getByRole("button", { name: "Mark read" }).click();
    await expect(inboxEntry(page)).toContainText("0");
    const [n] = (await notifications(page)).items;
    expect(n!.readAt).not.toBeNull();
    expect((await request(page, `${root}/notifications/${n!.id}/read`, {})).status).toBe(200);
    expect((await notifications(page)).unread).toBe(0);
    await inboxEntry(page).click();
    await page.getByLabel("Read state").selectOption("true");
    await expect(page.getByText("No unread notifications.")).toBeVisible();
    await page.getByLabel("Read state").selectOption("false");
    await expect(notification).toBeVisible();

    await logout(page); await login(page, "olivia");
    expect((await audit(page, "notification:deliver")).total).toBe(1);
    expect((await audit(page, "notification:read")).total).toBe(1);
    const grant = consent.grants.find(row => row.principalId === "user-daniel" && row.target.capability === "cloudwatch:metrics")!;
    expect((await request(page, `${governance}/grants/${grant.id}/revoke`, { expectedRevision: consent.revision })).status).toBe(200);
    await logout(page); await login(page, "daniel");
    await page.evaluate(url => { window.location.hash = new URL(url).hash; }, notificationUrl);
    await expect(page.getByText("Notification unavailable.", { exact: true })).toBeVisible();
    await expect(page.getByText("The task's monitoring condition matched.", { exact: true })).toHaveCount(0);
  } finally { await loadScenario(page, "healthy"); }
});

test("delivers distinct recurring reports and withholds their links outside the workspace or generation", async ({ page }) => {
  await setup(page);
  try {
    const proposal = await configuration(page, "Checkout configuration report", "What is the configuration of checkout?");
    await proposal.getByLabel("Notification policy").selectOption("recurring_report");
    await expect(proposal.getByRole("combobox", { name: "Schedule", exact: true }).locator("option")).toHaveText([
      "Choose a schedule", "Interval", "Calendar"
    ]);
    await proposal.getByRole("button", { name: "Use notification collection" }).click();
    await review(page, proposal);
    await proposal.getByRole("button", { name: "Confirm and activate" }).click();
    await expect(taskCard(page)).toContainText("active · Version 1");
    const [task] = await tasks(page);

    for (const count of [1, 2]) {
      await logout(page); await login(page, "olivia");
      await advance(page, 15);
      await logout(page); await login(page, "daniel");
      await expect.poll(async () => (await notifications(page)).items.filter(n => n.delivery.status === "delivered")).toHaveLength(count);
    }
    const { items, unread } = await notifications(page);
    expect(unread).toBe(2);
    expect(new Set(items.map(n => n.id)).size).toBe(2);
    expect(new Set(items.map(n => n.executionId)).size).toBe(2);
    expect(items.every(n => n.taskId === task!.id && n.taskVersionId === task!.currentVersionId)).toBe(true);
    expect(await runs(page, task!.id)).toHaveLength(2);

    await inboxEntry(page).click();
    const report = page.getByRole("link", { name: "The scheduled Lambda report is ready." });
    await expect(report).toHaveCount(2);
    const href = (await report.first().getAttribute("href"))!;
    await page.getByRole("combobox", { name: "Workspace", exact: true }).selectOption("workspace-checkout");
    await expect(inboxEntry(page)).toHaveText("Notifications");
    await page.evaluate(hash => { window.location.hash = hash; }, href);
    await expect(page.getByText("This link is unavailable in the current workspace.")).toBeVisible();

    await loadScenario(page, "lambda-task-conversation");
    await page.evaluate(hash => { window.location.hash = hash; }, href);
    await expect(page.getByText("Notification unavailable.", { exact: true })).toBeVisible();
    await expect(inboxEntry(page)).toContainText("0");
    expect(await notifications(page)).toEqual({ items: [], next: null, unread: 0 });
  } finally { await loadScenario(page, "healthy"); }
});
