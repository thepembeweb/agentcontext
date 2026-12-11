import { createPublicKey, verify } from "node:crypto";
import { performance } from "node:perf_hooks";
import { monitors,pendingTaskNotification,settleTaskCondition } from "@agentcontext/application";
import { backgroundMonitoringEvidence } from "./task-background-evidence";
import { backgroundDeliveryLifetimeMs } from "./task-background-delivery";
import { appendAudit, fingerprint, MongoTaskNotifications, MongoExecutionStore, MongoTriggers, PersistenceError, type Attribution, type MongoInfrastructure,
  type TransactionContext } from "@agentcontext/adapters-mongodb";
import { BackgroundTaskAdmissionDto, ScheduledWakeupDto, ScheduleIntentDto, SignedTaskEventDto, TaskRunNowDto, TaskWebhookAddressDto } from "@agentcontext/contracts";
import { fenceWorkspacePermission } from "./current-iam";
import { ExecutionRecordDto } from "@agentcontext/contracts/execution";
import { nextTriggerDue, occurrenceExecutionId, occurrenceKey, taskOccurrenceRunId, taskTriggerId, taskLimits, triggerLimits,
  type AuditEvent, type TaskBackgroundConsent, type TriggerState } from "@agentcontext/domain";
import { executionBudgetSnapshot, type ExecutionRecord } from "@agentcontext/domain/execution";
import { executionAuthority, type DurableExecutionDependencies } from "./durable-execution";
import { activeBackgroundConsent, backgroundActor, backgroundInput, backgroundLimits, checkTaskAdmission, selectOwned, taskWebhookEndpoint } from "./task-background-authority";

const minute = 60_000;
const replayWindow = 5 * minute;
const wakeupWindow = 60 * minute;
const obsolete = BackgroundTaskAdmissionDto.parse({ status: "obsolete" });
const denied = (): never => { throw new PersistenceError("not_found"); };

export function taskWebhookSigningData(endpointId: string, raw: string) {
  return Buffer.from("AgentContext task webhook v1\n" + endpointId + "\n" + raw, "utf8");
}

function authenticateWebhook(endpointId: string, publicKey: string, signature: string, raw: string) {
  if (signature.length !== 86 || !/^[A-Za-z0-9_-]{85}[AQgw]$/u.test(signature)) return false;
  try {
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: publicKey } });
    return verify(null, taskWebhookSigningData(endpointId, raw), key, Buffer.from(signature, "base64url"));
  } catch { return false; }
}

