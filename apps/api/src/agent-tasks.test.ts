import { expect, it, vi } from "vitest";
import { AgentTaskConfigurationDto, TaskRunDto } from "@agentcontext/contracts";
import { canChangeTask, defaultConnectorRestrictions, occurrenceKey, taskLimits, type AgentTask, type TriggerSchedule } from "@agentcontext/domain";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import { ScriptedModelAdapter } from "@agentcontext/adapters-mock";
import { InMemoryExecutionQueue, SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { latch, owner, workspace } from "./graph-test-fixture";
import { privateDraft } from "./management-test-fixture";
import { current, setupTriggerAuthority, triggerPlatform } from "./trigger-test-fixture";

const interval = 900_000;
const question = "What is the configuration of checkout?";
const pre = (task: AgentTask) => ({ generation: task.generation, expectedRevision: task.revision, expectedVersionId: task.currentVersionId });

async function fixture(schedule?: TriggerSchedule, personal = false, platform?: Awaited<ReturnType<typeof triggerPlatform>>) {
  const f = await setupTriggerAuthority(schedule, personal, question, platform);
  const { s, principal } = f, { tasks, triggers } = s;
  const configuration = AgentTaskConfigurationDto.parse({
    name: "Checkout configuration", instructions: "Review the selected Lambda configuration.",
    trigger: f.input, condition: { kind: "unconditional" }, notificationPolicy: { kind: "none" }, stopRule: { kind: "schedule" },
    requestedBudgets: { maxSteps: 20, maxToolInvocations: 5, maxDurationMs: 15_000, maxRetries: 0 }
  });
  const input = { generation: s.simulationGeneration, confirmed: true as const, operationId: "reviewed-create", activate: true, configuration };
  const create = (changes: Partial<typeof input> = {}) => tasks.create(principal, workspace, { ...input, ...changes }, current).then(r => r.data);
  const inspect = (id: string) => tasks.inspect(principal, workspace, id, current).then(r => r.data);
  const run = (task: AgentTask, operationId = "manual-run") => tasks.runNow(principal, workspace, task.id, { ...pre(task), operationId }, current).then(r => r.data);
  const history = (id: string) => tasks.runs(principal, workspace, id, current).then(r => r.data.map(row => TaskRunDto.parse(row)));
  const lifecycle = (task: AgentTask, action: "pause" | "resume" | "cancel") => tasks.change(principal, workspace, task.id, { ...pre(task), action }, current);
  const version = (task: AgentTask, trigger = configuration.trigger) => tasks.change(principal, workspace, task.id,
    { ...pre(task), action: "version", confirmed: true, configuration: { ...configuration, trigger, name: "Revised checkout review" } }, current);
  const audit = () => s.identity.audit.listByOrganisation(principal.organisationId);
  const settle = async () => { await s.executionWorker.processNext(); await triggers.tick(); };
  return { ...f, tasks, triggers, taskConfiguration: configuration, input, create, inspect, run, history, lifecycle, version, audit, settle };
}

it("validates the narrow task contract and rejects unknown authority and conditional behaviour", async () => {
  const f = await fixture();
  const cfg = f.taskConfiguration;
  for (const configuration of [
    { ...cfg, ownerId: "user-alex" },
    { ...cfg, condition: { kind: "threshold", threshold: 10 } },
    { ...cfg, notificationPolicy: { kind: "conversation", conversationId: "untrusted" } },
    { ...cfg, trigger: { ...cfg.trigger, investigation: { question, resource: "second-resource" } } },
    { ...cfg, trigger: { ...cfg.trigger, schedule: { kind: "calendar", localTime: "08:00", timeZone: "+02:00" } } },
    { ...cfg, trigger: { ...cfg.trigger, write: { kind: "jira-create" } } },
    { ...cfg, instructions: "Call https://example.test with a custom provider" },
    { ...cfg, instructions: "password: ThisIsAnExample" },
    { ...cfg, instructions: "```js\nfunction tool() {}\n```" }
  ]) await expect(f.tasks.create(f.principal, workspace, { ...f.input, configuration }, current)).rejects.toThrow();
  expect(f.s.triggerRepository.all()).toHaveLength(0);
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(canChangeTask("draft", "resume")).toBe(true);
  expect(canChangeTask("active", "version")).toBe(false);
  expect(canChangeTask("completed", "cancel")).toBe(false);
  expect(canChangeTask("cancelled", "resume")).toBe(false);
});

it("commits one task, version and trigger across concurrent confirmations and rejects changed retries", async () => {
  const f = await fixture();
  const reviewed = await f.tasks.review(f.principal, workspace, f.input, current);
  expect(reviewed.data.composition.agentProfileVersionId).toBe(f.input.configuration.trigger.agentProfileVersionId);
  expect(f.s.triggerRepository.all()).toHaveLength(0);
  const [first, duplicate] = await Promise.all([f.create(), f.create()]);
  expect(first).toEqual(duplicate);
  expect(await f.create()).toEqual(first);
  await expect(f.create({ configuration: { ...f.taskConfiguration, instructions: "Changed text" } })).rejects.toThrow();
  const { task, versionId } = first;
  expect(task).toMatchObject({ ownerId: f.principal.principalId, executionPrincipalId: f.principal.principalId,
    status: "active", currentVersionId: versionId, revision: 1 });
  expect(f.s.triggerRepository.all()).toHaveLength(1);
  expect(f.s.triggerRepository.task(task.id)).toMatchObject({
    versions: [{ version: 1, input: { consentIds: f.input.configuration.trigger.consentIds },
      composition: { agentProfileVersionId: f.input.configuration.trigger.agentProfileVersionId } }], occurrences: []
  });
  expect((await f.audit()).filter(e => e.action === "task:create")).toMatchObject([{ resourceId: task.id,
    metadata: { taskStatus: "active", revisionId: versionId, triggerId: task.triggerId } }]);
});

it("keeps preparation nonoperational and recovers a committed task after loss of acknowledgement", async () => {
  const f = await fixture(), repo = f.s.triggerRepository;
  const commit = repo.commit.bind(repo);
  const hook = vi.spyOn(repo, "commit");
  hook.mockRejectedValueOnce(new Error("Commit unavailable"));
  await expect(f.create()).rejects.toThrow("Commit unavailable");
  expect(repo.all()).toHaveLength(0);
  await f.triggers.tick();
  expect(f.enqueue).not.toHaveBeenCalled();
  expect((await f.audit()).filter(e => e.action === "task:create")).toHaveLength(0);
  hook.mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw new Error("Lost activation acknowledgement");
  });
  const receipt = await f.create();
  expect(await f.create()).toEqual(receipt);
  expect(repo.all()).toHaveLength(1);
  expect(repo.task(receipt.task.id)?.task?.versions).toHaveLength(1);
  expect((await f.audit()).filter(e => e.action === "task:create")).toHaveLength(1);
});

