import { IamState,MongoTriggers,PersistenceError,fingerprint,type Attribution,type MongoInfrastructure,
  type TaskOwner,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { firstTriggerDue,taskOf } from "@agentcontext/application";
import { AgentTaskInspectionDto,AgentTaskVersionDto,TaskCreateDto,TaskLifecycleDto,TaskReviewDto,TaskRunDto,TaskVersionDto,apiContract } from "@agentcontext/contracts";
import { canChangeTask,taskLimits,taskVersionId,type TriggerState } from "@agentcontext/domain";
import { effectiveExecutionLimits } from "@agentcontext/domain/execution";
import { fenceCurrentPermission,fenceWorkspacePermission } from "./current-iam";
import { taskAuthoring } from "./task-background-authoring";
import { durableTaskAdmission } from "./task-background-admission";
import { checkOwnerTaskConsent,selectOwned,taskRequirements } from "./task-background-authority";
import { executionAuthority,type DurableExecutionDependencies } from "./durable-execution";
import type { Operation,TransportRequest } from "@agentcontext/transport";

const deny = (): never => { throw new PersistenceError("not_found"); };
const denied = (error: unknown) => error instanceof PersistenceError && error.code === "not_found";
const operations = ["listTasks","getTask","listTaskVersions","listTaskRuns","runTaskNow","changeTaskLifecycle",
  "getTaskOptions","recoverTaskCreation","reviewTask","createTask","versionTask"] as const satisfies readonly Operation[];
type TaskOperation = typeof operations[number];
export function isBackgroundTaskOperation(op: Operation): op is TaskOperation {
  return operations.some(candidate => candidate === op);
}

export async function backgroundTaskRequest(runtime: MongoInfrastructure,tx: TransactionContext,scope: TaskOwner,caller: Attribution,
  deps: DurableExecutionDependencies,op: TaskOperation,request: TransportRequest) {
  const repo = await MongoTriggers.open(tx,scope);
  const { pin } = await fenceWorkspacePermission(tx,caller,"workspace:read",deps.clock);
  const now = () => deps.clock.now().getTime();
  const params = apiContract[op].pathParams.parse(request.params);
  const id = "taskId" in params && typeof params.taskId === "string" ? params.taskId : undefined;
  const find = () => (id && repo.task(id)) || deny();
  const author = taskAuthoring(tx,scope,caller,request.requestId,repo,deps,() => now() < pin.validUntil);

  async function version(row: TriggerState,ordinal: number) {
    const task = row.task!, source = row.versions[ordinal - 1]!, saved = task.versions[ordinal - 1]!;
    const { scope: agent,requirements } = taskRequirements(row,ordinal);
    try {
      const { pin: proof } = await fenceCurrentPermission(tx,caller,"agent:read",async () => ({ scope: agent,value: null }),deps.clock,requirements);
      if (now() >= proof.validUntil) return null;
    } catch (error) {
      if (denied(error)) return null;
      throw error;
    }
    const binding = source.bindings[0];
    if (!binding) return null;
    const { connectorId,providerResourceId: resource,region } = binding;
    return AgentTaskVersionDto.parse({ ...saved,id: taskVersionId(task.id,ordinal),taskId: task.id,ordinal,
      triggerId: row.definition.id,triggerVersion: ordinal,composition: source.composition,createdBy: row.definition.ownerId,
      scope: { connectorId,resource,region },privateSkill: null,effectiveBudgets: effectiveExecutionLimits(saved.configuration.requestedBudgets,
        effectiveExecutionLimits(source.composition.executionLimits,deps.ceilings)) });
  }

  async function inspect(row: TriggerState) {
    const view = taskOf(row), v = await version(row,row.definition.version), consent = row.task!.backgroundConsent;
    let status: NonNullable<ReturnType<typeof AgentTaskInspectionDto.parse>["background"]>["status"] = "required";
    if (consent) {
      if (consent.revokedAt) status = "revoked";
      else if (Date.parse(consent.expiresAt) <= now()) status = "expired";
      else {
        status = "reauthorization-required";
        try { await checkOwnerTaskConsent(tx,row,caller,deps); status = "active"; }
        catch (error) { if (!denied(error)) throw error; }
      }
    }
    const actions: ReturnType<typeof AgentTaskInspectionDto.parse>["actions"] = [];
    if (canChangeTask(view.status,"pause")) actions.push("pause");
    if (canChangeTask(view.status,"cancel")) actions.push("cancel");
    if (v && canChangeTask(view.status,"version") && row.definition.version < taskLimits.versions && !row.task!.cancelling.length) actions.push("version");
    if (status === "active" && canChangeTask(view.status,"resume") && view.reason !== "HISTORY_FULL") actions.push("resume");
    if (status === "active" && view.status === "active") actions.push("run-now");
    return AgentTaskInspectionDto.parse({ ...view,executionPrincipalId: consent?.principalId ?? view.executionPrincipalId,
      actions,version: v,background: { status,expiresAt: consent?.expiresAt ?? null,revision: consent?.revision ?? null } });
  }

  async function runs(row: TriggerState) {
    const result = [], authority = executionAuthority(deps), task = row.task!;
    const state = new IamState(tx,scope.organisationId), readable = new Map<number,boolean>();
    for (const [index, run] of task.runs.entries()) {
      const o = row.occurrences[index]!;
      if (!readable.has(o.version)) readable.set(o.version,!!await version(row,o.version));
      if (!readable.get(o.version)) continue;
      const base = { ...run,taskId: task.id,organisationId: scope.organisationId,workspaceId: scope.workspaceId,
        generation: scope.generation,triggerId: row.definition.id,triggerVersion: o.version,reason: o.reason };
      if (o.status !== "dispatched") {
        result.push(TaskRunDto.parse({ ...base,status: o.status,executionId: null,startedAt: null,completedAt: null,conditionVerdict: null }));
        continue;
      }
      const record = await state.one("exec_records",{ workspaceId: scope.workspaceId,simulationGeneration: scope.generation,
        principalId: scope.ownerId,executionId: o.executionId });
      if (!record || record.value.trigger?.occurrenceId !== o.id || record.value.background?.taskRunId !== run.id ||
        record.value.background.taskVersionId !== run.taskVersionId) continue;
      const e = record.value;
      let evaluation = task.monitoring?.evaluations[run.id], executionId: string | null = null;
      try {
        await authority.check(tx,caller,e,evaluation?.evidence.length ? "result" : "observe",true);
        executionId = e.id;
      } catch (error) {
        if (!denied(error)) throw error;
        evaluation = undefined;
      }
      result.push(TaskRunDto.parse({ ...base,status: e.status,executionId,startedAt: e.startedAt,completedAt: e.completedAt,
        conditionVerdict: evaluation?.verdict ?? null,...(evaluation && { conditionEvaluation: evaluation }) }));
    }
    return result;
  }

  async function lifecycle() {
    const command = TaskLifecycleDto.parse(JSON.parse(request.body ?? "null"));
    const row = selectOwned(find(),caller,id!,command), d = row.definition, task = row.task!;
    if (!canChangeTask(taskOf(row).status,command.action) ||
      row.occurrences.some(o => o.status === "preparing")) throw new PersistenceError("conflict");
    if (command.action === "resume" && d.reason === "HISTORY_FULL") throw new PersistenceError("conflict");
    const input = row.versions[d.version - 1]!.input;
    let deadline = pin.validUntil;
    if (command.action === "resume") {
      deadline = Math.min(deadline,await checkOwnerTaskConsent(tx,row,caller,deps));
      const next = firstTriggerDue(input,now());
      if (input.schedule.kind === "once" && (!next || Date.parse(next) <= now())) throw new PersistenceError("conflict");
      d.status = "active";
      d.nextDue = next;
      task.draft = false;
      task.unfulfilled = false;
    } else {
      d.status = command.action === "pause" ? "paused" : "cancelled";
      d.nextDue = null;
      task.cancelling = row.occurrences.flatMap(o => o.executionId && !task.settled.includes(o.executionId) ? [o.executionId] : []);
      if (command.action === "cancel") task.draft = false;
    }
    d.reason = null;
    d.updatedAt = deps.clock.now().toISOString();
    const previous = d.revision++;
    const auditId = "task-lifecycle-" + fingerprint([scope,d.id,d.revision,command.action]);
    if (!await repo.commit(row,previous,{ id: auditId,organisationId: scope.organisationId,workspaceId: scope.workspaceId,
      actorId: scope.ownerId,resourceId: task.id,resourceType: "task",requestId: request.requestId,action: "trigger:" + command.action,
      timestamp: d.updatedAt,outcome: "success",metadata: { taskRevision: d.revision } },() => now() < deadline)) throw new PersistenceError("conflict");
    return { changed: true };
  }

  let data: unknown;
  if (op === "getTaskOptions") data = await author.options();
  else if (op === "recoverTaskCreation") {
    const { operationId } = apiContract.recoverTaskCreation.pathParams.parse(request.params);
    data = author.recover(operationId);
  } else if (op === "reviewTask") {
    const { configuration,generation } = TaskReviewDto.parse(JSON.parse(request.body ?? "null"));
    data = await author.review(configuration,generation);
  } else if (op === "createTask") {
    const { configuration,generation,operationId,activate } = TaskCreateDto.parse(JSON.parse(request.body ?? "null"));
    data = await author.create(configuration,generation,operationId,activate);
  } else if (op === "versionTask") data = await author.replace(id!,TaskVersionDto.parse(JSON.parse(request.body ?? "null")));
  else if (op === "listTasks") {
    const items = [];
    for (const summary of repo.taskSummaries()) {
      const row = repo.task(summary.id);
      if (row?.task) items.push(await inspect(row));
    }
    data = items;
  } else if (op === "getTask") data = await inspect(find());
  else if (op === "listTaskVersions") {
    const row = find(), items = [];
    for (const source of row.versions) {
      const v = await version(row,source.version);
      if (v) items.push(v);
    }
    data = items;
  } else if (op === "listTaskRuns") data = await runs(find());
  else if (op === "changeTaskLifecycle") data = await lifecycle();
  else data = await durableTaskAdmission(runtime,deps).manual(tx,caller,id!,JSON.parse(request.body ?? "null"));
  if (now() >= pin.validUntil) return deny();
  return { status: op === "runTaskNow" ? 202 : op === "createTask" ? 201 : 200,body: { data } };
}