export function durableTaskAdmission(runtime: MongoInfrastructure, deps: DurableExecutionDependencies) {
  if (runtime.environment === "production") throw new PersistenceError("unavailable");
  const authority = executionAuthority(deps);
  async function admit(tx: TransactionContext, row: TriggerState, consent: TaskBackgroundConsent, source: "schedule" | "webhook" | "manual",
    identity: string, dueAt: string, now: number) {
    const { definition: d, task } = row;
    if (!task || d.status !== "active") return obsolete;
    const validUntil = await checkTaskAdmission(tx, row, consent, deps);
    const key = occurrenceKey(d, source + ":" + identity);
    const existing = row.occurrences.find(o => o.key === key);
    if (existing) return receipt("duplicate", existing.id, consent.taskVersionId);
    if (source === "schedule" && (!d.nextDue || d.nextDue !== dueAt) ||
        row.occurrences.some(o => o.status === "preparing")) return obsolete;
    const current = () => deps.clock.now().getTime() < validUntil;
    if (row.occurrences.length >= triggerLimits.occurrences) {
      d.status = "blocked";
      d.reason = "HISTORY_FULL";
      d.nextDue = null;
      const timestamp = new Date(now).toISOString(), id = "task-history-" + fingerprint([d.organisationId,d.workspaceId,d.id,d.generation,d.revision]);
      await commitRun(tx,row,{ id,organisationId: d.organisationId,workspaceId: d.workspaceId,actorId: d.ownerId,
        resourceId: task.id,resourceType: "task",requestId: id,action: "task:blocked",timestamp,outcome: "denied",
        metadata: { reasonCode: "HISTORY_FULL" } },current);
      return obsolete;
    }
    if (source !== "schedule" && task.runs.filter(run => run.source === source && Date.parse(run.createdAt) > now - minute).length >= taskLimits.manualPerMinute)
      throw new PersistenceError("conflict");
    const previous = [...row.occurrences].reverse().find(o => o.executionId);
    let overlaps = false;
    if (previous?.executionId && !task.settled.includes(previous.executionId)) {
      // A completed run awaiting settlement can still stop the task.
      overlaps = true;
    }
    const occurrenceId = "occurrence-" + fingerprint(key), taskRunId = taskOccurrenceRunId(occurrenceId);
    const executionId = occurrenceExecutionId(occurrenceId);
    const timestamp = new Date(now).toISOString(), version = row.versions[d.version - 1]!;
    row.occurrences.push({ id: occurrenceId, key, triggerId: d.id, version: d.version, dueAt,
      status: overlaps ? "skipped" : "dispatched", reason: overlaps ? "ACTIVE_EXECUTION" : null, executionId: overlaps ? null : executionId });
    task.runs.push({ id: taskRunId, taskVersionId: consent.taskVersionId, occurrenceId, source, dueAt, createdAt: timestamp });
    d.lastOccurrence = dueAt;
    if (source === "schedule") {
      d.nextDue = nextTriggerDue(version.input.schedule, now, Date.parse(dueAt));
      if (overlaps && version.input.schedule.kind === "once") {
        d.status = "blocked";
        task.unfulfilled = true;
      }
    }
    const audit = taskRunAudit(row, taskRunId, occurrenceId, source === "schedule" ? "task:due" : source === "manual" ? "task:run-now" : "task:webhook", timestamp);
    await commitRun(tx, row, audit, current);
    if (overlaps) return receipt("skipped", occurrenceId, consent.taskVersionId);

    const effectiveLimits = backgroundLimits(row,deps.ceilings);
    const record: ExecutionRecord = {
      id: executionId, principalId: d.ownerId, organisationId: d.organisationId, workspaceId: d.workspaceId,
      simulationGeneration: d.generation, agentProfileId: version.composition.agentProfileId, compositionSnapshot: version.composition,
      background: { principalId: consent.principalId, taskId: task.id, taskVersionId: consent.taskVersionId, taskRunId, consentRevision: consent.revision },
      trigger: { triggerId: d.id, version: d.version, occurrenceId }, status: "queued", revision: 1, workerAttempts: 0, correlationId: occurrenceId,
      createdAt: timestamp, queuedAt: timestamp, updatedAt: timestamp, startedAt: null, completedAt: null,
      cancellationRequestedAt: null, terminalOutcome: null, effectiveLimits, budget: executionBudgetSnapshot(effectiveLimits, [], 0)
    };
    const store = new MongoExecutionStore(runtime, backgroundActor(row,consent), d.generation, authority, deps.clock, deps.ids);
    if (await store.createForTask(tx, record, occurrenceId, backgroundInput(row)) !== "created") throw new PersistenceError("conflict");
    if (!current()) return denied();
    return receipt("admitted", occurrenceId, consent.taskVersionId);
  }

  return {
    async manual(tx: TransactionContext, actor: Attribution, taskId: string, raw: unknown) {
      const command = TaskRunNowDto.parse(raw);
      const now = deps.clock.now().getTime();
      const { pin } = await fenceWorkspacePermission(tx,actor,"workspace:read",deps.clock);
      const stored = await MongoTriggers.read(tx,actor,taskTriggerId(taskId));
      const key = stored && occurrenceKey(stored.definition,"manual:" + command.operationId);
      const replay = key && stored?.occurrences.some(occurrence => occurrence.key === key);
      const row = selectOwned(stored,actor,taskId,replay ? { ...command,expectedRevision: stored!.definition.revision } : command);
      const consent = activeBackgroundConsent(row,now);
      const result = await admit(tx,row,consent,"manual",command.operationId,new Date(now).toISOString(),now);
      if (deps.clock.now().getTime() >= pin.validUntil || result.status === "obsolete") return denied();
      return { runId: result.taskRunId,occurrenceId: result.occurrenceId,taskVersionId: result.taskVersionId };
    },
    /** Call only from the authenticated deployment-owned Scheduler consumer. */
    scheduled(raw: unknown) {
      const wakeup = ScheduledWakeupDto.parse(raw);
      return runtime.transaction("task-scheduled-admission", async tx => {
        const now = deps.clock.now().getTime(), wakeupTime = Date.parse(wakeup.dueAt);
        if (wakeupTime > now || now - wakeupTime > wakeupWindow) return obsolete;
        const { organisationId, workspaceId, triggerId: id, version, generation, scheduleRevision } = wakeup;
        const doc = await tx.collection("task_schedules").findOne({ organisationId, workspaceId, id });
        const row = await MongoTriggers.read(tx, wakeup, id);
        if (!doc || !row?.task || row.definition.status !== "active" || row.definition.version !== version || row.definition.generation !== generation)
          return obsolete;
        const desired = ScheduleIntentDto.parse(doc.desired);
        if (!("schedule" in desired) || desired.state !== "enabled" || desired.generation !== generation || desired.version !== version ||
            desired.revision !== scheduleRevision || !desired.firstDue) return obsolete;
        const schedule = row.versions[version - 1]!.input.schedule, anchor = Date.parse(desired.firstDue);
        if (schedule.kind === "webhook" || fingerprint(schedule) !== fingerprint(desired.schedule)) return obsolete;
        const from = Math.floor(wakeupTime / minute) * minute;
        const scheduled = nextTriggerDue(schedule, from - 1, anchor);
        if (!scheduled || Date.parse(scheduled) < anchor || Date.parse(scheduled) > now ||
            Math.floor(Date.parse(scheduled) / minute) * minute !== from) return obsolete;
        const dueAt = row.definition.nextDue;
        const consent = activeBackgroundConsent(row, now);
        if (row.occurrences.some(o => o.key === occurrenceKey(row.definition, "schedule:" + scheduled)))
          return admit(tx,row,consent,"schedule",scheduled,dueAt ?? scheduled,now);
        if (!dueAt || Date.parse(dueAt) > Date.parse(scheduled)) return obsolete;
        return admit(tx,row,consent,"schedule",scheduled,dueAt,now);
      });
    },
    async webhook(address: unknown, signature: string, raw: string, requestSignal?: AbortSignal) {
      const expires = performance.now() + 5000;
      const timeout = AbortSignal.timeout(5000);
      const signal = requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout;
      const endpoint = TaskWebhookAddressDto.parse(address);
      if (raw.length > 1024 || Buffer.byteLength(raw, "utf8") > 1024) return denied();
      let event: unknown;
      try { event = JSON.parse(raw); } catch { return denied(); }
      const parsed = SignedTaskEventDto.safeParse(event);
      if (!parsed.success) return denied();
      const { eventId, issuedAt } = parsed.data;
      const deadline = Date.parse(issuedAt) + replayWindow;
      return runtime.transaction("task-webhook-admission", async tx => {
        const now = deps.clock.now().getTime();
        if (signal.aborted || now >= deadline || Date.parse(issuedAt) > now + minute) return denied();
        const row = await MongoTriggers.read(tx,endpoint,endpoint.triggerId);
        if (!row?.task || row.definition.status !== "active" || row.versions.at(-1)?.input.schedule.kind !== "webhook") return denied();
        const consent = activeBackgroundConsent(row, now);
        if (!consent.webhookPublicKey || taskWebhookEndpoint(row,consent) !== endpoint.endpointId ||
            !authenticateWebhook(endpoint.endpointId,consent.webhookPublicKey,signature,raw)) return denied();
        const admitted = await admit(tx,row,consent,"webhook",eventId,new Date(now).toISOString(),now);
        if (deps.clock.now().getTime() >= deadline || signal.aborted) return denied();
        return admitted;
      },"snapshot",{ signal,remainingMS: () => expires - performance.now() });
    },
    auditWebhookDenial(raw: unknown) {
      const endpoint = TaskWebhookAddressDto.parse(raw);
      return runtime.transaction("task-webhook-denial",async tx => {
        const row = await MongoTriggers.read(tx,endpoint,endpoint.triggerId), consent = row?.task?.backgroundConsent;
        if (!row?.task || !consent?.webhookPublicKey || taskWebhookEndpoint(row,consent) !== endpoint.endpointId) return;
        const now = deps.clock.now(), { organisationId,workspaceId } = row.definition;
        const id = "task-webhook-deny-" + fingerprint([endpoint.endpointId,Math.floor(now.getTime() / minute)]);
        if (await tx.collection("audit_events").findOne({ organisationId,id })) return;
        await appendAudit(tx,{ id,organisationId,workspaceId,actorId: null,resourceType: "task",resourceId: row.task.id,requestId: id,
          timestamp: now.toISOString(),action: "task:webhook-deny",outcome: "denied",metadata: { reasonCode: "WEBHOOK_REJECTED" } });
      });
    },
    /** Retry on receipt redelivery. The execution outcome always commits before task settlement. */
    settle(actor: Attribution, executionId: string, simulationGeneration: number) {
      return runtime.transaction("task-run-settlement", async tx => {
        const { organisationId, workspaceId, principalId, sessionId } = actor;
        const doc = await tx.collection("exec_records").findOne({ organisationId, workspaceId, principalId, sessionId, executionId, simulationGeneration });
        const e = doc && ExecutionRecordDto.parse(doc.value);
        if (!e?.terminalOutcome || !e.background || !e.trigger) return false;
        const { background } = e;
        const row = await MongoTriggers.read(tx,e,e.trigger.triggerId);
        const task = row?.task, occurrence = row?.occurrences.find(o => o.executionId === e.id);
        if (!row || !task || !occurrence || row.definition.generation !== simulationGeneration || row.definition.ownerId !== principalId ||
            task.settled.includes(e.id) || task.id !== background.taskId || occurrence.id !== e.trigger.occurrenceId) return false;
        const run = task.runs.find(r => r.occurrenceId === occurrence.id && r.id === background.taskRunId &&
          r.taskVersionId === background.taskVersionId);
        if (!run) return false;
        const now = deps.clock.now().toISOString();
        let validUntil = Infinity;
        const head = row.definition;
        const active = head.status === "active" && head.version === occurrence.version &&
          task.backgroundConsent?.principalId === background.principalId;
        let withheld = false;
        if (e.terminalOutcome.status === "succeeded" && active) {
          try {
            const proof = await authority.check(tx,actor,e,"result",true);
            validUntil = proof.validUntil;
          } catch (error) {
            if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error;
            withheld = true;
          }
        }
        const version = row.versions[occurrence.version - 1]!;
        const config = task.versions[occurrence.version - 1]!.configuration;
        const eligible = active && !withheld && !task.cancelling.includes(e.id);
        const reason = !eligible ? "SETTLEMENT_FENCED" : e.status === "cancelled" ? "EXECUTION_CANCELLED" :
          e.status === "failed" ? "EXECUTION_FAILED" : undefined;
        const monitoring = monitors(config) ? await settleTaskCondition(row,run,e.id,now,
          reason ? undefined : await backgroundMonitoringEvidence(tx,e,version),reason) : null;
        task.settled.push(e.id);
        task.cancelling = task.cancelling.filter(id => id !== e.id);
        if (active && (withheld || e.terminalOutcome.status === "failed" &&
            ["AUTHORIZATION_REVOKED","TOOL_ACCESS_DENIED","TOOL_POLICY_DENIED"].includes(e.terminalOutcome.code))) {
          head.status = "blocked"; head.reason = "AUTHORITY_UNAVAILABLE"; head.nextDue = null;
        } else if (active && (monitoring?.complete || run.source === "schedule" && version.input.schedule.kind === "once")) {
          head.status = e.terminalOutcome.status === "succeeded" ? "completed" : "blocked";
          task.unfulfilled = head.status === "blocked";
          head.nextDue = null;
        }
        await commitRun(tx,row,taskRunAudit(row,run.id,occurrence.id,"task:settle",now,e.status),
          () => deps.clock.now().getTime() < validUntil);
        if (monitoring?.intent) await MongoTaskNotifications.stage(tx,monitoring.intent,pendingTaskNotification(monitoring.intent),
          new Date(Date.parse(now)+backgroundDeliveryLifetimeMs).toISOString());
        if (deps.clock.now().getTime() >= validUntil) return denied();
        return true;
      });
    }
  };
}

