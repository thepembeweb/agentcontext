import { evaluateOrganisationPermission, evaluateScopedPermission } from "@agentcontext/application";
import { memberKey, permitsCredential, sourceAuthentication, type Permission, type ResourceType } from "@agentcontext/domain";
import { IamState, IamPlatform, PersistenceError, type Authority, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import type { Clock } from "@agentcontext/ports";
import { captureActor } from "./permission-pin";

// The target is supplied by the repository after validating the group's or assessed plan's canonical representation.
export function durableAuthority(runtime: MongoInfrastructure, organisationId: string, clock: Clock): Authority {
  return { evaluate(attribution,intent,id,requestedTarget) {
    const actor = captureActor(attribution);
    if (actor.organisationId !== organisationId) return Promise.resolve(null);
    const target = requestedTarget && structuredClone(requestedTarget);
    return runtime.transaction("iam-authority",async tx => {
      const state = new IamState(tx,organisationId), platform = new IamPlatform(state);
      const now = new Date(clock.now().getTime()), workspaceId = actor.workspaceId;
      const session = await state.session({ id: actor.sessionId,userId: actor.principalId },now);
      const account = await state.account({ id: actor.principalId });
      const organisation = await state.organisation(), workspace = await state.workspace(workspaceId);
      const mode = await state.one("workspace_modes",{ workspaceId });
      if (!session || !account || session.credentialVersion !== account.credential.credentialVersion ||
          !organisation || !workspace || workspace.status !== "active" || !mode) return null;
      const user = account.user;
      const membership = await platform.memberships.findByWorkspaceAndUser(workspaceId,user.id);
      const grants = await platform.grants.listByWorkspace(workspaceId);
      let validUntil = Date.parse(session.expiresAt);
      const allows = (action: Permission, type?: ResourceType, resourceId?: string) => {
        const result = evaluateScopedPermission({ user, organisation, workspace, membership, grants, now, action,
          ...(type && resourceId && { resource: { type, id: resourceId, workspaceId } }) });
        validUntil = Math.min(validUntil,result.validUntil ?? Infinity);
        return result.decision.allowed;
      };
      if (!allows("connector:read") || !allows("connector:update")) return null;
      const policy = organisation.connectorPolicy;
      const permits = (provider: Parameters<typeof permitsCredential>[1], independent: boolean) => permitsCredential(policy,provider,
        provider === "aws" ? independent ? "workspace-role" : "managed-role" : sourceAuthentication(provider,independent),independent);
      if (intent === "group-write") {
        if (!target || !("members" in target) || target.id !== id) return null;
        for (const member of target.members) {
          const connector = await state.one("connector_activations",{ workspaceId,id: member.connectorId,status: "active",mode: mode.mode });
          if (!connector || !permits(member.provider,mode.mode === "independent") || !allows("connector:read","connector",member.connectorId) ||
              !connector.resources.some(r => memberKey(r.member) === memberKey(member))) return null;
          if (mode.mode === "managed" && !await state.one("connector_shares",{ workspaceId,connectorId: member.connectorId,status: "active" })) return null;
          // An independent activation alone cannot prove its credential category, ownership or delegation.
          if (mode.mode === "independent") return null;
        }
      } else {
        const review = target && "plan" in target ? target : (await state.one("migration_reviews",{ ...actor,operationId: id }))?.review;
        if (!review || review.plan.id !== id || !allows("workspace:update") ||
            (review.plan.to === "independent" && !policy.allowIndependentConnectors)) return null;
        if (review.connectors.length && !evaluateOrganisationPermission(user,organisation,"organisation:connector:manage").allowed) return null;
        for (const m of review.plan.mappings) {
          if (!allows("connector:update","connector",m.source.connectorId) || !allows("connector:read","connector",m.source.connectorId) ||
              !allows("connector:read","connector",m.destination.connectorId) ||
              !permits(m.source.provider,review.plan.from === "independent") || !permits(m.destination.provider,review.plan.to === "independent")) return null;
        }
        for (const source of review.sources) if (!allows("knowledge:read","knowledge-source",source.id) || !allows("knowledge:update","knowledge-source",source.id)) return null;
        for (const profile of review.profiles) if (!allows("agent:read","agent",profile.id) || !allows("agent:update","agent",profile.id)) return null;
      }
      const organisationRevision = await state.revision();
      return { revision: mode.authorityRevision,organisationRevision,validUntil,async fence(writeTx) {
        const current = new IamState(writeTx,organisationId);
        await current.fence(organisationRevision);
        const row = await current.one("workspace_modes",{ workspaceId });
        if (row?.dependencyRevision !== mode.dependencyRevision || row.revision !== mode.revision) throw new PersistenceError("conflict");
      } };
    });
  } };
}