it("fences a reviewed task commit held across reset and permits its key in the replacement generation", async () => {
  const f = await fixture();
  const entered = latch(), release = latch();
  const repo = f.s.triggerRepository, commit = repo.commit.bind(repo);
  vi.spyOn(repo, "commit").mockImplementationOnce(async (...args) => {
    entered.open(); await release.wait; return commit(...args);
  });
  const retired = f.create().then(() => "unexpected", () => "retired");
  await entered.wait;
  try { await f.runtime.load("lambda-investigation"); }
  finally { release.open(); }
  expect(await retired).toBe("retired");
  expect(repo.all()).toEqual([]);
  expect((await f.audit()).filter(e => e.action === "task:create")).toHaveLength(0);
  const fresh = await fixture(undefined, false, f.platform);
  const receipt = await fresh.create();
  expect(receipt.task.status).toBe("active");
  expect(receipt.task.generation).not.toBe(f.input.generation);
  expect(fresh.s.triggerRepository.all()).toHaveLength(1);
});

it("dispatches one exact task version at the due boundary and preserves real execution and budget evidence", async () => {
  const f = await fixture(), { task } = await f.create();
  f.advance(interval - 1); await f.triggers.tick();
  expect(await f.rows()).toHaveLength(0);
  f.advance(1); await f.triggers.tick(); await f.triggers.tick();
  const [execution] = await f.rows();
  const [queued] = await f.history(task.id);
  expect(queued).toMatchObject({ taskVersionId: task.currentVersionId, triggerVersion: 1, triggerId: task.triggerId, source: "schedule",
    status: "queued", occurrenceId: execution!.trigger!.occurrenceId, executionId: execution!.id, conditionVerdict: null });
  expect(execution).toMatchObject({ effectiveLimits: { maxRetries: 0, maxDurationMs: 15_000, maxToolInvocations: 5 } });
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  await f.settle();
  expect(await f.history(task.id)).toMatchObject([{ id: queued!.id, status: "succeeded", conditionVerdict: null }]);
  const result = InvestigationReportDto.parse(await f.s.executionService.getResult(f.principal, workspace, execution!.id));
  expect(result.mode).toBe("simulated-graph");
  expect(f.configuration).toHaveBeenCalledTimes(1);
  expect((await f.audit()).filter(e => e.action === "task:dispatch" || e.action === "task:settle")).toMatchObject([
    { action: "task:dispatch", metadata: { taskRunId: queued!.id, executionId: execution!.id, occurrenceId: queued!.occurrenceId } },
    { action: "task:settle", metadata: { executionStatus: "succeeded", revisionId: task.currentVersionId } }
  ]);
});