function receipt(status: "admitted" | "duplicate" | "skipped", occurrenceId: string, taskVersionId: string) {
  return BackgroundTaskAdmissionDto.parse({ status, occurrenceId, taskRunId: taskOccurrenceRunId(occurrenceId), taskVersionId });
}

function taskRunAudit(row: TriggerState, taskRunId: string, occurrenceId: string, action: string, timestamp: string,
  executionStatus?: ExecutionRecord["status"]): AuditEvent {
  const d = row.definition;
  return { id: "task-run-" + fingerprint([action, taskRunId]), organisationId: d.organisationId, workspaceId: d.workspaceId,
    resourceId: row.task!.id, resourceType: "task", actorId: d.ownerId, requestId: occurrenceId, action, timestamp, outcome: "success",
    metadata: { taskRunId, occurrenceId, taskRevision: d.revision + 1, ...(executionStatus && { executionStatus }) } };
}

async function commitRun(tx: TransactionContext, row: TriggerState, audit: AuditEvent, current: () => boolean) {
  const d = row.definition, expected = d.revision++;
  d.updatedAt = audit.timestamp;
  const repo = await MongoTriggers.open(tx,{ organisationId: d.organisationId, workspaceId: d.workspaceId,
    ownerId: d.ownerId, generation: d.generation });
  if (!await repo.commit(row,expected,audit,current)) throw new PersistenceError("conflict");
}
