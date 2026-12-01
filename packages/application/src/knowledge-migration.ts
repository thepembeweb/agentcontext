import { defaultConnectorRestrictions, managedSourceResource, permitsCredential, sourceAuthentication, type Connector, type ConnectorWorkspaceShare,
  type KnowledgeMigrationWrites, type KnowledgeSource, type MigrationMapping, type OrganisationConnectorPolicy } from "@agentcontext/domain";
import type { MigrationUndo, Clock, IdGenerator, SourceDirectory } from "@agentcontext/ports";
import type { MigrationPreparation, PreparedBindings } from "./connector-migrations";

type Inventory = { connectors: Connector[]; shares: ConnectorWorkspaceShare[]; sources: KnowledgeSource[] };
export async function prepareKnowledgeMigration(input: MigrationPreparation, d: { inventory(): Inventory; sources: SourceDirectory;
  ids: IdGenerator; clock: Clock; policy: OrganisationConnectorPolicy; otherMembers: boolean;
  verify(provider: Connector["provider"], kind: string, upstream: string): boolean; activate(writes: KnowledgeMigrationWrites, lifetime: number, register: MigrationUndo): void }) {
  const { workspace: w, actor, to, choices } = input, independent = to === "independent";
  const before = d.inventory(), signature = JSON.stringify(before);
  const writes: KnowledgeMigrationWrites = { connectors: [], shares: [], resources: [], sources: [], installations: [] };
  const mappings: MigrationMapping[] = [];
  const now = d.clock.now().toISOString();
  const result: PreparedBindings = { blockers: [], mappings, sources: [], profiles: [],
    current: () => JSON.stringify(d.inventory()) === signature,
    activate: register => d.activate(writes, (d.policy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs, register) };
  for (const c of before.connectors) {
    const eligible = choices.filter(r => r.member.connectorId === c.id && d.verify(c.provider,r.member.kind,r.member.providerResourceId));
    if (!independent && d.otherMembers) { result.blockers.push("PERSONAL_SCOPE"); break; }
    if (!eligible.length || !await input.check("connector:update","connector",c.id) || (c.workspaceId && c.createdBy !== actor.principalId)) {
      result.blockers.push("MANAGEMENT_AUTHORITY"); break;
    }
    if (!permitsCredential(d.policy, c.provider, sourceAuthentication(c.provider, independent), independent)) {
      result.blockers.push("ORGANISATION_POLICY"); break;
    }
    const rows = c.workspaceId ? await d.sources.listConnectorResources(c.id) : await d.sources.listSharedResources(w.id,c.id);
    const installation = await d.sources.findConnectorInstallation(c.id);
    const installationId = installation?.id ?? "sim-" + c.id;
    if (c.status !== "active" || rows.some(r => r.installationId !== installationId)) { result.blockers.push("DESTINATION_UNAVAILABLE"); break; }
    const id = d.ids.next("connector"), targetInstallation = d.ids.next("connector-installation");
    const destination: Connector = { id, provider: c.provider, name: c.name, configuration: { accountLabel: "Simulated migration" },
      createdBy: actor.principalId, createdAt: now, updatedAt: now, credentialReference: null, status: "active",
      ...(independent ? { workspaceId: w.id, ownership: { type: "workspace", workspaceId: w.id, organisationId: w.organisationId } as const } :
        { workspaceId: null, ownership: { type: "organisation", organisationId: w.organisationId } as const }) };
    // The synthetic adapter issues a distinct credential scoped to the verified origin installation and exact selected inventory.
    writes.connectors.push(destination);
    writes.installations.push({ id: targetInstallation, connectorId: id, providerInstallationId: installation?.providerInstallationId ?? installationId });
    for (const r of eligible) {
      const row = rows.find(v => v.providerResourceId === r.member.providerResourceId && v.kind === r.member.kind && v.capabilities.includes("read"));
      if (!row) { result.blockers.push("UNMAPPED_BINDING"); break; }
      writes.resources.push({ ...row, id: d.ids.next("connector-resource"), connectorId: id, installationId: targetInstallation });
      mappings.push({ source: r.member, destination: { ...r.member, connectorId: id }, capabilities: ["read"] });
    }
    if (independent) {
      const share = before.shares.find(s => s.connectorId === c.id);
      if (!share) { result.blockers.push("DESTINATION_UNAVAILABLE"); break; }
      writes.shares.push({ ...share, revision: share.revision + 1, status: "revoked" });
    } else {
      writes.connectors.push({ ...c, updatedAt: now, status: "disabled" });
      writes.shares.push({ id: d.ids.next("connector-share"), workspaceId: w.id, connectorId: id, organisationId: w.organisationId,
        status: "active", revision: 1, capabilities: ["read"], resourceIds: writes.resources.filter(r => r.connectorId === id).map(r => r.id) });
    }
  }
  for (const s of before.sources) {
    if (!await input.check("knowledge:read","knowledge-source",s.id) || !await input.check("knowledge:update","knowledge-source",s.id)) {
      result.blockers.push("MANAGEMENT_AUTHORITY"); break;
    }
    const exact = managedSourceResource(s);
    const mapping = exact && mappings.find(m => m.source.connectorId === s.connectorId && m.source.kind === exact.kind && m.source.providerResourceId === exact.providerResourceId);
    if (!mapping || s.type === "collection" || s.type === "quick-notes") { result.blockers.push("UNMAPPED_BINDING"); break; }
    result.sources.push(s.name);
    writes.sources.push({ ...s, connectorId: mapping.destination.connectorId, updatedAt: now, syncStatus: "not-synced", lastSyncedAt: null,
      lastSuccessfulSyncAt: null, currentSnapshotIds: [] });
  }
  return result;
}
