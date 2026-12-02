import { expect, it, vi } from "vitest";
import { AgentTaskConfigurationDto, TaskRunDto, TaskNotificationDto } from "@agentcontext/contracts";
import { InvestigationReportDto } from "@agentcontext/contracts/investigation";
import type { AgentTask, AgentTaskConfiguration } from "@agentcontext/domain";
import { latch, workspace } from "./graph-test-fixture";
import { current, setupTriggerAuthority, triggerPlatform } from "./trigger-test-fixture";

const interval = 900_000;
const question = "What is the checkout Lambda duration?";
const pre = (task: AgentTask) => ({ generation: task.generation, expectedRevision: task.revision, expectedVersionId: task.currentVersionId });
const quietHours = { timeZone: "Africa/Johannesburg", start: "22:00", end: "02:30" };

async function fixture(options: { collection?: boolean; report?: boolean; fixed?: boolean; personal?: boolean; question?: string; advanceBeforeConsent?: number } = {}) {
  const platform = await triggerPlatform(undefined, options.fixed ? "connector-outage" : "lambda-investigation");
  if (options.advanceBeforeConsent) platform.runtime.state.clock.advance(options.advanceBeforeConsent);
  const text = options.question ?? (options.report ? "What is the configuration of checkout?" : question);
  const f = await setupTriggerAuthority(undefined, options.personal, text, platform);
  const { s, principal } = f;
  if (options.fixed) s.controls.change({ operation: "clear-all", expectedGeneration: s.simulationGeneration, expectedRevision: s.controls.controlRevision });
  const conversation = options.collection ? null : (await s.notifications.createConversation(principal, workspace, current)).data;
  const config = AgentTaskConfigurationDto.parse({ name: "Checkout monitoring", instructions: "Inspect the selected Lambda using appropriate evidence.",
    trigger: f.input, condition: options.report ? { kind: "unconditional" } : { kind: "threshold", metric: "lambda.duration.p95", operator: "gt", value: 500, unit: "ms" },
    notificationPolicy: { kind: options.report ? "recurring_report" : "on_transition", destination: conversation ?
      { kind: "conversation", conversationId: conversation.id } : { kind: "collection" } }, stopRule: { kind: "schedule" },
    requestedBudgets: { maxSteps: 20, maxToolInvocations: 10, maxDurationMs: 15_000, maxRetries: 0 } });
  let value: number | null = 620;
  const provider = f.provider.metrics.bind(f.provider);
  const metrics = vi.spyOn(f.provider, "metrics").mockImplementation(async (ctx, q) => {
    const raw = await provider(ctx, q);
    if (q.metric !== "Duration") return raw;
    if (value === null) return { ...raw, summary: { expectedMinutes: raw.summary.expectedMinutes, observedMinutes: 0,
      complete: false, value: null, invocations: 0, errors: 0, errorRate: null },
    datapoints: raw.datapoints.map(p => ({ ...p, value: null, observedMinutes: 0 })) };
    return { ...raw, summary: { ...raw.summary, value }, datapoints: raw.datapoints.map(p => ({ ...p, value: p.value === null ? null : value })) };
  });
  const create = (overrides: Partial<AgentTaskConfiguration> = {}, operationId = "monitor") => s.tasks.create(principal, workspace,
    { generation: s.simulationGeneration, configuration: { ...config, ...overrides }, confirmed: true, activate: true, operationId }, current).then(r => r.data.task);
  const advance = (ms: number) => options.fixed ? s.clock.advance(ms) : f.advance(ms);
  const run = async (skipDelivery = false) => {
    advance(interval); await s.triggers.tick(); await s.executionWorker.processNext(); await s.triggers.tick();
    if (!skipDelivery) await s.notifications.tick();
  };
  const row = (task: AgentTask) => s.triggerRepository.task(task.id)!;
  const history = async (task: AgentTask) => (await s.tasks.runs(principal, workspace, task.id, current)).data.map(r => TaskRunDto.parse(r));
  const notices = async () => (await s.notifications.list(principal, workspace, {}, current)).data;
  const messages = () => s.notificationRepository.messages(conversation!.id);
  const visibleMessages = async () => (await s.notifications.conversationMessages(principal, workspace, conversation!.id, undefined, current)).data.items;
  const createQuiet = () => create({ notificationPolicy: { kind: "first_match", destination: { kind: "conversation", conversationId: conversation!.id }, quietHours } });
  const audit = () => s.identity.audit.listByOrganisation(principal.organisationId);
  const deny = (resourceType: "agent" | "tool", resourceId: string, action: "agent:execute" | "tool:read", subjectId = principal.principalId) =>
    s.resourceGrants.add(principal, workspace, { resourceType, resourceId, subjectType: "user", subjectId,
      actions: [action], effect: "deny", expiresAt: null });
  return { ...f, config, create, createQuiet, advance, run, row, history, notices, messages, visibleMessages, audit, deny, conversation, metrics,
    sample: (next: number | null) => { value = next; } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function notificationEffects(f: Fixture, task: AgentTask, id: string) {
  const repo = f.s.notificationRepository, progress = repo.get(id);
  const events = (await f.audit()).filter(event => event.metadata.notificationId === id);
  return { intents: f.row(task).task!.monitoring!.intents.length, progress: Number(!!progress),
    staged: Number(!!repo.stagedMessage(f.conversation!.id, id)), committed: f.messages().length,
    attempts: progress?.delivery.attempts ?? 0, successes: events.filter(e => e.action === "notification:deliver").length,
    denials: events.filter(e => e.action === "notification:deny").length };
}

it("atomically settles one native threshold match with one intent, delivery, attributed message and audit trail", async () => {
  const f = await fixture(), task = await f.create();
  await f.run(); await Promise.all([f.s.triggers.tick(), f.s.notifications.tick(), f.s.notifications.tick()]);
  const [run] = await f.history(task), [e] = await f.rows();
  expect(await f.rows()).toHaveLength(1);
  expect(f.row(task).task!.runs).toHaveLength(1);
  const monitoring = f.row(task).task!.monitoring!;
  expect(Object.keys(monitoring.evaluations)).toEqual([run!.id]);
  expect(Object.keys(monitoring.states)).toEqual([task.currentVersionId]);
  expect(monitoring.intents).toHaveLength(1);
  expect(monitoring).toMatchObject({ evaluations: { [run!.id]: { verdict: "match" } },
    states: { [task.currentVersionId]: { definitive: "match", episodeId: run!.occurrenceId } }, intents: [{ executionId: e!.id }] });
  expect(run).toMatchObject({ status: "succeeded", conditionVerdict: "match", executionId: e!.id, conditionEvaluation: {
    reason: "PREDICATE_MATCH", predicates: [{ observed: 620 }], evidence: [{ source: "tool", region: "eu-west-1" }] } });
  const { items, unread } = await f.notices();
  expect(unread).toBe(1);
  const notice = TaskNotificationDto.parse(items[0]);
  expect(items).toHaveLength(1);
  expect(notice).toMatchObject({ taskId: task.id, taskVersionId: task.currentVersionId, taskRunId: run!.id, occurrenceId: run!.occurrenceId,
    executionId: e!.id, evidence: run!.conditionEvaluation!.evidence, delivery: { attempts: 1, status: "delivered" } });
  expect(f.messages()).toMatchObject([{ kind: "task_notification", notificationId: notice.id, id: notice.delivery.reference }]);
  expect((await f.audit()).filter(a => ["task:settle", "notification:attempt", "notification:deliver"].includes(a.action))).toMatchObject([
    { action: "task:settle", metadata: { notificationId: notice.id, conditionVerdict: "match" } },
    { action: "notification:attempt" }, { action: "notification:deliver" }
  ]);
  expect((await f.s.notifications.read(f.principal, workspace, notice.id, current, true)).data.readAt).not.toBeNull();
  await f.s.notifications.read(f.principal, workspace, notice.id, current, true);
  expect((await f.audit()).filter(a => a.action === "notification:read")).toHaveLength(1);
  expect((await f.notices()).unread).toBe(0);
  await expect(f.s.notifications.read(f.issuer, workspace, notice.id, current)).rejects.toThrow();
  await expect(f.s.notifications.read(f.principal, "workspace-checkout", notice.id, current)).rejects.toThrow();
  await f.revoke();
  expect((await f.notices()).items).toEqual([]);
  await expect(f.s.notifications.read(f.principal, workspace, notice.id, current)).rejects.toThrow();
  expect(await f.visibleMessages()).toEqual([]);
  expect(f.s.notificationRepository.get(notice.id)?.delivery.status).toBe("delivered");
  expect(await notificationEffects(f, task, notice.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 1,
    attempts: 1, successes: 1, denials: 0 });
});

it("rejects incompatible stop, report, webhook and objective combinations at review and confirmation", async () => {
  const f = await fixture(), config = f.config;
  const variations: Partial<AgentTaskConfiguration>[] = [
    { stopRule: { kind: "after_match" }, notificationPolicy: { kind: "none" } },
    { notificationPolicy: { kind: "recurring_report", destination: { kind: "collection" } } },
    { trigger: { ...config.trigger, schedule: { kind: "webhook" } } },
    { trigger: { ...config.trigger, investigation: { question: "What is the checkout Lambda configuration?" } } }
  ];
  for (const override of variations) {
    await expect(f.s.tasks.review(f.principal, workspace, { generation: f.s.simulationGeneration, configuration: { ...config, ...override } }, current)).rejects.toThrow();
    await expect(f.create(override)).rejects.toThrow();
  }
  expect(f.s.triggerRepository.all()).toEqual([]);
  expect(await f.rows()).toEqual([]);
});

it("settles one weekday monitoring occurrence and skips the weekend", async () => {
  const hour = 3_600_000;
  const f = await fixture({ fixed: true, advanceBeforeConsent: 23 * hour });
  const configuration = AgentTaskConfigurationDto.parse({ ...f.config,
    trigger: { ...f.config.trigger, schedule: { kind: "calendar", weekday: "weekdays", timeZone: "Africa/Johannesburg", localTime: "13:15" } } });
  const { data: review } = await f.s.tasks.review(f.principal, workspace, { generation: f.s.simulationGeneration, configuration }, current);
  expect(review).toMatchObject({ nextRunAt: "2026-01-16T11:15:00.000Z",
    monitoring: { metrics: ["lambda.duration.p95"], destination: "conversation" },
    privateSkill: null, scope: { connectorId: f.connectorId, region: "eu-west-1" },
    executionInput: { investigation: { question, taskInstructions: configuration.instructions } } });
  const task = await f.create(configuration);
  await f.run();
  expect(await f.history(task)).toMatchObject([{ dueAt: review.nextRunAt, status: "succeeded", conditionVerdict: "match" }]);
  expect(await f.visibleMessages()).toHaveLength(1);
  const [n] = f.row(task).task!.monitoring!.intents;
  expect(f.row(task).definition.nextDue).toBe("2026-01-19T11:15:00.000Z");
  for (const day of ["2026-01-17", "2026-01-18"]) {
    f.advance(24 * hour);
    expect(f.s.clock.now().toISOString()).toBe(day + "T11:15:00.000Z");
    await f.s.triggers.tick();
    expect(f.row(task).definition).toMatchObject({ status: "active", nextDue: "2026-01-19T11:15:00.000Z" });
  }
  expect(f.row(task).task!.runs).toHaveLength(1);
  expect(await notificationEffects(f, task, n!.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 1,
    attempts: 1, successes: 1, denials: 0 });
});

it("rejects conditional confirmation and replacement when consent is revoked after review", async () => {
  const f = await fixture(), { s, principal } = f;
  const task = await f.create();
  await s.tasks.change(principal, workspace, task.id, { ...pre(task), action: "pause" }, current);
  const paused = (await s.tasks.inspect(principal, workspace, task.id, current)).data;
  const configuration = { ...f.config, instructions: "Record the observed Lambda duration and the evidence gap." };
  const { data } = await s.tasks.review(principal, workspace, { generation: task.generation, configuration }, current);
  expect(data).toMatchObject({ monitoring: { destination: "conversation" },
    executionInput: { investigation: { taskInstructions: configuration.instructions } } });
  await f.revoke();
  await expect(f.create(configuration, "revoked-confirmation")).rejects.toThrow();
  await expect(s.tasks.change(principal, workspace, task.id,
    { ...pre(paused), action: "version", confirmed: true, configuration }, current)).rejects.toThrow();
  const stored = f.row(task);
  expect(s.triggerRepository.all()).toHaveLength(1);
  expect(stored.task!.versions.map(version => version.configuration)).toEqual([f.config]);
  expect(stored.task!.runs).toEqual([]);
  expect(stored.task!.monitoring?.intents ?? []).toEqual([]);
  expect(await f.rows()).toEqual([]);
  expect(f.messages()).toEqual([]);
});

it("keeps no-match and indeterminate silent and preserves a matching episode through uncertainty", async () => {
  const f = await fixture(), task = await f.create();
  f.sample(100); await f.run();
  expect((await f.history(task))[0]).toMatchObject({ status: "succeeded", conditionVerdict: "no-match" });
  expect(f.row(task).task!.monitoring!.intents).toEqual([]);
  expect(f.messages()).toEqual([]);
  f.sample(620); await f.run();
  const first = f.row(task).task!.monitoring!.states[task.currentVersionId]!;
  f.sample(null); await f.run();
  expect((await f.history(task)).at(-1)).toMatchObject({ conditionVerdict: "indeterminate" });
  expect(f.row(task).task!.monitoring!.states[task.currentVersionId]).toMatchObject({ definitive: "match", episodeId: first.episodeId, previous: first.previous });
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(1);
  expect(f.messages()).toHaveLength(1);
});

it("deduplicates repeated matches and opens a new episode after a definitive no-match", async () => {
  const f = await fixture(), task = await f.create();
  await f.run();
  const firstEpisode = f.row(task).task!.monitoring!.states[task.currentVersionId]!.episodeId;
  await f.run();
  expect(f.messages()).toHaveLength(1);
  f.sample(100); await f.run();
  f.sample(620); await f.run();
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(2);
  expect(f.messages()).toHaveLength(2);
  expect(f.row(task).task!.monitoring!.states[task.currentVersionId]!.episodeId).not.toBe(firstEpisode);
});

it("enforces cooldown across consecutive matching occurrences", async () => {
  const f = await fixture({ collection: true });
  const destination = { kind: "collection" } as const;
  const task = await f.create({ notificationPolicy: { kind: "on_match", cooldownMinutes: 30, destination } });
  await f.run(); await f.run(); await f.run();
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(2);
});

it("keeps first-match state scoped to the immutable version", async () => {
  const f = await fixture({ collection: true });
  const policy = { kind: "first_match", destination: { kind: "collection" } } as const;
  const task = await f.create({ notificationPolicy: policy });
  await f.run();
  const get = () => f.s.tasks.inspect(f.principal, workspace, task.id, current).then(r => r.data);
  const change = (command: Parameters<typeof f.s.tasks.change>[3]) => f.s.tasks.change(f.principal, workspace, task.id, command, current);
  await change({ ...pre(await get()), action: "pause" });
  await change({ ...pre(await get()), action: "version", confirmed: true,
    configuration: { ...f.config, notificationPolicy: policy } });
  await change({ ...pre(await get()), action: "resume" });
  await f.run(); f.sample(100); await f.run(); f.sample(620); await f.run();
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(2);
  expect(Object.keys(f.row(task).task!.monitoring!.states)).toHaveLength(2);
});

it("records two recurring reports with independent native configuration provenance", async () => {
  const f = await fixture({ report: true }), task = await f.create();
  await f.run(); await f.run();
  const { items } = await f.notices();
  expect(items).toHaveLength(2);
  expect(new Set(items.map(n => n.executionId)).size).toBe(2);
  expect(new Set(items.map(n => n.evidence[0]!.invocationId)).size).toBe(2);
  expect(f.configuration).toHaveBeenCalledTimes(2);
  expect(f.messages()).toHaveLength(2);
  expect((await f.history(task)).map(r => r.conditionEvaluation?.reason)).toEqual(["REPORT_OBSERVED", "REPORT_OBSERVED"]);
});

it("compares native error rate as a ratio and allows monitoring with no delivery policy", async () => {
  const f = await fixture({ collection: true, question: "What is the checkout Lambda error rate?" });
  const task = await f.create({ condition: { kind: "threshold", metric: "lambda.errorRate", unit: "ratio", operator: "gte", value: 0 },
    notificationPolicy: { kind: "none" } });
  await f.run();
  const [run] = await f.history(task);
  const outputs = await Promise.all(f.metrics.mock.results.map(result => result.value));
  const index = f.metrics.mock.calls.findIndex(([, query]) => query.metric === "Errors");
  expect(index).toBeGreaterThanOrEqual(0);
  expect(run).toMatchObject({ conditionVerdict: "match", conditionEvaluation: { predicates: [{ metric: "lambda.errorRate",
    observed: outputs[index]!.summary.errorRate }], notificationId: null } });
  expect((await f.notices()).items).toEqual([]);
});

it.each(["execution", "resource", "region", "window"] as const)("ignores native references with the wrong %s", async (field) => {
  const f = await fixture(), task = await f.create();
  const original = f.s.executionService.resultDisclosure.bind(f.s.executionService);
  vi.spyOn(f.s.executionService, "resultDisclosure").mockImplementationOnce(async (...args) => {
    const view = await original(...args);
    const report = InvestigationReportDto.parse(view.data);
    if (field === "execution") report.executionId = "different-execution";
    for (const link of report.evidence) {
      if (link.tool.id !== "lambda-metrics" || !link.resource || !link.window) continue;
      if (field === "resource") { link.resource.name = "archive"; link.resource.resourceId = link.resource.resourceId.replace(/:checkout$/u, ":archive"); }
      if (field === "region") { link.resource.region = "us-east-1"; link.resource.resourceId = link.resource.resourceId.replace(":eu-west-1:", ":us-east-1:"); }
      if (field === "window") link.window = { start: "2025-12-31T12:00:00.000Z", end: "2025-12-31T12:15:00.000Z" };
    }
    return { ...view, data: report };
  });
  await f.run();
  expect((await f.history(task))[0]).toMatchObject({ status: "succeeded", conditionVerdict: "indeterminate", conditionEvaluation: { evidence: [] } });
  expect(f.row(task).task!.monitoring!.intents).toEqual([]);
  expect(f.messages()).toEqual([]);
});

it.each(["pause", "cancel"] as const)("fences a late provider response after %s", async (action) => {
  const f = await fixture(), task = await f.create({ stopRule: { kind: "after_match" } });
  const entered = latch(), release = latch();
  const original = f.metrics.getMockImplementation()!;
  f.metrics.mockImplementationOnce(async (...args) => {
    const payload = await original(...args);
    entered.open(); await release.wait;
    return payload;
  });
  f.advance(interval); await f.s.triggers.tick();
  const worker = f.s.executionWorker.processNext();
  await entered.wait;
  try {
    const active = (await f.s.tasks.inspect(f.principal, workspace, task.id, current)).data;
    await f.s.tasks.change(f.principal, workspace, task.id, { ...pre(active), action }, current);
  } finally { release.open(); }
  await worker; await f.s.triggers.tick(); await f.s.notifications.tick();
  const [execution] = await f.rows();
  expect(execution).toMatchObject({ status: "cancelled" });
  expect(f.row(task).task!.monitoring!.intents).toEqual([]);
  expect(f.messages()).toEqual([]);
  expect(f.s.executionRepository.protectedResult(execution!, current)).toBeNull();
  const ledger = await f.s.executionRepository.toolInvocations.listInvocations({ ...execution!, executionId: execution!.id });
  expect(ledger.some(invocation => invocation.tool.id === "lambda-metrics")).toBe(true);
});

it("recovers failed and ambiguously acknowledged intent commits, completes once, and retries delivery independently", async () => {
  const f = await fixture(), task = await f.create({ stopRule: { kind: "after_match" } });
  const repo = f.s.triggerRepository, base = repo.commit.bind(repo);
  let failures = 0;
  vi.spyOn(repo, "commit").mockImplementation(async (...args) => {
    if (args[2].action !== "task:complete") return base(...args);
    if (++failures === 1) throw new Error("Unavailable before write");
    await base(...args);
    throw new Error("Lost settlement acknowledgement");
  });
  await f.run(true);
  expect(f.row(task).definition.status).toBe("active");
  expect(f.row(task).task!.monitoring).toBeUndefined();
  await expect(f.s.tasks.runNow(f.principal, workspace, task.id, { ...pre(task), expectedRevision: f.row(task).definition.revision,
    operationId: "cannot-bypass-settlement" }, current)).rejects.toThrow();
  await f.s.triggers.tick(); await f.s.triggers.tick();
  expect(f.row(task).definition.status).toBe("completed");
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(1);
  const insert = f.s.notificationRepository.insertMessage.bind(f.s.notificationRepository);
  vi.spyOn(f.s.notificationRepository, "insertMessage").mockRejectedValueOnce(new Error("Temporary adapter failure"))
    .mockImplementationOnce(async (...args) => { await insert(...args); throw new Error("Lost insertion acknowledgement"); });
  await f.s.notifications.tick();
  expect((await f.notices()).items[0]!.delivery.status).toBe("retry_scheduled");
  expect(f.messages()).toEqual([]);
  await f.run();
  expect(await f.rows()).toHaveLength(1);
  expect(f.messages()).toHaveLength(1);
  expect((await f.notices()).items[0]!.delivery).toMatchObject({ status: "delivered", attempts: 2 });
  expect((await f.audit()).filter(a => a.action === "task:complete")).toHaveLength(1);
});

it("recovers a conversation insert when the outbox acknowledgement cannot commit", async () => {
  const f = await fixture(), task = await f.create();
  await f.run(true);
  const repo = f.s.notificationRepository, base = repo.commit.bind(repo);
  const id = f.row(task).task!.monitoring!.intents[0]!.id;
  let lost = false;
  vi.spyOn(repo, "commit").mockImplementation((...args) => {
    if (!lost && args[2].action === "notification:deliver") {
      lost = true;
      return Promise.reject(new Error("Acknowledgement unavailable"));
    }
    return base(...args);
  });
  await f.s.notifications.tick();
  expect(repo.get(id)?.delivery.status).toBe("delivering");
  const staged = repo.stagedMessage(f.conversation!.id, id)!;
  expect(staged.id).toBe("message-" + id);
  expect(await f.visibleMessages()).toEqual([]);
  expect(await notificationEffects(f, task, id)).toEqual({ intents: 1, progress: 1, staged: 1, committed: 0,
    attempts: 1, successes: 0, denials: 0 });
  await Promise.all([f.s.notifications.tick(), f.s.notifications.tick()]);
  expect(repo.get(id)?.delivery).toMatchObject({ status: "delivered", attempts: 1, reference: staged.id });
  expect((await f.visibleMessages()).map(message => message.id)).toEqual([staged.id]);
  expect(await notificationEffects(f, task, id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 1,
    attempts: 1, successes: 1, denials: 0 });
});

it.each(["consent", "cancel", "destination", "agent"] as const)("clears a staged insertion when recovery encounters lost %s authority", async action => {
  const f = await fixture(), task = await f.create();
  await f.run(true);
  const repo = f.s.notificationRepository, commit = repo.commit.bind(repo);
  const id = f.row(task).task!.monitoring!.intents[0]!.id;
  vi.spyOn(repo, "commit").mockImplementation((...args) => args[2].action === "notification:deliver" ?
    Promise.reject(new Error("Acknowledgement failed")) : commit(...args));
  await f.s.notifications.tick();
  expect(repo.get(id)?.delivery.status).toBe("delivering");
  expect(repo.stagedMessage(f.conversation!.id, id)).not.toBeNull();
  expect(await f.visibleMessages()).toEqual([]);
  let grant: Awaited<ReturnType<Fixture["deny"]>> | undefined;
  if (action === "consent") await f.revoke();
  if (action === "destination") await f.s.notifications.deleteConversation(f.principal, workspace, f.conversation!.id, current);
  if (action === "agent") grant = await f.deny("agent", f.input.agentProfileId, "agent:execute");
  if (action === "cancel") {
    const active = (await f.s.tasks.inspect(f.principal, workspace, task.id, current)).data;
    await f.s.tasks.change(f.principal, workspace, task.id, { ...pre(active), action: "cancel" }, current);
  }
  await f.s.notifications.tick();
  if (grant) await f.s.resourceGrants.remove(f.principal, workspace, grant.id);
  await Promise.all([f.s.notifications.tick(), f.s.notifications.tick()]);
  expect(repo.get(id)?.delivery).toMatchObject({ status: "blocked", attempts: 1, reference: null,
    reason: action === "destination" ? "DESTINATION_UNAVAILABLE" : "AUTHORITY_UNAVAILABLE" });
  expect(await notificationEffects(f, task, id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 0,
    attempts: 1, successes: 0, denials: 1 });
  if (action === "destination") await expect(f.visibleMessages()).rejects.toThrow();
  else expect(await f.visibleMessages()).toEqual([]);
  if (grant) expect((await f.notices()).items).toMatchObject([{ id, evidence: [], content: "Notification delivery was blocked." }]);
});

it("retires a held private interaction association before it can publish into the new generation", async () => {
  const f = await fixture({ collection: true });
  const origin = { agentProfileId: f.input.agentProfileId, generation: f.s.simulationGeneration };
  const bind = f.s.notificationRepository.createConversation.bind(f.s.notificationRepository);
  const entered = latch(), release = latch();
  vi.spyOn(f.s.notificationRepository, "createConversation").mockImplementationOnce(async (...args) => {
    entered.open(); await release.wait; return bind(...args);
  });
  const result = expect(f.s.notifications.createConversation(f.principal, workspace, current, origin)).rejects.toThrow();
  await entered.wait;
  try { await f.runtime.load("lambda-investigation"); } finally { release.open(); }
  await result;
  const fresh = f.runtime.state;
  expect(fresh.notificationRepository.interaction(f.principal.organisationId, workspace, f.principal.principalId,
    origin.agentProfileId, fresh.simulationGeneration)).toBeNull();
  expect(fresh.triggerRepository.all()).toEqual([]);
  expect((await f.audit()).filter(event => event.action === "notification:conversation_create")).toEqual([]);
});

it("fences a held acknowledgement across scenario reset", async () => {
  const f = await fixture(), task = await f.create();
  await f.run(true);
  const repo = f.s.notificationRepository, commit = repo.commit.bind(repo), entered = latch(), release = latch();
  const [intent] = f.row(task).task!.monitoring!.intents;
  vi.spyOn(repo, "commit").mockImplementation(async (...args) => {
    if (args[2].action === "notification:deliver") { entered.open(); await release.wait; }
    return commit(...args);
  });
  const pending = f.s.notifications.tick();
  await entered.wait;
  try {
    expect(repo.stagedMessage(f.conversation!.id, intent!.id)).not.toBeNull();
    expect(await f.visibleMessages()).toEqual([]);
    await f.runtime.load("lambda-investigation");
  } finally { release.open(); }
  await pending;
  const fresh = f.runtime.state;
  expect(fresh.notificationRepository.get(intent!.id)).toBeNull();
  expect(fresh.notificationRepository.stagedMessage(f.conversation!.id, intent!.id)).toBeNull();
  expect(fresh.notificationRepository.messages(f.conversation!.id)).toEqual([]);
  expect(fresh.triggerRepository.all()).toEqual([]);
  expect((await f.audit()).filter(e => e.action === "notification:deliver" || e.action === "notification:deny")).toEqual([]);
});

it("blocks before deferring when consent is revoked after settlement", async () => {
  const f = await fixture(), task = await f.createQuiet();
  await f.run(true);
  const [intent] = f.row(task).task!.monitoring!.intents;
  await f.revoke();
  await f.s.notifications.tick();
  expect(f.s.notificationRepository.get(intent!.id)?.delivery).toMatchObject({ status: "blocked", attempts: 0 });
  expect((await f.audit()).filter(event => event.action === "notification:defer")).toEqual([]);
  expect(await notificationEffects(f, task, intent!.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 0,
    attempts: 0, successes: 0, denials: 1 });
});

it("fences a deferred intent across an agent permission revoke and restore between ticks", async () => {
  const f = await fixture(), task = await f.createQuiet();
  await f.run();
  const [intent] = f.row(task).task!.monitoring!.intents;
  const grant = await f.deny("agent", intent!.agentProfileId, "agent:execute");
  await f.s.resourceGrants.remove(f.principal, workspace, grant.id);
  expect((await f.notices()).items).toEqual([]);
  f.advance(interval);
  await f.s.notifications.tick();
  expect(f.s.notificationRepository.get(intent!.id)?.delivery).toMatchObject({ status: "blocked", attempts: 0 });
  expect(f.messages()).toEqual([]);
});

it.each(["deliver", "delete", "revoke", "evidence", "unrelated", "profile publication"] as const)("defers into quiet hours and handles %s", async action => {
  const f = await fixture();
  const task = await f.createQuiet(); await f.run();
  const n = (await f.notices()).items[0]!;
  expect(n.delivery).toMatchObject({ status: "deferred", attempts: 0, nextAttemptAt: "2026-01-01T00:30:00.000Z" });
  expect(f.messages()).toEqual([]);
  if (action === "delete") await f.s.notifications.deleteConversation(f.principal, workspace, f.conversation!.id, current);
  if (action === "revoke") await f.revoke();
  if (action === "evidence") {
    const grant = await f.deny("tool", "lambda-metrics", "tool:read");
    await f.s.resourceGrants.remove(f.principal, workspace, grant.id);
  }
  if (action === "unrelated") await f.deny("agent", f.input.agentProfileId, "agent:execute", f.issuer.principalId);
  if (action === "profile publication") {
    const { v } = f;
    expect(await f.s.compositionRepository.appendVersion({ ...v, version: v.version + 1, id: v.id + "-next" }, v.id)).toBe("updated");
  }
  f.advance(interval - 1); await f.s.notifications.tick();
  expect(f.messages()).toEqual([]);
  const delivers = action === "deliver" || action === "unrelated";
  expect(f.s.notificationRepository.get(n.id)?.delivery).toMatchObject({ status: delivers ? "deferred" : "blocked", attempts: 0 });
  f.advance(1); await f.s.notifications.tick();
  if (delivers) {
    expect(await f.visibleMessages()).toHaveLength(1);
    expect((await f.notices()).items[0]).toMatchObject({ evidence: n.evidence, delivery: { status: "delivered" } });
    expect(await notificationEffects(f, task, n.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 1,
      attempts: 1, successes: 1, denials: 0 });
  } else {
    expect(f.messages()).toEqual([]);
    if (action === "evidence") expect((await f.notices()).items).toMatchObject([{ id: n.id, evidence: [] }]);
    else expect((await f.notices()).items).toEqual([]);
    expect(f.s.notificationRepository.get(n.id)?.delivery).toMatchObject({ status: "blocked", attempts: 0,
      reason: action === "delete" ? "DESTINATION_UNAVAILABLE" : "AUTHORITY_UNAVAILABLE" });
    expect(await notificationEffects(f, task, n.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 0,
      attempts: 0, successes: 0, denials: 1 });
  }
});

it("fences membership removal and reactivation entirely between maintenance passes", async () => {
  const f = await fixture(), { s, issuer, principal } = f;
  const other = (await s.identity.memberships.findByWorkspaceAndUser(workspace, issuer.principalId))!;
  const recipient = (await s.identity.memberships.findByWorkspaceAndUser(workspace, principal.principalId))!;
  await s.workspaces.changeMemberRole(principal, workspace, other.id, "owner");
  const task = await f.createQuiet(); await f.run();
  const [intent] = f.row(task).task!.monitoring!.intents;
  await s.workspaces.removeMember(issuer, workspace, recipient.id);
  await expect(f.visibleMessages()).rejects.toThrow();
  await s.workspaces.addMember(issuer, workspace, "daniel@example.test", "owner");
  f.advance(interval); await s.notifications.tick();
  expect(s.notificationRepository.get(intent!.id)?.delivery).toMatchObject({ status: "blocked", attempts: 0 });
  expect(await f.visibleMessages()).toEqual([]);
  expect(await notificationEffects(f, task, intent!.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 0,
    attempts: 0, successes: 0, denials: 1 });
});

it("blocks a deferred notification when its pinned personal delegation is withdrawn", async () => {
  const f = await fixture({ personal: true }), task = await f.createQuiet();
  await f.run();
  const [intent] = f.row(task).task!.monitoring!.intents;
  const delegation = f.access.grants.find(g => g.authorisation.kind === "delegation")!;
  await f.s.connectorGovernance.revoke(f.issuer, workspace, f.connectorId, delegation.id, f.access.revision, current);
  await f.s.notifications.tick();
  expect(f.s.notificationRepository.get(intent!.id)?.delivery).toMatchObject({ status: "blocked", attempts: 0 });
  expect(await notificationEffects(f, task, intent!.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 0,
    attempts: 0, successes: 0, denials: 1 });
});

it("recovers an ambiguous insertion on the last allowed attempt", async () => {
  const f = await fixture(), task = await f.create();
  await f.run(true);
  const repo = f.s.notificationRepository, insert = repo.insertMessage.bind(repo);
  vi.spyOn(repo, "insertMessage").mockRejectedValueOnce(new Error("Insertion failed"))
    .mockRejectedValueOnce(new Error("Insertion failed")).mockRejectedValueOnce(new Error("Insertion failed"))
    .mockImplementationOnce(async (...args) => { await insert(...args); throw new Error("Insertion acknowledgement lost"); });
  const [intent] = f.row(task).task!.monitoring!.intents;
  for (const delay of [0, 1000, 2000, 4000]) { f.advance(delay); await f.s.notifications.tick(); }
  expect(repo.get(intent!.id)?.delivery).toMatchObject({ status: "delivered", attempts: 4 });
  expect(await f.visibleMessages()).toHaveLength(1);
  expect(await notificationEffects(f, task, intent!.id)).toEqual({ intents: 1, progress: 1, staged: 0, committed: 1,
    attempts: 4, successes: 1, denials: 0 });
});

it("exhausts bounded delivery attempts and fences a held insert on scenario replacement", async () => {
  const f = await fixture(), task = await f.create();
  await f.run(true);
  const repo = f.s.notificationRepository;
  const insert = repo.insertMessage.bind(repo);
  const hook = vi.spyOn(repo, "insertMessage").mockRejectedValue(new Error("Unavailable"));
  for (const delay of [1, 1000, 2000, 4000, 8000]) { f.advance(delay); await f.s.notifications.tick(); }
  expect(hook).toHaveBeenCalledTimes(4);
  expect((await f.notices()).items[0]!.delivery).toMatchObject({ status: "failed", attempts: 4, nextAttemptAt: null });
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(1);
  const active = (await f.s.tasks.inspect(f.principal, workspace, task.id, current)).data;
  await f.s.tasks.change(f.principal, workspace, task.id, { ...pre(active), action: "cancel" }, current);
  await f.create({}, "replacement-reset-test"); await f.run(true);
  const entered = latch(), release = latch();
  hook.mockImplementationOnce(async (...args) => { entered.open(); await release.wait; return insert(...args); });
  const pending = f.s.notifications.tick();
  await entered.wait;
  try { await f.runtime.load("lambda-investigation"); }
  finally { release.open(); }
  await pending;
  expect(f.messages()).toEqual([]);
  expect(f.runtime.state.triggerRepository.all()).toEqual([]);
  expect((await f.audit()).filter(a => a.action === "notification:deliver" || a.action === "notification:deny")).toEqual([]);
});

it("retries a delivery on elapsed time while the operational clock stays fixed", async () => {
  const f = await fixture({ fixed: true }), task = await f.create();
  await f.run(true);
  const now = f.s.clock.now().toISOString();
  const insert = vi.spyOn(f.s.notificationRepository, "insertMessage").mockRejectedValueOnce(new Error("Temporary failure"));
  await f.s.notifications.tick();
  expect(insert).toHaveBeenCalledTimes(1);
  await f.s.notifications.tick();
  expect(insert).toHaveBeenCalledTimes(1);
  f.platform.clock.advance(1000);
  await f.s.notifications.tick();
  expect(f.s.clock.now().toISOString()).toBe(now);
  expect(f.row(task).task!.monitoring!.intents).toHaveLength(1);
  expect(f.messages()).toHaveLength(1);
  expect((await f.notices()).items[0]!.delivery).toMatchObject({ status: "delivered", attempts: 2 });
});