it("completes one-time work after success and replaces an expired paused schedule without rewriting versions", async () => {
  const f = await fixture({ kind: "once", at: "2026-01-01T00:15:00Z" });
  const { task } = await f.create();
  await f.lifecycle(task, "pause");
  const paused = await f.inspect(task.id);
  f.advance(interval); await f.triggers.tick();
  await expect(f.lifecycle(paused, "resume")).rejects.toThrow(/passed/);
  await f.version(paused, { ...f.input.configuration.trigger, schedule: { kind: "once", at: "2026-01-01T00:30:00Z" } });
  const revised = await f.inspect(task.id);
  expect(revised).toMatchObject({ status: "paused", version: { ordinal: 2, triggerVersion: 2 } });
  await expect(f.version(paused)).rejects.toThrow();
  await f.lifecycle(revised, "resume");
  f.advance(interval); await f.triggers.tick();
  expect((await f.inspect(task.id)).status).toBe("active");
  await f.settle();
  expect((await f.inspect(task.id)).status).toBe("completed");
  f.advance(interval); await f.triggers.tick();
  expect(await f.rows()).toHaveLength(1);
  expect(await f.history(task.id)).toMatchObject([{ taskVersionId: revised.currentVersionId, status: "succeeded" }]);
  expect((await f.tasks.versions(f.principal, workspace, task.id, current)).data).toMatchObject([
    { id: task.currentVersionId, configuration: f.taskConfiguration }, { id: revised.currentVersionId, ordinal: 2 }
  ]);
});

