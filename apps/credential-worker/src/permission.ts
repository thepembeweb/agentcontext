import { IamState, PersistenceError, type CredentialPermission } from "@agentcontext/adapters-mongodb";
import { evaluateOrganisationPermission, evaluateScopedPermission } from "@agentcontext/application";
import type { Organisation, Permission, User } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";

export function canManageAwsSetup(user: User,organisation: Organisation) {
  return evaluateOrganisationPermission(user,organisation,"organisation:connector:manage").allowed;
}

export function credentialPermission(clock: Clock): CredentialPermission {
  return { canManageOrganisation: canManageAwsSetup, async fence(tx,actor,binding,intent) {
    const state = new IamState(tx,actor.organisationId), now = clock.now();
    const session = await state.session({ id: actor.sessionId,userId: actor.principalId },now);
    const account = await state.account({ id: actor.principalId });
    const organisation = await state.organisation(), workspace = await state.workspace(actor.workspaceId);
    if (!session || !account || session.credentialVersion !== account.credential.credentialVersion || !organisation ||
      !workspace || workspace.status !== "active") throw new PersistenceError("not_found");
    const membership = await state.one("iam_memberships",{ userId: actor.principalId,workspaceId: actor.workspaceId,status: "active" });
    if (!membership) throw new PersistenceError("not_found");
    const resource = { workspaceId: actor.workspaceId,type: "connector" as const,id: binding.connectorId };
    const grants = (await state.bounded("iam_grants",{ workspaceId: actor.workspaceId,"value.resourceType": "connector",
      "value.resourceId": binding.connectorId },256)).map(row => row.value);
    let deadline = Date.parse(session.expiresAt);
    const context = { organisation,workspace,membership,user: account.user,now,grants };
    function check(action: Permission,principal = context) {
      const result = evaluateScopedPermission({ ...principal,action,...(action.startsWith("connector:") && { resource }) });
      if (!result.decision.allowed) throw new PersistenceError("not_found");
      deadline = Math.min(deadline,result.validUntil ?? Infinity);
    }
    check("connector:read");
    if (intent === "bind" && binding.workspaceId !== null) check("connector:update");
    if (intent !== "use") {
      if (binding.workspaceId === null) {
        if (!canManageAwsSetup(account.user,organisation)) throw new PersistenceError("not_found");
      } else if (binding.ownerId !== actor.principalId) {
        if (binding.ownerId && intent === "manage") throw new PersistenceError("not_found");
        check("workspace:update");
      }
    } else if (binding.ownerId && binding.ownerId !== actor.principalId) {
      const owner = await state.account({ id: binding.ownerId });
      const ownerMembership = await state.one("iam_memberships",{ workspaceId: actor.workspaceId,userId: binding.ownerId,status: "active" });
      if (!owner || !ownerMembership) throw new PersistenceError("not_found");
      check("connector:read",{ ...context,user: owner.user,membership: ownerMembership });
    }
    await state.fence(await state.revision());
    const fenced = await tx.collection("workspace_modes").updateOne({ organisationId: actor.organisationId,workspaceId: actor.workspaceId,
      status: "active",fence: { $lt: Number.MAX_SAFE_INTEGER } },{ $inc: { fence: 1 } });
    if (!fenced.modifiedCount) throw new PersistenceError("not_found");
    return deadline;
  } };
}
