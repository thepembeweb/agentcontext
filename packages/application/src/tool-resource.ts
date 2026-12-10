import { matchesConnectorOwner, type ToolDefinition } from "@agentcontext/domain";
import { toolResourceKey, type ToolResourceIdentity, type ExecutionRecord } from "@agentcontext/domain/execution";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { CompositionConnectorResource, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { CurrentToolConnectors, VerifiedToolResource } from "@agentcontext/ports/execution";
import { sameToolVersion } from "./tool-registry";

export async function toolResourceScope(execution: ExecutionRecord, definition: ToolDefinition,
  dirs: { governance: import("./connector-governance").ConnectorGovernance; connectors: CurrentToolConnectors; organisations: OrganisationRepository; workspaces: WorkspaceDirectory;
    backgroundVersion?: (e: ExecutionRecord) => import("@agentcontext/domain").TriggerVersion | undefined }, protectedProvider?: "aws" | "github" | "jira" | "confluence") {
  const snapshot = execution.compositionSnapshot;
  const tool = snapshot.tools.find(b => sameToolVersion(b.tool, definition));
  const binding = snapshot.connectorBindings.find(c => c.connectorId === tool?.connectorId);
  if (!tool || !binding) throw new ToolGatewayError("UNPINNED_TOOL");
  const revision = dirs.connectors.revision();
  const [workspace, org, connector] = await Promise.all([dirs.workspaces.findById(execution.workspaceId),
    dirs.organisations.findById(execution.organisationId), dirs.connectors.findConnector(execution.workspaceId, binding.connectorId)]);
  if (!org || org.id !== execution.organisationId || org.status !== "active" ||
      !workspace || workspace.id !== execution.workspaceId || workspace.type !== "agent" || workspace.status !== "active" ||
      workspace.organisationId !== org.id || workspace.connectorAccessMode !== binding.mode) throw new ToolGatewayError("CONNECTOR_MODE");
  if (definition.sideEffect !== "read-only" && binding.mode !== "managed") throw new ToolGatewayError("CONNECTOR_MODE");
  if ((protectedProvider === "jira" || protectedProvider === "confluence") && binding.mode !== "independent") throw new ToolGatewayError("CONNECTOR_MODE");
  if (binding.mode === "independent" && !org.connectorPolicy.allowIndependentConnectors) throw new ToolGatewayError("ORGANISATION_POLICY");
  if (!connector || connector.status !== "active" || connector.id !== binding.connectorId) throw new ToolGatewayError("SHARE_UNAVAILABLE");
  if (!matchesConnectorOwner(workspace, connector.ownership)) throw new ToolGatewayError("CONNECTOR_MODE");
  if (connector.provider === "github" && execution.trigger) throw new ToolGatewayError("CONNECTOR_PERMISSION");
  const protectedTask = protectedProvider === "aws" && !!execution.background;
  if (protectedProvider ? connector.provider !== protectedProvider || !!execution.trigger && !protectedTask ||
    (protectedProvider !== "aws" && dirs.connectors.syntheticConnection(connector.id)) : !dirs.connectors.syntheticConnection(connector.id)) {
    throw new ToolGatewayError("CONNECTOR_PERMISSION");
  }
  const required = definition.connectorRequirement;
  if (!required || required.providerId !== connector.provider ||
      !required.capabilities.every(cap => binding.requiredCapabilities.includes(cap))) throw new ToolGatewayError("CAPABILITY_SCOPE");
  const inventory = await dirs.connectors.listConnectorResources(connector.id);
  const shared = binding.mode === "managed" ? await dirs.connectors.listSharedResources(workspace.id, connector.id) : inventory;
  const matchesRegion = (row: CompositionConnectorResource, resource: ToolResourceIdentity) =>
    resource.region !== undefined ? row.regions?.includes(resource.region) : row.regions === undefined;
  const check = (rows: readonly CompositionConnectorResource[], resource: ToolResourceIdentity) => {
    const ids = rows.filter(row => row.connectorId === connector.id && row.providerResourceId === resource.id);
    if (!ids.length) throw new ToolGatewayError("RESOURCE_SCOPE");
    const paired = ids.filter(row => matchesRegion(row, resource));
    if (!paired.length) throw new ToolGatewayError("REGION_SCOPE");
    const match = paired.find(row => required.capabilities.every(cap => row.capabilities.includes(cap)));
    if (!match) throw new ToolGatewayError("CAPABILITY_SCOPE");
    return match;
  };
  const ctx = await dirs.governance.prepare({ principalId: execution.principalId, organisationId: execution.organisationId,
    requestId: execution.correlationId }, workspace.id, connector.id);
  if (!ctx) throw new ToolGatewayError("CONNECTOR_PERMISSION");
  const background = execution.trigger && dirs.backgroundVersion?.(execution);
  if (execution.trigger && !background) throw new ToolGatewayError("CONNECTOR_PERMISSION");
  const backgroundChecks = await Promise.all((background?.bindings ?? []).filter(b => b.connectorId === connector.id).map(async b => ({
    binding: b, current: protectedTask ? () => ctx.current() : await dirs.governance.background({ principalId: execution.principalId, organisationId: execution.organisationId,
      requestId: execution.correlationId }, workspace.id, connector.id, { ...background!.input, ...b }, b, () => ctx.current())
  })));
  const consentIds = new Set<string>();
  const delegationByUse = new Map<string, string | null>();
  const observed = new Map<string, () => boolean>();
  const resolve = (resource: ToolResourceIdentity): VerifiedToolResource => {
    if (!binding.resourceIds.includes(resource.id)) throw new ToolGatewayError("RESOURCE_SCOPE");
    if (resource.region !== undefined ? !binding.regions?.includes(resource.region) : binding.regions !== undefined) {
      throw new ToolGatewayError("REGION_SCOPE");
    }
    const row = check(inventory, resource);
    if (shared !== inventory) check(shared, resource);
    const permitted = () => required.capabilities.every(capability => {
      if (execution.trigger) {
        const check = backgroundChecks.find(({ binding: b }) => b.providerResourceId === resource.id &&
          b.region === (resource.region ?? null) && b.capability === capability);
        if (!check?.current()) return false;
        consentIds.add(check.binding.consentId);
        delegationByUse.set(JSON.stringify([resource.id, resource.region, capability]), check.binding.delegationId);
        return true;
      }
      const grant = ctx.evidence({ providerResourceId: resource.id, region: resource.region ?? null, capability, purpose: "interactive" });
      // Keep the previous evidence for a denied check. Successful reevaluation replaces the selected delegation.
      if (grant) delegationByUse.set(JSON.stringify([resource.id, resource.region, capability]), grant.delegationId);
      return grant !== null;
    });
    if (!permitted()) throw new ToolGatewayError("CONNECTOR_PERMISSION");
    observed.set(toolResourceKey(resource), permitted);
    return { id: resource.id, ...(resource.region !== undefined && { region: resource.region }),
      ...(row.inventoryRevision !== undefined && { inventoryRevision: row.inventoryRevision }) };
  };
  const eligible = () => {
    const candidates = new Map<string, VerifiedToolResource>();
    for (const row of shared) {
      for (const region of row.regions ?? [undefined]) {
        const target = { id: row.providerResourceId, region };
        try { candidates.set(toolResourceKey(target), resolve(target)); }
        catch (error) { if (!(error instanceof ToolGatewayError)) throw error; }
      }
    }
    return [...candidates.keys()].sort().map(key => candidates.get(key)!);
  };
  const shareRevision = dirs.connectors.shareRevision?.(workspace.id, connector.id) ?? null;
  return { connectorId: connector.id, traceAuthority: () => ({ shareRevision, purpose: execution.trigger ? "background" as const : "interactive" as const, delegationIds: [...new Set([...delegationByUse.values()].filter((id): id is string => id !== null))], connectorId: connector.id, provider: ctx.credential.provider,
    ...(background && { consentIds: [...consentIds] }), credentialVersion: ctx.credential.version, accessRevision: ctx.accessRevision }), current: () => revision === dirs.connectors.revision() && ctx.current() && [...observed.values()].every(test => test()), resolve, eligible };
}