it("records a failed one-time execution without claiming completion or silently retrying", async () => {
  const f = await fixture({ kind: "once", at: "2026-01-01T00:15:00Z" }), { task } = await f.create();
  vi.spyOn(f.s.executionHandler, "execute").mockResolvedValueOnce({ status: "failed", code: "HANDLER_FAILED" });
  f.advance(interval); await f.triggers.tick(); await f.settle();
  expect(await f.history(task.id)).toMatchObject([{ status: "failed", conditionVerdict: null }]);
  expect(await f.inspect(task.id)).toMatchObject({ status: "blocked", reason: "ONE_TIME_UNFULFILLED", nextRunAt: null });
  f.advance(interval); await f.triggers.tick();
  expect(await f.rows()).toHaveLength(1);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

it("deduplicates manual work, preserves schedule phase and coalesces elapsed intervals during a nonterminal run", async () => {
  const f = await fixture(), { task } = await f.create();
  const first = await f.run(task);
  expect(await f.run(task)).toEqual(first);
  expect((await f.inspect(task.id)).nextRunAt).toBe(task.nextRunAt);
  f.advance(interval * 4); await f.triggers.tick(); await f.triggers.tick();
  expect(await f.history(task.id)).toMatchObject([{ id: first.runId, source: "manual", status: "queued" },
    { source: "schedule", status: "skipped", dueAt: task.nextRunAt, reason: "ACTIVE_EXECUTION" }]);
  expect(await f.rows()).toHaveLength(1);
  await f.settle();
  f.advance(interval); await f.triggers.tick(); await f.settle();
  expect(await f.rows()).toHaveLength(2);
  expect(f.configuration).toHaveBeenCalledTimes(2);
});

it("deduplicates authenticated webhook work and rejects unrelated, stale and cancelled task references", async () => {
  const f = await fixture({ kind: "webhook" }), { task } = await f.create();
  const input = { ...pre(task), triggerId: task.triggerId, triggerVersion: 1, eventId: "checkout-updated" };
  const send = (event = input, actor = f.principal, ws = workspace) => f.tasks.webhook(actor, ws, task.id, event, current).then(r => r.data);
  const first = await send();
  expect(await send()).toEqual(first);
  await expect(send(input, { ...f.principal, principalId: "user-alex" })).rejects.toThrow();
  await expect(send(input, f.principal, "workspace-cloud")).rejects.toThrow();
  await expect(send({ ...input, generation: input.generation + 1 })).rejects.toThrow();
  await expect(send({ ...input, triggerVersion: 2 })).rejects.toThrow();
  await expect(send({ ...input, expectedVersionId: "other-version" })).rejects.toThrow();
  await f.lifecycle(await f.inspect(task.id), "cancel");
  await expect(send()).rejects.toThrow();
  expect(await f.history(task.id)).toMatchObject([{ id: first.runId, source: "webhook", status: "cancelled" }]);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.configuration).not.toHaveBeenCalled();
});

it("blocks dispatch after consent withdrawal and filters protected versions and foreign owners", async () => {
  const f = await fixture(), { task } = await f.create();
  await f.revoke();
  await expect(f.run(task)).rejects.toThrow();
  const blocked = await f.inspect(task.id);
  expect(blocked).toMatchObject({ status: "blocked", reason: "AUTHORITY_UNAVAILABLE", version: null });
  expect(await f.history(task.id)).toEqual([]);
  expect((await f.tasks.versions(f.principal, workspace, task.id, current)).data).toEqual([]);
  await expect(f.lifecycle(blocked, "resume")).rejects.toThrow();
  expect(await f.rows()).toHaveLength(0);
  expect(f.enqueue).not.toHaveBeenCalled();
  const other = { ...f.principal, principalId: "user-alex" };
  expect((await f.tasks.list(other, workspace, current)).data).toEqual([]);
  await expect(f.tasks.inspect(other, workspace, task.id, current)).rejects.toThrow("Task unavailable");
  await expect(f.tasks.change(other, workspace, task.id, { ...pre(blocked), action: "cancel" }, current)).rejects.toThrow();
  expect((await f.audit()).filter(e => e.action === "task:blocked")).toMatchObject([
    { outcome: "denied", metadata: { reasonCode: "AUTHORITY_UNAVAILABLE" } }
  ]);
});

it("requires explicit resume after organisation authority returns", async () => {
  const f = await fixture(), { task } = await f.create();
  const policy = (revision: number, allowBackground: boolean) => f.s.governance.updateConnectorPolicy(f.issuer, {
    allowIndependentConnectors: true, expectedAllowIndependentConnectors: true, expectedRevision: revision,
    restrictions: { ...defaultConnectorRestrictions, allowBackground }
  });
  await policy(0, false);
  f.advance(interval); await f.triggers.tick();
  const blocked = await f.inspect(task.id);
  expect(blocked.status).toBe("blocked");
  await policy(1, true);
  f.advance(interval); await f.triggers.tick();
  expect(f.enqueue).not.toHaveBeenCalled();
  await f.lifecycle(await f.inspect(task.id), "resume");
  f.advance(interval); await f.triggers.tick(); await f.settle();
  expect(f.configuration).toHaveBeenCalledTimes(1);
});

it.each(["membership", "suspension", "agent denial", "share", "credential", "expiry", "delegation", "profile"] as const)(
  "blocks scheduled task dispatch when %s authority is removed", async fault => {
    const f = await fixture(undefined, fault === "delegation" || fault === "credential" || fault === "suspension");
    const { task } = await f.create();
    const { s, principal, issuer, v, access, connectorId } = f;
    if (fault === "membership") {
      await s.workspaces.changeMemberRole(owner, workspace, (await s.identity.memberships.findByWorkspaceAndUser(workspace, issuer.principalId))!.id, "owner");
      await s.workspaces.removeMember(issuer, workspace, (await s.identity.memberships.findByWorkspaceAndUser(workspace, principal.principalId))!.id);
    }
    if (fault === "suspension") await s.users.update({ ...issuer, principalId: "user-olivia" }, principal.principalId, { status: "suspended" });
    if (fault === "agent denial") await s.resourceGrants.add(owner, workspace, { subjectType: "user", subjectId: principal.principalId,
      resourceType: "agent", resourceId: v.agentProfileId, actions: ["agent:execute"], effect: "deny", expiresAt: null });
    if (fault === "share") {
      const share = s.awsRepository.get(connectorId)?.shares.find(row => row.workspaceId === workspace);
      await s.awsConnectors.share(issuer, connectorId, { workspaceId: workspace, status: "revoked", expectedRevision: share!.revision });
    }
    if (fault === "credential") await s.connectorGovernance.revoke(issuer, workspace, connectorId, null, access.revision, current);
    if (fault === "expiry") f.advance(86_400_000);
    if (fault === "delegation") await f.revoke();
    if (fault === "profile") expect(await s.compositionRepository.appendVersion({ ...v, version: v.version + 1, id: v.id + "-next" }, v.id)).toBe("updated");
    f.advance(interval); await f.triggers.tick();
    expect(await f.rows()).toHaveLength(0);
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.configuration).not.toHaveBeenCalled();
    expect(s.triggerRepository.task(task.id)?.definition).toMatchObject({ status: "blocked", reason: "AUTHORITY_UNAVAILABLE" });
  });

