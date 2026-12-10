import { evaluateScopedPermission } from "@agentcontext/application";
import type { Permission } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";
import { IamState,IamPlatform,PersistenceError,type Attribution,type MongoInfrastructure,type TransactionContext } from "@agentcontext/adapters-mongodb";
import { captureAction, captureActor, captureHistoryPin, captureScope, type PermissionPin } from "./permission-pin";
export type { PermissionPin } from "./permission-pin";

export interface ScopedRequirement { action: Permission; scope?: PermissionPin["scope"] }

async function fencePermission<T,S extends PermissionPin["scope"] | undefined>(tx: TransactionContext,actor: Attribution,action: Permission,
  resolve: (tx: TransactionContext) => Promise<{ scope: S; value: T }>,clock: Clock,requirements: readonly ScopedRequirement[],
  trustedTaskDeadline?: number) {
  const organisationId = actor.organisationId;
  const state = new IamState(tx,organisationId), platform = new IamPlatform(state);
  const now = new Date(clock.now().getTime());
  const session = trustedTaskDeadline === undefined ? await state.session({ id: actor.sessionId,userId: actor.principalId },now) : null;
  const account = await state.account({ id: actor.principalId }),organisation = await state.organisation();
  const workspace = await state.workspace(actor.workspaceId);
  if (!account || !organisation || !workspace || (trustedTaskDeadline === undefined &&
      (!session || session.credentialVersion !== account.credential.credentialVersion))) throw new PersistenceError("not_found");
  const resolved = await resolve(tx);
  const scope = (resolved.scope && captureScope(resolved.scope,actor.workspaceId,action)) as S, value = resolved.value;
  const membership = await platform.memberships.findByWorkspaceAndUser(workspace.id,account.user.id);
  const grants = await platform.grants.listByWorkspace(workspace.id);
  let validUntil = session ? Date.parse(session.expiresAt) : trustedTaskDeadline!;
  for (const requirement of [{ action,scope },...requirements]) {
    const checked = requirement.scope && captureScope(requirement.scope,workspace.id,requirement.action);
    const decision = evaluateScopedPermission({ ...checked,workspace,user: account.user,organisation,now,action: requirement.action,membership,grants });
    if (!decision.decision.allowed) throw new PersistenceError("not_found");
    validUntil = Math.min(validUntil,decision.validUntil ?? Infinity);
  }
  const revision = await state.revision();
  await state.fence(revision);
  // workspace_modes is also written by M6.1 connector migrations.
  const fence = await tx.collection("workspace_modes").updateOne({ organisationId,workspaceId: workspace.id,fence: { $lt: Number.MAX_SAFE_INTEGER } },{ $inc: { fence: 1 } });
  if (!fence.modifiedCount || clock.now().getTime() >= validUntil) throw new PersistenceError("not_found");
  return { value,pin: Object.freeze({ actor,revision,role: membership?.role ?? null,action,scope,validUntil }) };
}

export function fenceCurrentPermission<T>(tx: TransactionContext,actor: Attribution,action: Permission,
  resolve: (tx: TransactionContext) => Promise<{ scope: PermissionPin["scope"]; value: T }>,clock: Clock,requirements: readonly ScopedRequirement[] = []) {
  return fencePermission(tx,actor,action,resolve,clock,requirements);
}

/** Only a caller that has resolved the persisted task principal may use this fence. */
export function fenceBackgroundTaskPermission<T>(tx: TransactionContext,actor: Attribution,action: Permission,
  scope: PermissionPin["scope"],clock: Clock,requirements: readonly ScopedRequirement[],value: T,validUntil: number) {
  if (!Number.isSafeInteger(validUntil) || validUntil <= clock.now().getTime()) throw new PersistenceError("not_found");
  return fencePermission(tx,actor,action,async () => ({ scope,value }),clock,requirements,validUntil);
}

export function fenceWorkspacePermission(tx: TransactionContext,actor: Attribution,action: Permission,
  clock: Clock,requirements: readonly ScopedRequirement[] = []) {
  return fencePermission(tx,actor,action,async () => ({ scope: undefined,value: null }),clock,requirements);
}

// Internal server API. The resource owner resolves actual ancestry in this snapshot and checks its own
// lifecycle, private ownership and upstream entitlement before returning a projection.
export function currentIam(runtime: MongoInfrastructure,organisationId: string,clock: Clock) {
  return {
    async disclose<T>(attribution: Attribution,permission: Permission,
      resolve: (tx: TransactionContext) => Promise<{ scope: PermissionPin["scope"]; value: T }>) {
      const actor = captureActor(attribution), action = captureAction(permission);
      if (actor.organisationId !== organisationId) throw new PersistenceError("not_found");
      const result = await runtime.transaction("iam-disclose",tx => fenceCurrentPermission(tx,actor,action,resolve,clock));
      if (clock.now().getTime() >= result.pin.validUntil) throw new PersistenceError("not_found");
      return result;
    },
    // Candidate evidence for internal consumers. A revision gap alone says nothing about terminal loss.
    changesSince(input: PermissionPin) {
      const pin = captureHistoryPin(input, organisationId);
      return runtime.transaction("iam-change-history",async tx => {
        const state = new IamState(tx,organisationId);
        if (pin.revision > await state.revision()) throw new PersistenceError("invalid_input");
        const changes = await state.list("iam_changes",{ revision: { $gt: pin.revision },workspaceId: { $in: [null,pin.actor.workspaceId] } });
        const dependencies = [
          { resource: pin.scope.resource, action: pin.action },
          { resource: pin.scope.parentResource, action: pin.action },
          { resource: pin.scope.sourceResource, action: "knowledge:read" }
        ];
        return changes.filter(c => {
          if (c.principalId && c.principalId !== pin.actor.principalId || c.sessionId && c.sessionId !== pin.actor.sessionId ||
              c.subjectRole && c.subjectRole !== pin.role) return false;
          if (c.grantEffect) return dependencies.some(({ resource, action }) => resource &&
            resource.id === c.resourceId && resource.type === c.resourceType && c.actions.includes(action));
          return true;
        }).sort((a,b) => a.revision-b.revision);
      });
    }
  };
}
