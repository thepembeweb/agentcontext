import type { ConnectorBinding } from "./agent-composition";
import type { Connector, ConnectorWorkspaceShare } from "./knowledge-resources";
import type { Workspace } from "./identity";

export function matchesConnectorOwner(workspace: Pick<Workspace, "id" | "organisationId" | "connectorAccessMode">,
  ownership: Connector["ownership"]) {
  if (ownership.organisationId !== workspace.organisationId) return false;
  return ownership.type === "workspace" ? workspace.connectorAccessMode === "independent" && ownership.workspaceId === workspace.id :
    ownership.type === "organisation" && workspace.connectorAccessMode === "managed";
}

export function activeConnectorShare(share: Pick<ConnectorWorkspaceShare, "organisationId" | "workspaceId" | "connectorId" | "status">,
  organisationId: string, workspaceId: string, connectorId: string) {
  return share.organisationId === organisationId && share.workspaceId === workspaceId &&
    share.connectorId === connectorId && share.status === "active";
}

type BindingResource = {
  connectorId: string;
  providerResourceId: string;
  capabilities: readonly string[];
  regions?: readonly string[];
};

/** Each requested ID and region needs a witness with all required capabilities. */
export function coversConnectorBinding(binding: ConnectorBinding, resources: readonly BindingResource[]) {
  const regions = binding.regions;
  const matching = resources.filter(resource =>
    resource.connectorId === binding.connectorId && binding.resourceIds.includes(resource.providerResourceId) &&
    binding.requiredCapabilities.every(capability => resource.capabilities.includes(capability)) &&
    (regions === undefined ? resource.regions === undefined : regions.some(region => resource.regions?.includes(region))));
  return binding.resourceIds.every(id => matching.some(resource => resource.providerResourceId === id)) &&
    (regions === undefined || regions.every(region => matching.some(resource => resource.regions?.includes(region))));
}