it("keeps a reviewed private skill version in actual model messages and requires new consent after selection changes", async () => {
  const f = await fixture({ kind: "webhook" });
  const { s, principal, issuer, connectorId, v } = f;
  const skill = await s.management.saveSkill(principal, workspace, privateDraft);
  const select = (revision: number, version: number) => s.management.select(principal, workspace, v.agentProfileId, {
    expectedVersionId: v.id, expectedRevision: revision, skill: { id: skill.id, version }
  });
  const consent = async (selectionRevision: number) => {
    let access = (await s.connectorGovernance.inspect(issuer, workspace, connectorId, current)).data;
    const ids = [];
    for (const target of access.targets.filter(row => row.providerResourceId.endsWith(":checkout"))) {
      access = (await s.connectorGovernance.create(issuer, workspace, connectorId, {
        expectedRevision: access.revision, principalId: principal.principalId, target, expiresAt: access.observedAt + 86_400_000,
        authorisation: { kind: "background-consent", agentProfileId: v.agentProfileId, agentProfileVersionId: v.id, selectionRevision, delegationId: null }
      }, current)).data;
      ids.push(access.grants.at(-1)!.id);
    }
    return { ...f.input.configuration.trigger, selectionRevision, consentIds: ids };
  };
  await select(0, 1);
  const trigger = await consent(1);
  const { task } = await f.create({ configuration: { ...f.taskConfiguration, trigger } });
  const nextText = "Inspect configuration changes before comparing intervals.";
  await s.management.saveSkill(principal, workspace, { ...privateDraft, skillId: skill.id, expectedVersion: 1, instructions: nextText });
  const model = vi.spyOn(ScriptedModelAdapter.prototype, "invoke");
  try {
    await f.run(task); await f.settle();
    expect(model.mock.calls.some(([request]) => JSON.stringify(request.messages).includes(privateDraft.instructions))).toBe(true);
    expect(model.mock.calls.some(([request]) => JSON.stringify(request.messages).includes(nextText))).toBe(false);
    await select(1, 2);
    await expect(f.run(await f.inspect(task.id), "stale-selection")).rejects.toThrow();
    const blocked = await f.inspect(task.id);
    expect(blocked.status).toBe("blocked");
    await f.version(blocked, await consent(2));
    const revised = await f.inspect(task.id);
    await f.lifecycle(revised, "resume");
    model.mockClear();
    await f.run(await f.inspect(task.id), "reviewed-selection"); await f.settle();
    expect(model.mock.calls.some(([request]) => JSON.stringify(request.messages).includes(nextText))).toBe(true);
    expect(s.triggerRepository.task(task.id)?.versions.map(row => row.composition.skills.at(-1))).toEqual([
      { id: skill.id, version: 1 }, { id: skill.id, version: 2 }
    ]);
    expect((await f.rows()).map(row => row.compositionSnapshot.skills.at(-1))).toEqual([
      { id: skill.id, version: 1 }, { id: skill.id, version: 2 }
    ]);
  } finally { model.mockRestore(); }
});

it("fences active runs and ordinary trigger mutations while retaining execution history", async () => {
  const f = await fixture({ kind: "webhook" }), { task } = await f.create();
  await f.run(task);
  const active = await f.inspect(task.id);
  for (const operation of ["pause", "resume", "cancel", "version"] as const)
    await expect(f.triggers.change(f.principal, workspace, task.triggerId, operation, active.revision, active.generation, current, f.input.configuration.trigger)).rejects.toThrow();
  await expect(f.triggers.webhook(f.principal, workspace, task.triggerId, { generation: active.generation, version: 1, eventId: "bypass" }, current)).rejects.toThrow();
  const entered = latch(), release = latch();
  f.barrier.mockImplementationOnce(async () => { entered.open(); await release.wait; });
  const worker = f.s.executionWorker.processNext();
  await entered.wait;
  try {
    await f.lifecycle(active, "pause");
    expect((await f.inspect(task.id)).status).toBe("paused");
  } finally { release.open(); await worker; }
  await f.triggers.tick();
  expect(await f.history(task.id)).toMatchObject([{ status: "cancelled", taskVersionId: active.currentVersionId }]);
  expect(f.configuration).not.toHaveBeenCalled();
  await expect(f.lifecycle(active, "resume")).rejects.toThrow();
  const paused = await f.inspect(task.id);
  await f.version(paused);
  const revised = await f.inspect(task.id);
  await f.lifecycle(revised, "resume");
  await f.run(await f.inspect(task.id), "new-version");
  await f.settle();
  expect(await f.history(task.id)).toMatchObject([{ status: "cancelled", taskVersionId: active.currentVersionId },
    { status: "succeeded", taskVersionId: revised.currentVersionId }]);
});

