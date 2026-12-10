import { appendAudit,IamState,MongoTaskNotifications,MongoTriggers,PersistenceError,
  type Attribution,type MongoInfrastructure,type TaskOwner,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { AuditService,PlatformNotFoundError,TaskNotifications } from "@agentcontext/application";
import { fenceCurrentPermission,fenceWorkspacePermission } from "./current-iam";
import { executionAuthority,type DurableExecutionDependencies } from "./durable-execution";

export const backgroundDeliveryLifetimeMs = 7 * 86_400_000;
const unavailable = (): never => { throw new PlatformNotFoundError("Task notification unavailable"); };

/** Reuse inbox, delivery and conversation handling inside one owner-scoped transaction. */
export async function openBackgroundNotifications(tx: TransactionContext, scope: TaskOwner, deps: DurableExecutionDependencies,
  caller?: Attribution) {
  const now = () => deps.clock.now().getTime();
  if (caller && (caller.organisationId !== scope.organisationId || caller.workspaceId !== scope.workspaceId || caller.principalId !== scope.ownerId)) unavailable();
  const repo = await MongoTaskNotifications.open(tx,scope,{ now,elapsed: now });
  const tasks = await MongoTriggers.open(tx,scope);
  const authority = executionAuthority(deps);
  const audit = new AuditService({ append: event => appendAudit(tx,event),listByOrganisation: async () => [] },deps.clock,deps.ids);
  const auth = {
    async access() {
      if (!caller) return unavailable();
      const { pin } = await fenceWorkspacePermission(tx,caller,"workspace:read",deps.clock);
      return () => now() < pin.validUntil;
    },
    async interactionAccess(_actor: unknown,_workspace: string,agentId: string) {
      if (!caller) return unavailable();
      const agent = await new IamState(tx,scope.organisationId).one("profile_bindings",{ workspaceId: scope.workspaceId,id: agentId,"value.status": "active" });
      if (!agent) return unavailable();
      const { pin } = await fenceCurrentPermission(tx,caller,"agent:read",async () =>
        ({ scope: { resource: { type: "agent",id: agentId,workspaceId: scope.workspaceId } },value: null }),deps.clock);
      return () => now() < pin.validUntil;
    }
  };
  return new TaskNotifications({
    repo,tasks,audit,auth,current: () => !tx.signal.aborted,now,elapsed: now,generation: scope.generation,
    nextId: () => deps.ids.next("conversation"),wake: () => {},authorityContinuous: () => true,expiresAfterMs: backgroundDeliveryLifetimeMs,atomicDelivery: true,
    async authorize(intent,current) {
      const exec = await new IamState(tx,scope.organisationId).one("exec_records",{
        workspaceId: scope.workspaceId,simulationGeneration: scope.generation,principalId: scope.ownerId,executionId: intent.executionId
      });
      if (exec?.value.status !== "succeeded" || exec.value.background?.taskVersionId !== intent.taskVersionId ||
          exec.value.background.taskRunId !== intent.taskRunId ||
          exec.value.background.taskId !== intent.taskId || exec.value.trigger?.occurrenceId !== intent.occurrenceId) return unavailable();
      const actor = caller ?? { organisationId: scope.organisationId,workspaceId: scope.workspaceId,principalId: scope.ownerId,sessionId: exec.sessionId };
      try {
        const { validUntil } = await authority.check(tx,actor,exec.value,"result",true);
        return () => current() && now() < validUntil;
      } catch (error) {
        if (error instanceof PersistenceError && error.code === "not_found") return unavailable();
        throw error;
      }
    }
  });
}

export function deliverBackgroundNotification(runtime: MongoInfrastructure, deps: DurableExecutionDependencies) {
  return runtime.transaction("task-notification-due",async tx => {
    const row = await MongoTaskNotifications.due(tx,deps.clock.now().toISOString());
    if (!row) return false;
    const { organisationId,workspaceId,ownerId,generation,id } = row;
    const service = await openBackgroundNotifications(tx,{ organisationId,workspaceId,ownerId,generation },deps);
    const retryMs = await service.tick(id);
    return retryMs === null;
  });
}
