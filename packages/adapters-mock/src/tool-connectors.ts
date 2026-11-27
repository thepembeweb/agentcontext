import { activeConnectorShare, matchesConnectorOwner, type Workspace, type Connector, type ConnectorWorkspaceShare } from "@agentcontext/domain";
import type { CompositionConnectorResource, SourceDirectory } from "@agentcontext/ports";
import type { CurrentToolConnectors } from "@agentcontext/ports/execution";

export interface SyntheticConnectorScope {
  readonly connector: Pick<Connector, "id" | "ownership" | "status"> & { provider: string };
  readonly connection: "synthetic" | "personal";
  readonly inventory: readonly CompositionConnectorResource[];
  readonly shares: readonly (Pick<ConnectorWorkspaceShare, "workspaceId" | "organisationId" | "connectorId" | "status"> & {
    readonly resources: readonly CompositionConnectorResource[];
  })[];
}

/** Bounded M3.1 directory extension. Each share row names one exact resource projection. */
export class SyntheticConnectorDirectory implements CurrentToolConnectors {
  private version = 0;
  private readonly records = new Map<string, SyntheticConnectorScope>();
  constructor(scopes: readonly SyntheticConnectorScope[], private readonly sources?: SourceDirectory) {
    for (const scope of scopes) this.replace(scope);
  }
  replace(scope: SyntheticConnectorScope) {
    if (this.version === Number.MAX_SAFE_INTEGER) throw new Error("Connector revision exhausted");
    this.records.set(scope.connector.id, structuredClone(scope));
    this.version++;
  }
  revision() { return this.version; }
  syntheticConnection(id: string) { return this.records.get(id)?.connection === "synthetic"; }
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
  async listConnectorResources(id: string): Promise<readonly CompositionConnectorResource[]> {
    const fixture = this.records.get(id);
    return fixture ? structuredClone(fixture.inventory) : (await this.sources?.listConnectorResources(id) ?? [])
      .map(({ connectorId, providerResourceId, capabilities }) => ({ connectorId, providerResourceId, capabilities }));
  }
  async listSharedResources(workspaceId: string, id: string): Promise<readonly CompositionConnectorResource[]> {
    const scope = this.records.get(id);
    if (!scope) return (await this.sources?.listSharedResources(workspaceId, id) ?? [])
      .map(({ connectorId, providerResourceId, capabilities }) => ({ connectorId, providerResourceId, capabilities }));
    if (scope.connector.ownership.type !== "organisation") return [];
    const share = scope.shares.find(row => activeConnectorShare(row, scope.connector.ownership.organisationId, workspaceId, id));
    return (share?.resources ?? []).flatMap(grant => scope.inventory.filter(r =>
      r.connectorId === id && grant.connectorId === id && r.providerResourceId === grant.providerResourceId
    ).map(row => ({
      connectorId: id, providerResourceId: row.providerResourceId,
      capabilities: row.capabilities.filter(c => grant.capabilities.includes(c)),
      ...(row.regions || grant.regions ? { regions: (row.regions ?? []).filter(region => grant.regions?.includes(region)) } : {})
    })));
  }
}