it("fences a preparing occurrence when a task is paused during admission", async () => {
  const f = await fixture(), { task } = await f.create();
  const entered = latch(), release = latch(), create = f.s.executionRepository.create.bind(f.s.executionRepository);
  vi.spyOn(f.s.executionRepository, "create").mockImplementationOnce(async (...args) => { entered.open(); await release.wait; return create(...args); });
  f.advance(interval);
  const dispatch = f.triggers.tick();
  await entered.wait;
  try {
    await f.lifecycle(await f.inspect(task.id), "pause");
    expect(await f.history(task.id)).toMatchObject([{ status: "skipped", reason: "CONFIGURATION_CHANGED" }]);
  } finally { release.open(); await dispatch; }
  expect(await f.rows()).toEqual([]);
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.configuration).not.toHaveBeenCalled();
});

it.each(["before issue", "after issue", "cancel after issue"] as const)("fences a task provider result for %s", async timing => {
  const f = await fixture(), { task } = await f.create();
  await f.run(task);
  const entered = latch(), release = latch();
  if (timing !== "before issue") f.configuration.mockImplementationOnce(async ctx => {
    const result = await SyntheticLambdaData.prototype.configuration.call(f.provider, ctx);
    entered.open(); await release.wait; return result;
  });
  else {
    let admissions = 0;
    f.barrier.mockImplementation(async stage => {
      if (stage === "after-admission" && ++admissions === 2) { entered.open(); await release.wait; }
    });
  }
  const worker = f.s.executionWorker.processNext();
  await entered.wait;
  try {
    if (timing === "cancel after issue") await f.lifecycle(await f.inspect(task.id), "cancel");
    else await f.revoke();
  }
  finally { release.open(); await worker; }
  await f.triggers.tick();
  const [run] = await f.rows();
  expect(run?.status).toBe(timing === "cancel after issue" ? "cancelled" : "failed");
  expect(f.configuration).toHaveBeenCalledTimes(timing === "before issue" ? 0 : 1);
  expect(f.s.executionRepository.protectedResult(run!, current)).toBeNull();
  await expect(f.s.executionService.getResult(f.principal, workspace, run!.id)).rejects.toThrow();
  if (timing !== "before issue") {
    const scope = { ...run!, executionId: run!.id };
    const invocation = (await f.s.executionRepository.toolInvocations.listInvocations(scope)).find(row => row.tool.id === "lambda-config")!;
    expect(await f.s.executionRepository.toolInvocations.findLateEvidence(scope, invocation.invocationId, invocation.attempts[0]!.attemptId)).toBeTruthy();
  }
});

it.each([
  { at: "2026-03-08T06:59:00Z", localTime: "02:30", due: "2026-03-09T06:30:00.000Z", later: 1 },
  { at: "2026-11-01T04:00:00Z", localTime: "01:30", due: "2026-11-01T05:30:00.000Z", later: 3_600_000 }
])("preserves UTC occurrence identity across the New York DST boundary at $at", async sample => {
  const platform = await triggerPlatform();
  platform.clock.advance(Date.parse(sample.at) - platform.clock.now().getTime());
  const f = await fixture({ kind: "calendar", localTime: sample.localTime, timeZone: "America/New_York" }, false, platform);
  const { task } = await f.create();
  expect(task.nextRunAt).toBe(sample.due);
  f.advance(Date.parse(sample.due) - Date.parse(sample.at) - 1); await f.triggers.tick();
  expect(f.enqueue).not.toHaveBeenCalled();
  f.advance(1); await f.triggers.tick(); await f.settle();
  f.advance(sample.later); await f.triggers.tick();
  expect(await f.history(task.id)).toMatchObject([{ dueAt: sample.due, status: "succeeded" }]);
  expect(f.configuration).toHaveBeenCalledTimes(1);
});

