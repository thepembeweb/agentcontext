import { evaluateScopedPermission } from "@agentcontext/application";
import { connectorValidity, matchesConnectorOwner, type CredentialAuthority, type NotificationIntent, type Permission, type ResourceType,
  type TriggerVersion } from "@agentcontext/domain";
import type { InMemoryCompositionRepository, InMemoryConnectorGovernance, InMemoryPlatformStore } from "@agentcontext/adapters-mock";
import type { Clock, ToolPolicyAuthority } from "@agentcontext/ports";

/** Reuse the live policy rules with facts sampled synchronously at a committed offline mutation. */
export function notificationAuthority(deps: { identity: InMemoryPlatformStore; catalog: InMemoryCompositionRepository;
  directory: InMemoryConnectorGovernance; credential(ws: string, id: string): CredentialAuthority | null;
  policies: ToolPolicyAuthority; clock: Clock }) {
  return (intent: NotificationIntent, pin: TriggerVersion): boolean => {
    const { organisationId, workspaceId, recipientId: principalId } = intent;
    const facts = deps.identity.workspaceAuthority(organisationId, workspaceId, principalId);
    const membership = facts?.membership;
    if (!facts || facts.workspace.status !== "active" || membership?.status !== "active") return false;
    const now = deps.clock.now(), at = now.getTime();
    const allowed = (action: Permission, type: ResourceType, id: string, subject = facts) =>
      evaluateScopedPermission({ ...subject, action, resource: { type, id, workspaceId }, now }).decision.allowed;
    const { agentProfileId, agentProfileVersionId, selectionRevision } = pin.input;
    const profile = deps.catalog.readProfile(workspaceId, agentProfileId);
    if (profile?.status !== "active" || profile.organisationId !== organisationId || profile.currentVersionId !== agentProfileVersionId ||
        deps.catalog.selection(agentProfileId, principalId).revision !== selectionRevision ||
        !allowed("agent:read", "agent", agentProfileId) || !allowed("agent:execute", "agent", agentProfileId) ||
        !pin.composition.skills.every(skill => deps.catalog.skillAvailable(skill) && allowed("skill:read", "skill", skill.id))) return false;

    const first = pin.bindings[0];
    const credential = first && deps.credential(workspaceId, first.connectorId);
    if (!first || !credential || !matchesConnectorOwner(facts.workspace, credential.ownership) ||
        !allowed("connector:read", "connector", credential.connectorId) || deps.directory.revoked(credential.connectorId, credential.version)) return false;
    if (credential.ownerId && credential.ownerId !== principalId) {
      const owner = deps.identity.workspaceAuthority(organisationId, workspaceId, credential.ownerId);
      if (!owner || !allowed("connector:read", "connector", credential.connectorId, owner)) return false;
    }
    const grants = deps.directory.grants(credential.connectorId);
    if (!pin.bindings.every(binding => connectorValidity(credential, facts.organisation.connectorPolicy, workspaceId, principalId,
      { ...binding, agentProfileId, agentProfileVersionId, selectionRevision, purpose: "background" }, grants, at) !== null)) return false;

    // Background executions issue only the pinned AWS read tools. This covers both execution and retained evidence access.
    return pin.composition.tools.filter(t => t.connectorId).every(t => {
      const definition = deps.catalog.readTool(t.tool);
      return definition?.status === "active" && allowed("tool:read", "tool", t.tool.id) && allowed("tool:execute", "tool", t.tool.id) &&
        definition.connectorRequirement?.capabilities.every(capability => deps.policies.prepare({
          organisationId, workspaceId, principalId, role: membership.role, agentProfileId, profileVersionId: agentProfileVersionId,
          graph: pin.composition.graph, generation: intent.generation, executionId: intent.executionId, tool: t.tool,
          invocationId: "notification-authority", attemptId: null, argumentHash: "", connectorId: credential.connectorId, capability,
          resource: { id: first.providerResourceId, region: first.region! }
        })(at).effect === "allow") === true;
    });
  };
}
