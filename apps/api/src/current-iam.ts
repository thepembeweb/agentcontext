import { evaluateScopedPermission } from "@agentcontext/application";
import type { Permission, WorkspaceRole } from "@agentcontext/domain";
import type { Clock, ResourceScope } from "@agentcontext/ports";
import { IamState,IamPlatform,PersistenceError,type Attribution,type MongoInfrastructure,type TransactionContext } from "@agentcontext/adapters-mongodb";

export interface PermissionPin {
  actor: Attribution;
  revision: number;
  role: WorkspaceRole | null;
  action: Permission;
  scope: Pick<ResourceScope,"resource" | "parentResource" | "sourceResource">;
  validUntil: number;
}

// Internal server API. The resource owner resolves actual ancestry in this snapshot and checks its own
// lifecycle, private ownership and upstream entitlement before returning a projection.
export function currentIam(runtime: MongoInfrastructure,organisationId: string,clock: Clock) {
  return {
    async disclose<T>(actor: Attribution,action: Permission,
      resolve: (tx: TransactionContext) => Promise<{ scope: PermissionPin["scope"]; value: T }>) {
      if (actor.organisationId !== organisationId) throw new PersistenceError("not_found");
      const result = await runtime.transaction("iam-disclose",async tx => {
        const state = new IamState(tx,organisationId), platform = new IamPlatform(state);
        const now = clock.now(), session = await state.session({ id: actor.sessionId,userId: actor.principalId },now);
        const account = await state.account({ id: actor.principalId }),organisation = await state.organisation();
        const workspace = await state.workspace(actor.workspaceId);
        if (!session || !account || !organisation || !workspace || session.credentialVersion !== account.credential.credentialVersion) throw new PersistenceError("not_found");
        const { scope,value } = await resolve(tx);
        const membership = await platform.memberships.findByWorkspaceAndUser(workspace.id,account.user.id);
        const grants = await platform.grants.listByWorkspace(workspace.id);
        const decision = evaluateScopedPermission({ ...scope,workspace,user: account.user,organisation,now,action,membership,grants });
        const validUntil = Math.min(Date.parse(session.expiresAt),decision.validUntil ?? Infinity);
        if (!decision.decision.allowed) throw new PersistenceError("not_found");
        const revision = await state.revision();
        await state.fence(revision);
        // workspace_modes is also written by M6.1 connector migrations.
        const fence = await tx.collection("workspace_modes").updateOne({ organisationId,workspaceId: workspace.id,fence: { $lt: Number.MAX_SAFE_INTEGER } },{ $inc: { fence: 1 } });
        if (!fence.modifiedCount || clock.now().getTime() >= validUntil) throw new PersistenceError("not_found");
        return { value,pin: { actor,revision,role: membership?.role ?? null,action,scope,validUntil } satisfies PermissionPin };
      });
      if (clock.now().getTime() >= result.pin.validUntil) throw new PersistenceError("not_found");
      return result;
    },
    // Candidate evidence for internal consumers. A revision gap alone says nothing about terminal loss.
    changesSince(pin: PermissionPin) {
      if (pin.actor.organisationId !== organisationId || !Number.isSafeInteger(pin.revision)) throw new PersistenceError("invalid_input");
      return runtime.transaction("iam-change-history",async tx => {
        const state = new IamState(tx,organisationId);
        const changes = await state.list("iam_changes",{ revision: { $gt: pin.revision },workspaceId: { $in: [null,pin.actor.workspaceId] } });
        const resources = [pin.scope.resource,pin.scope.parentResource,pin.scope.sourceResource];
        return changes.filter(c => {
          if (c.principalId && c.principalId !== pin.actor.principalId || c.sessionId && c.sessionId !== pin.actor.sessionId ||
              c.subjectRole && c.subjectRole !== pin.role) return false;
          if (c.grantEffect) return resources.some(resource => resource && resource.id === c.resourceId && resource.type === c.resourceType &&
            c.actions.includes(resource === pin.scope.sourceResource ? "knowledge:read" : pin.action));
          return true;
        }).sort((a,b) => a.revision-b.revision);
      });
    }
  };
}