it("requires task pause before connector migration and preserves task and run provenance afterwards", async () => {
  const f = await fixture(), { task } = await f.create(), { s, issuer, principal } = f;
  await s.workspaces.changeMemberRole(owner, workspace, (await s.identity.memberships.findByWorkspaceAndUser(workspace, issuer.principalId))!.id, "owner");
  await s.workspaces.addMember({ ...owner, principalId: "user-maya" }, "workspace-checkout", "olivia@example.test", "editor");
  await f.run(task); await f.settle();
  const assess = () => s.migrations.assess(issuer, workspace, { to: "independent", groupAction: "map", generation: task.generation }, "task-migration", current).then(r => r.data);
  expect((await assess()).blockers).toContain("MANAGEMENT_AUTHORITY");
  await f.lifecycle(await f.inspect(task.id), "pause");
  const before = s.triggerRepository.task(task.id)!;
  const rows = await f.rows();
  const plan = await assess();
  expect(plan.blockers).toEqual([]);
  await s.migrations.decide(issuer, workspace, plan.id, { decision: "confirm", expectedRevision: plan.revision, generation: task.generation }, "task-migration", current);
  expect(s.triggerRepository.task(task.id)).toEqual(before);
  expect(await f.rows()).toEqual(rows);
  const destination = plan.mappings.find(row => row.source.providerResourceId.endsWith(":checkout"))!.destination.connectorId;
  expect((await s.connectorGovernance.inspect(issuer, workspace, destination, current)).data.grants).toEqual([]);
  expect((await f.inspect(task.id)).status).toBe("paused");
  await expect(f.lifecycle(await f.inspect(task.id), "resume")).rejects.toThrow();
  await expect(s.executionService.getResult(principal, workspace, rows[0]!.id)).rejects.toThrow();
  f.advance(interval); await f.triggers.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});

it.each(["reservation", "admission", "publication", "publication acknowledgement", "correlation"] as const)("recovers the same occurrence after interrupted %s", async boundary => {
  const f = await fixture(), { task } = await f.create(), repo = f.s.triggerRepository;
  const commit = repo.commit.bind(repo);
  if (boundary === "reservation" || boundary === "correlation") vi.spyOn(repo, "commit").mockImplementation(async (...args) => {
    const action = args[2].action;
    if (action === (boundary === "reservation" ? "task:due" : "task:dispatch")) {
      await commit(...args);
      vi.mocked(repo.commit).mockRestore();
      throw new Error("Lost acknowledgement");
    }
    return commit(...args);
  });
  if (boundary === "admission") {
    const create = f.s.executionRepository.create.bind(f.s.executionRepository);
    vi.spyOn(f.s.executionRepository, "create").mockImplementationOnce(async (...args) => {
      await create(...args);
      throw new Error("Lost admission acknowledgement");
    });
  }
  if (boundary === "publication") f.enqueue.mockRejectedValueOnce(new Error("Queue unavailable"));
  if (boundary === "publication acknowledgement") f.enqueue.mockImplementationOnce(async delivery => {
    await InMemoryExecutionQueue.prototype.enqueue.call(f.s.executionQueue, delivery);
    throw new Error("Lost queue acknowledgement");
  });
  f.advance(interval); expect(await f.triggers.tick()).toBe(1000);
  const [original] = repo.task(task.id)!.task!.runs;
  f.advance(1000); await f.triggers.tick(); await f.settle();
  expect(repo.task(task.id)?.task?.runs).toEqual([original]);
  expect(await f.rows()).toHaveLength(1);
  expect(await f.history(task.id)).toMatchObject([{ id: original!.id, status: "succeeded" }]);
  expect(f.enqueue).toHaveBeenCalledTimes(boundary.startsWith("publication") ? 2 : 1);
  expect(f.configuration).toHaveBeenCalledTimes(1);
  expect((await f.audit()).filter(e => e.action === "task:dispatch")).toHaveLength(1);
});

