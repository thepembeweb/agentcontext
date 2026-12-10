import { canChangeTask, inspectJson, taskConditionMetrics, taskLimits, taskOperations, taskVersionId, type AgentTask,
  type AgentTaskConfiguration, type TaskRun, type TriggerVersion } from "@agentcontext/domain";
import type { TriggerRepository, TriggerState } from "@agentcontext/ports";
import type { ExecutionDecoder, ExecutionService } from "./execution-service";
import { firstTriggerDue, type TaskPrecondition, type TriggerService } from "./triggers";
import type { TriggerAuthority } from "./trigger-authority";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";
import { monitors, validateTaskMonitoring } from "./task-monitoring";
import type { TaskNotifications } from "./task-notifications";

type Current = () => boolean;
const unavailable = () => new PlatformNotFoundError("Task unavailable");
type Command = TaskPrecondition & ({ action: "pause" | "resume" | "cancel" } | { action: "version"; confirmed: true; configuration: unknown });

export function taskOf(row: TriggerState): AgentTask {
  const t = row.definition, task = row.task!;
  return {
    id: task.id, organisationId: t.organisationId, workspaceId: t.workspaceId, ownerId: t.ownerId,
    executionPrincipalId: t.principalId, triggerId: t.id, currentVersionId: taskVersionId(task.id, t.version),
    generation: t.generation, revision: t.revision, status: task.draft ? "draft" : t.status,
    reason: t.reason ?? (task.unfulfilled ? "ONE_TIME_UNFULFILLED" : null),
    createdAt: t.createdAt, updatedAt: t.updatedAt, nextRunAt: t.nextDue, lastRunAt: task.runs.at(-1)?.createdAt ?? null
  };
}

export class AgentTasks {
  constructor(private readonly d: {
    repo: TriggerRepository; triggers: TriggerService; auth: TriggerAuthority; executions: ExecutionService;
    notifications: TaskNotifications;
    configuration: ExecutionDecoder<AgentTaskConfiguration>; generation: number; current: Current; now(): number;
    minimumIntervalMinutes?: number;
  }) {}

  private generation(expected: number) {
    if (expected !== this.d.generation || !this.d.current()) throw new PlatformConflictError("Task environment changed");
  }

