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
