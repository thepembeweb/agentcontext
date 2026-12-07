import { activeConnectorShare, matchesConnectorOwner, type Workspace, type Connector, type ConnectorWorkspaceShare } from "@agentcontext/domain";
import type { CompositionConnectorResource, SourceDirectory } from "@agentcontext/ports";
import type { CurrentToolConnectors } from "@agentcontext/ports/execution";

export interface SyntheticConnectorScope {
  readonly connector: Pick<Connector, "id" | "ownership" | "status"> & { provider: string };
  readonly connection: "synthetic" | "personal";
  readonly inventory: readonly CompositionConnectorResource[];
  readonly shares: readonly (Pick<ConnectorWorkspaceShare, "workspaceId" | "organisationId" | "connectorId" | "status"> & {
    readonly revision?: number;
    readonly resources: readonly CompositionConnectorResource[];
  })[];
}

export class ToolConnectorDirectory implements CurrentToolConnectors {
  constructor(private readonly records: { get(id: string): SyntheticConnectorScope | undefined; revision(): number },
    private readonly sources?: SourceDirectory, private readonly fixtureGitHub?: (id: string) => boolean) {}
  revision() { return this.records.revision(); }
  shareRevision(workspaceId: string, id: string) {
    return this.records.get(id)?.shares.find(s => s.workspaceId === workspaceId && s.status === "active")?.revision ?? null;
  }
  syntheticConnection(id: string) { return this.records.get(id)?.connection === "synthetic" || this.fixtureGitHub?.(id) === true; }
  visible(workspace: Workspace, id: string) {
    const scope = this.records.get(id);
    return !!scope && matchesConnectorOwner(workspace, scope.connector.ownership) && (scope.connector.ownership.type === "workspace" ||
      scope.shares.some(share => activeConnectorShare(share, workspace.organisationId, workspace.id, id)));
  }
  async findConnector(workspaceId: string, id: string) {
    const scope = this.records.get(id);
    if (!scope) {
      const connector = await this.sources?.findConnector(workspaceId, id);
      if (!connector) return null;
      const { id: connectorId, provider, ownership, status } = connector;
      return { id: connectorId, provider, ownership, status };
    }
    const owner = scope.connector.ownership;
    const visible = owner.type === "workspace" ? owner.workspaceId === workspaceId :
      scope.shares.some(share => activeConnectorShare(share, owner.organisationId, workspaceId, id));
    return visible ? structuredClone(scope.connector) : null;
  }
  connectorResources(id: string): readonly CompositionConnectorResource[] | undefined {
    const fixture = this.records.get(id);
    return fixture && structuredClone(fixture.inventory);
  }
  async listConnectorResources(id: string): Promise<readonly CompositionConnectorResource[]> {
    return this.connectorResources(id) ?? (await this.sources?.listConnectorResources(id) ?? [])
      .map(({ connectorId, providerResourceId, capabilities }) => ({ connectorId, providerResourceId, capabilities }));
  }
  sharedResources(workspaceId: string, id: string): readonly CompositionConnectorResource[] | undefined {
    const scope = this.records.get(id);
    if (!scope) return undefined;
    if (scope.connector.ownership.type !== "organisation") return [];
    const share = scope.shares.find(row => activeConnectorShare(row, scope.connector.ownership.organisationId, workspaceId, id));
    return (share?.resources ?? []).flatMap(grant => scope.inventory.filter(r =>
      r.connectorId === id && grant.connectorId === id && r.providerResourceId === grant.providerResourceId
    ).map(row => ({
      connectorId: id, providerResourceId: row.providerResourceId,
      ...(row.inventoryRevision !== undefined && { inventoryRevision: row.inventoryRevision }),
      capabilities: row.capabilities.filter(c => grant.capabilities.includes(c)),
      ...(row.regions || grant.regions ? { regions: (row.regions ?? []).filter(region => grant.regions?.includes(region)) } : {})
    })));
  }
  async listSharedResources(workspaceId: string, id: string): Promise<readonly CompositionConnectorResource[]> {
    return this.sharedResources(workspaceId, id) ?? (await this.sources?.listSharedResources(workspaceId, id) ?? [])
      .map(({ connectorId, providerResourceId, capabilities }) => ({ connectorId, providerResourceId, capabilities }));
  }
}
