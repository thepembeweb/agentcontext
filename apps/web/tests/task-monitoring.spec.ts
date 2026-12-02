import { expect, test } from "@playwright/test";
import { apiContract, type AgentTaskConfigurationDto } from "@agentcontext/contracts";
import { loadScenario, login, logout } from "./management-journeys";
import { grantCheckout, request, root } from "./trigger-journeys";

test("delivers one attributed and protected task notification after virtual time advances", async ({ page }, info) => {
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "lambda-investigation");
  try {
    expect((await request(page, root + "/members", { email: "olivia@example.test", role: "editor" })).status).toBe(201);
    await logout(page); await login(page, "olivia");
    await grantCheckout(page, "user-daniel");
    await logout(page); await login(page, "daniel");
    const { choices, generation } = apiContract.getTaskOptions.responses[200].parse((await request(page, root + "/tasks/options")).body).data;
    const { agentProfileId, agentProfileVersionId, selectionRevision, consentIds, connectorId, resource, region } =
      choices.find(choice => choice.agentProfileId === "agent-lambda-investigator")!;
    const destination = await request(page, root + "/notification-conversations", {});
    const conversationId = apiContract.createNotificationConversation.responses[201].parse(destination.body).data.id;
    const configuration: ReturnType<typeof AgentTaskConfigurationDto.parse> = {
      name: "Checkout duration watch", instructions: "Inspect the selected Lambda duration.",
      trigger: { agentProfileId, agentProfileVersionId, selectionRevision, consentIds, schedule: { kind: "interval", minutes: 15 },
        investigation: { question: "What is the checkout Lambda duration?" } },
      condition: { kind: "threshold", metric: "lambda.duration.p95", operator: "gte", value: 0, unit: "ms" },
      notificationPolicy: { kind: "on_transition", destination: { kind: "conversation", conversationId } }, stopRule: { kind: "after_match" },
      requestedBudgets: { maxSteps: 20, maxToolInvocations: 10, maxDurationMs: 15_000, maxRetries: 0 }
    };
    const review = { generation, configuration };
    expect(apiContract.reviewTask.responses[200].parse((await request(page, root + "/tasks/review", review)).body).data).toMatchObject({
      monitoring: { metrics: ["lambda.duration.p95"], destination: "conversation" }, privateSkill: null,
      scope: { connectorId, resource, region }, effectiveBudgets: { maxSteps: 12, maxToolInvocations: 8 },
      executionInput: { agentProfileId, investigation: { ...configuration.trigger.investigation, taskInstructions: configuration.instructions } }
    });
    const { task } = apiContract.createTask.responses[201].parse((await request(page, root + "/tasks", {
      ...review, operationId: "checkout-duration-watch", confirmed: true, activate: true
    })).body).data;
    expect(apiContract.recoverTaskCreation.responses[200].parse((await request(page, root + "/tasks/confirmations/checkout-duration-watch")).body).data)
      .toEqual({ task, versionId: task.currentVersionId });
    const list = async () => apiContract.listTaskNotifications.responses[200].parse((await request(page, root + "/notifications")).body).data;
    expect(await list()).toEqual({ items: [], next: null, unread: 0 });
    await logout(page); await login(page, "olivia");
    const snapshot = apiContract.listDemoScenarios.responses[200].parse((await request(page, apiContract.listDemoScenarios.path)).body).data;
    expect((await request(page, apiContract.changeScenarioLab.path, { operation: "advance", expectedGeneration: snapshot.generation,
      expectedRevision: snapshot.revision, milliseconds: 900_000 })).status).toBe(200);
    const messages = root + "/notification-conversations/" + conversationId + "/messages";
    expect((await request(page, messages)).status).toBe(404);
    expect((await list()).items).toEqual([]);
    await logout(page); await login(page, "daniel");
    await expect.poll(async () => (await list()).items.map(n => n.delivery.status)).toEqual(["delivered"]);
    const { items: [n] } = await list();
    const taskPath = root + "/tasks/" + task.id;
    expect(apiContract.getTask.responses[200].parse((await request(page, taskPath)).body).data.status).toBe("completed");
    const [run] = apiContract.listTaskRuns.responses[200].parse((await request(page, taskPath + "/runs")).body).data;
    expect(run).toMatchObject({ status: "succeeded", conditionVerdict: "match", conditionEvaluation: { notificationId: n!.id } });
    expect(n).toMatchObject({ taskVersionId: task.currentVersionId, taskRunId: run!.id, executionId: run!.executionId,
      evidence: [{ source: info.project.name === "mock" ? "browser-replay" : "tool" }] });
    const view = apiContract.listConversationNotifications.responses[200].parse((await request(page, messages)).body).data;
    expect(view.items).toMatchObject([{ kind: "task_notification", notificationId: n!.id, notification: { id: n!.id } }]);
    const readPath = root + "/notifications/" + n!.id + "/read";
    expect((await request(page, readPath, {}, false)).status).toBe(403);
    expect((await request(page, readPath, {})).status).toBe(200);
    expect((await list()).unread).toBe(0);
  } finally { await loadScenario(page, "healthy"); }
});
