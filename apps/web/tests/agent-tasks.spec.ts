import { expect, test } from "@playwright/test";
import { apiContract, type AgentTaskConfigurationDto } from "@agentcontext/contracts";
import { loadScenario, login, logout } from "./management-journeys";
import { grantCheckout, governance, request, root } from "./trigger-journeys";

test("confirms a task once, admits a protected run and blocks dispatch after withdrawal", async ({ page }, info) => {
  await page.goto("/");
  await login(page, "daniel");
  await loadScenario(page, "lambda-investigation");
  try {
    expect((await request(page, root + "/members", { email: "olivia@example.test", role: "editor" })).status).toBe(201);
    await logout(page); await login(page, "olivia");
    const access = await grantCheckout(page, "user-daniel");
    await logout(page); await login(page, "daniel");
    const choices = apiContract.getTriggerOptions.responses[200].parse((await request(page, root + "/triggers/options")).body).data;
    const binding = choices.choices.find(choice => choice.agentProfileId === "agent-lambda-investigator")!;
    const { resource: _resource, name: _name, ...exact } = binding;
    const question = "What is the configuration of checkout?";
    const configuration: ReturnType<typeof AgentTaskConfigurationDto.parse> = {
      name: "Checkout configuration", instructions: "Review the selected Lambda configuration.",
      trigger: { ...exact, schedule: { kind: "webhook" }, investigation: { question } },
      condition: { kind: "unconditional" }, notificationPolicy: { kind: "none" }, stopRule: { kind: "schedule" },
      requestedBudgets: { maxSteps: 20, maxToolInvocations: 5, maxDurationMs: 15_000, maxRetries: 0 }
    };
    const path = root + "/tasks";
    const review = { generation: choices.generation, configuration };
    expect((await request(page, path + "/review", review)).status).toBe(200);
    const create = { ...review, confirmed: true, operationId: "checkout-task-approval", activate: true };
    expect((await request(page, path, create, false)).status).toBe(403);
    expect((await request(page, path, { ...create, confirmed: false })).status).toBe(400);
    const created = await request(page, path, create);
    expect(created.status).toBe(201);
    const { task, versionId } = apiContract.createTask.responses[201].parse(created.body).data;
    expect((await request(page, path, create)).body).toEqual(created.body);
    expect((await request(page, path, { ...create, configuration: { ...configuration, name: "Changed" } })).status).toBe(409);
    const taskPath = path + "/" + task.id;
    const read = async () => apiContract.getTask.responses[200].parse((await request(page, taskPath)).body).data;
    const runHistory = async () => apiContract.listTaskRuns.responses[200].parse((await request(page, taskPath + "/runs")).body).data;
    expect((await read()).version?.id).toBe(versionId);
    const webhook = apiContract.simulateTaskWebhook.path.replace(":id", task.workspaceId).replace(":taskId", task.id);
    const event = { triggerId: task.triggerId, triggerVersion: 1, eventId: "checkout-update",
      generation: task.generation, expectedRevision: task.revision, expectedVersionId: versionId };
    expect((await request(page, webhook, event, false)).status).toBe(403);
    expect((await request(page, root + "/triggers/" + task.triggerId + "/webhook", {
      triggerId: task.triggerId, version: 1, eventId: event.eventId, generation: task.generation
    })).status).toBe(404);
    const accepted = await request(page, webhook, event);
    expect(accepted.status).toBe(202);
    expect((await request(page, webhook, event)).body).toEqual(accepted.body);
    const receipt = apiContract.simulateTaskWebhook.responses[202].parse(accepted.body).data;
    await expect.poll(runHistory).toMatchObject([{ id: receipt.runId, occurrenceId: receipt.occurrenceId, status: "succeeded", conditionVerdict: null }]);
    const [run] = await runHistory();
    const resultPath = apiContract.getInvestigationResult.path.replace(":id", task.workspaceId).replace(":executionId", run!.executionId!);
    const result = apiContract.getInvestigationResult.responses[200].parse((await request(page, resultPath)).body).data;
    expect(result.mode).toBe(info.project.name === "mock" ? "browser-replay" : "simulated-graph");
    expect(result.evidence).toHaveLength(info.project.name === "mock" ? 0 : 2);
    await logout(page); await login(page, "olivia");
    expect((await request(page, taskPath)).status).toBe(404);
    expect((await request(page, taskPath + "/runs")).status).toBe(404);
    const grant = access.grants.find(g => g.id === binding.consentIds[0])!;
    expect((await request(page, governance + "/grants/" + grant.id + "/revoke", { expectedRevision: access.revision })).status).toBe(200);
    await logout(page); await login(page, "daniel");
    const active = await read();
    const denied = await request(page, taskPath + "/run-now", { operationId: "withdrawn-consent",
      generation: active.generation, expectedRevision: active.revision, expectedVersionId: versionId });
    expect(denied.status).toBe(404);
    expect(await read()).toMatchObject({ status: "blocked", reason: "AUTHORITY_UNAVAILABLE", version: null });
    expect(await runHistory()).toEqual([]);
  } finally { await loadScenario(page, "healthy"); }
});