it("enforces owner capacity at commit and bounds manual requests independently of retries", async () => {
  const f = await fixture();
  const { task } = await f.create();
  const submissions = await Promise.allSettled(Array.from({ length: taskLimits.perOwner }, (_, i) => f.create({ operationId: "create-" + i })));
  expect(submissions.filter(s => s.status === "fulfilled")).toHaveLength(taskLimits.perOwner - 1);
  expect(f.s.triggerRepository.all()).toHaveLength(taskLimits.perOwner);
  for (let i = 0; i < taskLimits.manualPerMinute; i++) {
    const active = await f.inspect(task.id);
    await f.run(active, "run-" + i);
    await f.settle();
  }
  await expect(f.run(await f.inspect(task.id), "extra")).rejects.toThrow();
  expect((await f.history(task.id))).toHaveLength(taskLimits.manualPerMinute);
  expect(f.configuration).toHaveBeenCalledTimes(taskLimits.manualPerMinute);
});

it("enforces immutable version capacity without reserving an unrelated trigger", async () => {
  const f = await fixture(), { task } = await f.create({ activate: false });
  for (let i = 1; i < taskLimits.versions; i++) await f.version(await f.inspect(task.id));
  const before = f.s.triggerRepository.task(task.id);
  await expect(f.version(await f.inspect(task.id))).rejects.toThrow();
  expect(f.s.triggerRepository.task(task.id)).toEqual(before);
  expect(f.s.triggerRepository.all()).toHaveLength(1);
  expect(before?.versions).toHaveLength(taskLimits.versions);
});

it("blocks at retained run capacity without evicting webhook deduplication identities", async () => {
  const f = await fixture({ kind: "webhook" }), { task } = await f.create();
  const repo = f.s.triggerRepository, row = repo.task(task.id)!, trigger = row.definition, retained = row.task!.runs;
  const dueAt = task.createdAt;
  for (let i = 0; i < taskLimits.runs - 1; i++) {
    const occurrenceId = "retained-occurrence-" + i;
    row.occurrences.push({ id: occurrenceId, triggerId: task.triggerId, version: 1, dueAt,
      key: occurrenceKey(trigger, "webhook:retained-" + i), status: "skipped", reason: "ACTIVE_EXECUTION", executionId: null });
    retained.push({ id: "task-run-" + occurrenceId, occurrenceId, taskVersionId: task.currentVersionId, source: "webhook", dueAt, createdAt: dueAt });
  }
  const audit = f.s.audit.createEvent({ ...f.principal, actorId: f.principal.principalId, workspaceId: workspace,
    action: "task:skip", resourceType: "task", resourceId: task.id, outcome: "success" });
  expect(await repo.commit(row, trigger.revision++, audit, current)).toBe(true);
  const webhook = (t: AgentTask, eventId: string) => f.tasks.webhook(f.principal, workspace, task.id,
    { ...pre(t), triggerId: task.triggerId, triggerVersion: 1, eventId }, current).then(r => r.data);
  const revision = await f.inspect(task.id);
  const final = await webhook(revision, "final");
  expect(await webhook(revision, "final")).toEqual(final);
  await expect(webhook(await f.inspect(task.id), "overflow")).rejects.toThrow();
  expect(await f.inspect(task.id)).toMatchObject({ status: "blocked", reason: "HISTORY_FULL" });
  const stored = repo.task(task.id)!;
  expect(stored.task!.runs).toHaveLength(taskLimits.runs);
  expect(stored.occurrences[0]!.key).toBe(occurrenceKey(trigger, "webhook:retained-0"));
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(await f.rows()).toHaveLength(1);
  await f.settle();
  expect((await f.rows())[0]?.status).toBe("succeeded");
  expect((await f.inspect(task.id)).status).toBe("blocked");
});

it("retires a held dispatch and all task identities on generation replacement", async () => {
  const f = await fixture(), { task } = await f.create();
  const entered = latch(), release = latch(), create = f.s.executionRepository.create.bind(f.s.executionRepository);
  vi.spyOn(f.s.executionRepository, "create").mockImplementationOnce(async (...args) => { entered.open(); await release.wait; return create(...args); });
  f.advance(interval);
  const retired = f.triggers.tick();
  await entered.wait;
  try {
    await f.runtime.load("lambda-investigation");
  } finally { release.open(); await retired; }
  expect(f.runtime.state.simulationGeneration).not.toBe(task.generation);
  expect(f.runtime.state.triggerRepository.task(task.id)).toBeNull();
  expect(await f.rows()).toHaveLength(0);
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.configuration).not.toHaveBeenCalled();
  await expect(f.inspect(task.id)).rejects.toThrow();
  expect(await f.runtime.state.triggerRepository.all()).toHaveLength(0);
  expect(await f.runtime.state.identity.accounts.findById(owner.principalId)).toBeTruthy();
});