  private configuration(value: unknown) {
    const parsed = this.d.configuration.safeParse(value);
    if (!parsed.success || inspectJson(value, 8_192, { content: true, optionalFields: true }) !== "allow")
      throw new PlatformInvalidInputError("Invalid task configuration");
    const { trigger, name } = parsed.data;
    if ([name, trigger.investigation.question].some(text => /https?:\/\/|javascript:|```|<script\b/iu.test(text)))
      throw new PlatformInvalidInputError("Task text must use plain instructions and reviewed resource bindings");
    const minimum = Math.max(taskLimits.minimumIntervalMinutes, this.d.minimumIntervalMinutes ?? 0);
    if (trigger.schedule.kind === "interval" && trigger.schedule.minutes < minimum)
      throw new PlatformInvalidInputError("Task interval is below the minimum");
    return parsed.data;
  }

  private async workspace(actor: RequestActor, ws: string, caller: Current) {
    const access = await this.d.auth.access(actor, ws);
    const current = () => caller() && this.d.current() && access();
    if (!current()) throw unavailable();
    return current;
  }

  private owned(actor: RequestActor, ws: string, id: string) {
    const row = this.d.repo.task(id), t = row?.definition;
    if (!row || !t || t.organisationId !== actor.organisationId || t.workspaceId !== ws ||
        t.ownerId !== actor.principalId || t.generation !== this.d.generation || !this.d.current()) throw unavailable();
    return row;
  }

  private async pin(actor: RequestActor, row: TriggerState, ordinal: number) {
    const version = row.versions[ordinal - 1]!;
    const proof = await this.d.auth.prepare(actor, row.definition.workspaceId, version.input, ordinal);
    if (JSON.stringify(proof.version) !== JSON.stringify(version) || !proof.current()) throw unavailable();
    return proof;
  }

  private reviewedScope(version: TriggerVersion, configuration: AgentTaskConfiguration) {
    const { connectorId, providerResourceId, region } = version.bindings[0]!;
    return { scope: { connectorId, resource: providerResourceId, region: region! },
      effectiveBudgets: this.d.executions.taskExecutionLimits(version.composition, configuration.requestedBudgets) };
  }

  private versionOf(row: TriggerState, ordinal: number, privateSkill: Awaited<ReturnType<TriggerAuthority["prepare"]>>["privateSkill"]) {
    const task = row.task!, t = row.definition, version = row.versions[ordinal - 1]!;
    const stored = task.versions[ordinal - 1]!;
    return {
      id: taskVersionId(task.id, ordinal), taskId: task.id, ordinal, triggerId: t.id, triggerVersion: ordinal,
      ...stored, composition: version.composition, privateSkill, createdBy: t.ownerId, ...this.reviewedScope(version, stored.configuration)
    };
  }

  async options(actor: RequestActor, ws: string, caller: Current) {
    const options = await this.d.auth.options(actor, ws, true);
    return { data: { generation: this.d.generation, choices: options.data }, current: () => caller() && this.d.current() && options.current() };
  }

  async review(actor: RequestActor, ws: string, input: { generation: number; configuration: unknown }, caller: Current) {
    this.generation(input.generation);
    const configuration = this.configuration(input.configuration);
    const executionInput = this.d.executions.validateTaskInput(configuration.trigger, configuration.instructions);
    const pin = await this.d.auth.prepare(actor, ws, configuration.trigger, 1, true);
    validateTaskMonitoring(configuration, pin.version, this.d.now());
    const destination = this.d.notifications.configurationGuard(actor, ws, configuration);
    const nextRunAt = firstTriggerDue(configuration.trigger, this.d.now());
    const current = () => caller() && this.d.current() && pin.current() && destination();
    if (!current()) throw unavailable();
    const policy = configuration.notificationPolicy;
    return { data: { nextRunAt, composition: pin.version.composition, privateSkill: pin.privateSkill, executionInput,
      ...this.reviewedScope(pin.version, configuration),
      ...(monitors(configuration) && { monitoring: { metrics: [...new Set(taskConditionMetrics(configuration.condition))],
        destination: policy.kind === "none" ? null : policy.destination.kind } }) }, current };
  }

  async create(actor: RequestActor, ws: string, input: { generation: number; configuration: unknown; operationId: string;
    confirmed: true; activate: boolean }, caller: Current) {
    this.generation(input.generation);
    if (input.confirmed !== true || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.operationId)) throw new PlatformInvalidInputError("Task confirmation required");
    const configuration = this.configuration(input.configuration);
    const access = await this.workspace(actor, ws, caller);
    const row = await this.d.triggers.createForTask(actor, ws, configuration, input.operationId, input.generation, input.activate, access);
    const pin = await this.pin(actor, row, 1);
    const task = taskOf(row);
    return { data: { task, versionId: taskVersionId(task.id, 1) }, current: () => access() && pin.current() };
  }

  async recoverCreation(actor: RequestActor, ws: string, operationId: string, caller: Current) {
    const access = await this.workspace(actor, ws, caller);
    const summary = this.d.repo.taskSummaries().find(({ definition: t, creationKey }) => t.organisationId === actor.organisationId &&
      t.workspaceId === ws && t.ownerId === actor.principalId && t.generation === this.d.generation && creationKey === operationId);
    if (!summary) return { data: null, current: access };
    const row = this.owned(actor, ws, summary.id);
    const task = taskOf(row);
    // The receipt carries identity only. Inspection separately checks current access to configuration.
    return { data: { task, versionId: taskVersionId(task.id, 1) }, current: access };
  }

  async inspect(actor: RequestActor, ws: string, id: string, caller: Current) {
    const access = await this.workspace(actor, ws, caller);
    const row = this.owned(actor, ws, id);
    const pin = await this.pin(actor, row, row.definition.version).catch(() => null);
    const current = () => access() && (pin?.current() ?? true) && this.d.repo.task(id)?.definition.revision === row.definition.revision;
    if (!current()) throw unavailable();
    const task = taskOf(row);
    const actions: (typeof taskOperations[number] | "run-now")[] = pin ? taskOperations.filter(action =>
      canChangeTask(task.status, action) && (action !== "resume" || task.reason !== "HISTORY_FULL") &&
      (action !== "version" || row.definition.version < taskLimits.versions)) : [];
    if (pin && task.status === "active") actions.push("run-now");
    return { data: { ...task, version: pin ? this.versionOf(row, row.definition.version, pin.privateSkill) : null, actions }, current };
  }

  async list(actor: RequestActor, ws: string, caller: Current) {
    const access = await this.workspace(actor, ws, caller);
    const rows = this.d.repo.taskSummaries().filter(({ definition: t }) =>
      t.workspaceId === ws && t.organisationId === actor.organisationId && t.ownerId === actor.principalId);
    const found = await Promise.all(rows.map(r => this.inspect(actor, ws, r.id, caller)));
    return { data: found.map(r => r.data), current: () => access() && found.every(r => r.current()) };
  }

  async versions(actor: RequestActor, ws: string, id: string, caller: Current) {
    const access = await this.workspace(actor, ws, caller);
    const row = this.owned(actor, ws, id);
    const visible = await Promise.all(row.versions.map(async v => {
      const proof = await this.pin(actor, row, v.version).catch(() => null);
      return proof?.current() ? { version: this.versionOf(row, v.version, proof.privateSkill), current: proof.current } : null;
    }));
    const found = visible.filter(v => v !== null);
    return { data: found.map(v => v.version), current: () => access() && found.every(v => v.current()) };
  }

  async change(actor: RequestActor, ws: string, id: string, command: Command, caller: Current) {
    this.generation(command.generation);
    if (command.action === "version" && command.confirmed !== true) throw new PlatformInvalidInputError("Task confirmation required");
    this.owned(actor, ws, id);
    const current = await this.workspace(actor, ws, caller);
    const configuration = command.action === "version" ? this.configuration(command.configuration) : undefined;
    await this.d.triggers.changeForTask(actor, ws, id, command.action, command, current, configuration);
    return { data: { changed: true as const }, current };
  }

  runNow(actor: RequestActor, ws: string, id: string, input: TaskPrecondition & { operationId: string }, caller: Current) {
    return this.d.triggers.requestTaskOccurrence(actor, ws, id, input, { source: "manual", key: input.operationId }, caller);
  }

  webhook(actor: RequestActor, ws: string, id: string, input: TaskPrecondition & { triggerId: string; triggerVersion: number; eventId: string }, caller: Current) {
    return this.d.triggers.requestTaskOccurrence(actor, ws, id, input,
      { source: "webhook", key: input.eventId, triggerId: input.triggerId, triggerVersion: input.triggerVersion }, caller);
  }

  async runs(actor: RequestActor, ws: string, id: string, caller: Current) {
    const access = await this.workspace(actor, ws, caller);
    const row = this.owned(actor, ws, id), t = row.definition;
    const pins = new Map<number, Current>();
    const guards = [access];
    const data: TaskRun[] = [];
    for (const [index, r] of row.task!.runs.entries()) {
      const o = row.occurrences[index]!;
      if (!pins.has(o.version)) pins.set(o.version, await this.pin(actor, row, o.version).then(proof => proof.current).catch(() => () => false));
      const pin = pins.get(o.version)!;
      if (!pin()) continue;
      const base = { ...r, taskId: id, workspaceId: ws, organisationId: t.organisationId, generation: t.generation,
        triggerId: t.id, triggerVersion: o.version, reason: o.reason };
      if (!o.executionId) {
        if (o.status === "dispatched") continue;
        data.push({ ...base, status: o.status, executionId: null, startedAt: null, completedAt: null, conditionVerdict: null });
      } else {
        try {
          const observe = await this.d.executions.observation(actor, ws, o.executionId, undefined, caller, execution =>
            execution.trigger?.triggerId === t.id && execution.trigger.occurrenceId === o.id && execution.trigger.version === o.version &&
            execution.simulationGeneration === t.generation && execution.compositionSnapshot.agentProfileVersionId === row.versions[o.version - 1]!.composition.agentProfileVersionId);
          const { run } = observe();
          let evaluation = row.task!.monitoring?.evaluations[r.id];
          if (evaluation?.evidence.length) {
            const result = await this.d.executions.resultDisclosure(actor, ws, run.id, "investigation", access).catch(() => null);
            if (result?.current()) guards.push(result.current);
            else evaluation = undefined;
          }
          data.push({ ...base, status: run.status, executionId: run.id, startedAt: run.startedAt, completedAt: run.completedAt,
            conditionVerdict: evaluation?.verdict ?? null, ...(evaluation && { conditionEvaluation: evaluation }) });
          guards.push(() => { try { observe(); return true; } catch { return false; } });
        } catch { continue; }
      }
      guards.push(pin);
    }
    return { data, current: () => guards.every(current => current()) };
  }
}
