import { matchesConnectorOwner, type ToolDefinition } from "@agentcontext/domain";
import type { ExecutionRecord } from "@agentcontext/domain/execution";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { CompositionConnectorResource, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { CurrentToolConnectors, ToolResource } from "@agentcontext/ports/execution";
import { sameToolVersion } from "./tool-registry";

export async function resolveToolResource(execution: ExecutionRecord, definition: ToolDefinition, resource: ToolResource,
  dirs: { connectors: CurrentToolConnectors; organisations: OrganisationRepository; workspaces: WorkspaceDirectory }) {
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
  if (binding.mode === "independent" && !org.connectorPolicy.allowIndependentConnectors) throw new ToolGatewayError("ORGANISATION_POLICY");
  if (!connector || connector.status !== "active" || connector.id !== binding.connectorId) throw new ToolGatewayError("SHARE_UNAVAILABLE");
  if (!matchesConnectorOwner(workspace, connector.ownership)) throw new ToolGatewayError("CONNECTOR_MODE");
  if (!dirs.connectors.syntheticConnection(connector.id)) throw new ToolGatewayError("CONNECTOR_PERMISSION");
  const required = definition.connectorRequirement;
  if (!required || required.providerId !== connector.provider ||
      !required.capabilities.every(cap => binding.requiredCapabilities.includes(cap))) throw new ToolGatewayError("CAPABILITY_SCOPE");
  if (!binding.resourceIds.includes(resource.id)) throw new ToolGatewayError("RESOURCE_SCOPE");
  if (resource.region ? !binding.regions?.includes(resource.region) : binding.regions !== undefined) throw new ToolGatewayError("REGION_SCOPE");
  const check = (rows: readonly CompositionConnectorResource[]) => {
    const ids = rows.filter(r => r.connectorId === connector.id && r.providerResourceId === resource.id);
    if (!ids.length) throw new ToolGatewayError("RESOURCE_SCOPE");
    const paired = ids.filter(r => resource.region ? r.regions?.includes(resource.region) : r.regions === undefined);
    if (!paired.length) throw new ToolGatewayError("REGION_SCOPE");
    if (!paired.some(r => required.capabilities.every(cap => r.capabilities.includes(cap)))) throw new ToolGatewayError("CAPABILITY_SCOPE");
  };
  check(await dirs.connectors.listConnectorResources(connector.id));
  if (binding.mode === "managed") check(await dirs.connectors.listSharedResources(workspace.id, connector.id));
  return { connectorId: connector.id, current: () => revision === dirs.connectors.revision() };
}
