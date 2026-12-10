import type { Connector, ConnectorResource, ConnectorWorkspaceShare, IngestionJob, KnowledgeDocument, KnowledgeSource, Permission, PublicConnector, QuickNote, SourceSelection, SourceSnapshot } from "@agentcontext/domain";
import { confluenceSourceSnapshotId, githubSourceSnapshotId, sourceProviderResource, sourceAuthentication, permitsCredential, reusableSourceSnapshot, confluenceSourceSyncOutcome, sourceSyncOutcome, type ConfluenceAcquisition, type RepositoryAcquisition } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, IdGenerator, KnowledgeDirectory, KnowledgeReader, ResourceScope,
  SourceDirectory, SourceTransactions, PlatformWriteResult, WorkspaceDirectory } from "@agentcontext/ports";
import { AuthorisationStateChangedError } from "./authorisation";
import type { AuditInput, AuditService } from "./audit";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type SourceInput = SourceSelection & { name: string };
export interface SourceConnectorAuthority {
  prepare(actor: RequestActor, workspaceId: string, id: string): Promise<{
    policy: import("@agentcontext/domain").OrganisationConnectorPolicy;
    credential: Pick<import("@agentcontext/domain").CredentialAuthority,"targets" | "authentication">;
    current(): boolean;
    validity(use: import("@agentcontext/domain").ConnectorUse): number | null;
  } | null>;
}
type ConnectorInput = Pick<Connector, "name" | "configuration">;
type PreviewItem = Omit<SourceSnapshot, "id" | "workspaceId" | "sourceId" | "capturedAt">;

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sourceRelatedScopes(knowledge: KnowledgeDirectory, reader: SourceDirectory,
  workspaceId: string, input: SourceSelection): Promise<ResourceScope[] | null> {
  if (input.type === "collection") {
    const item = await knowledge.findCollection(workspaceId, input.configuration.collectionId);
    return item ? [{ resource: { id: item.id, workspaceId, type: "knowledge-collection" } }] : null;
  }
  if (input.type === "quick-notes") {
    const ids = input.configuration.noteIds;
    if (!ids.length || new Set(ids).size !== ids.length) return null;
    const notes = await Promise.all(ids.map((id) => knowledge.findQuickNote(workspaceId, id)));
    if (notes.some((note) => note === null)) return null;
    return notes.filter((note) => note !== null).map((note) => ({ resource: { id: note.id, workspaceId, type: "quick-note" as const } }));
  }
  const item = await reader.findConnector(workspaceId, input.connectorId);
  if (!item || item.provider !== (input.type === "git" ? "github" : input.type)) return null;
  const personal = item.ownership.type === "workspace";
  const selection = sourceProviderResource(input, personal);
  if (!selection) return null;
  const resources = personal ? await reader.listConnectorResources(item.id) : await reader.listSharedResources(workspaceId, item.id);
  const resource = resources.find(row => row.kind === selection.kind && row.providerResourceId === selection.providerResourceId);
  return resource ? [{ resource: { id: item.id, workspaceId, type: "connector" }, independentConnectorUse: personal,
    ...(!personal && { connectorResourceId: resource.id }), connectorUse: { providerResourceId: selection.providerResourceId,
      capability: "read", region: null, purpose: "interactive" } }] : null;
}

export class SourceService {
  constructor(private readonly deps: {
    reader: SourceDirectory; knowledge: KnowledgeReader; workspaces: WorkspaceDirectory; transactions: SourceTransactions; authorisation: AuthorisationService;
    ingestion: Pick<import("@agentcontext/ports").IngestionDirectory, "findJob" | "findJobSource">;
    refinery: Pick<import("@agentcontext/ports").RefineryDirectory, "find">;
    catalogue: Record<Connector["provider"], readonly Pick<ConnectorResource, "providerResourceId" | "name" | "kind">[]>;
    governance: SourceConnectorAuthority;
    fixtureGit?: (connectorId: string, repository: string) => { commitSha: string; content: string; path: string } | null;
    confluenceSource?: {
      manages(connectorId: string): boolean | Promise<boolean>;
      snapshot(source: Extract<KnowledgeSource,{ type: "confluence" }>): Promise<ConfluenceAcquisition>;
    };
    repositorySource?: {
      manages(connectorId: string): boolean | Promise<boolean>;
      snapshot(source: Extract<KnowledgeSource,{ type: "git" }>): Promise<RepositoryAcquisition>;
    };
    organisations: import("@agentcontext/ports").OrganisationRepository;
    clock: Clock; ids: IdGenerator; audit: AuditService;
  }) {}

  async listOrganisationConnectors(actor: RequestActor) {
    const before = await this.deps.authorisation.requireForWrite({ ...actor, action: "organisation:connector:manage" });
    const connectors = await this.deps.reader.listOrganisationConnectors(actor.organisationId);
    const data = await Promise.all(connectors.map(async (connector) => {
      const { credentialReference: _reference, workspaceId: _workspaceId, ...publicItem } = connector;
      const installation = await this.deps.reader.findConnectorInstallation(connector.id);
      if (!installation) throw new PlatformConflictError("Connector installation is unavailable");
      return { ...publicItem, installation, resources: await this.deps.reader.listConnectorResources(connector.id),
        shares: await this.deps.reader.listConnectorShares(connector.id) };
    }));
    this.combine(before, await this.deps.authorisation.requireForWrite({ ...actor, action: "organisation:connector:manage" }));
    return data;
  }

  async createOrganisationConnector(actor: RequestActor, input: ConnectorInput & Pick<Connector, "provider">) {
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, action: "organisation:connector:manage" });
    const org = await this.deps.organisations.findById(actor.organisationId);
    if (!org || !permitsCredential(org.connectorPolicy, input.provider, sourceAuthentication(input.provider, false), false)) {
      throw new PlatformConflictError("Connector prohibited by organisation policy");
    }
    this.validateConnector(input);
    const now = this.deps.clock.now().toISOString();
    const connector: Connector = { id: this.deps.ids.next("connector"), workspaceId: null,
      ownership: { type: "organisation", organisationId: actor.organisationId }, provider: input.provider, name: input.name.trim(),
      configuration: { ...input.configuration }, credentialReference: null, status: "active",
      createdBy: actor.principalId, createdAt: now, updatedAt: now };
    const installation = { id: this.deps.ids.next("connector-installation"), connectorId: connector.id,
      providerInstallationId: `simulated-${connector.id}` };
    const resources: ConnectorResource[] = this.deps.catalogue[input.provider].map((resource) => ({
      ...resource, id: this.deps.ids.next("connector-resource"), connectorId: connector.id, installationId: installation.id, capabilities: ["read"]
    }));
    const audit = this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId: null, actorId: actor.principalId,
      action: "connector:create", resourceType: "connector", resourceId: connector.id, outcome: "success", requestId: actor.requestId });
    this.check(await this.deps.transactions.createOrganisationConnector(connector, installation, resources, audit, proof, this.deps.clock), "created");
    const { credentialReference: _reference, workspaceId: _workspaceId, ...publicItem } = connector;
    return { ...publicItem, installation, resources, shares: [] };
  }

  async saveOrganisationShare(actor: RequestActor, connectorId: string, input: {
    workspaceId: string; resourceIds: string[]; status: "active" | "revoked"; expectedRevision: number | null;
  }): Promise<ConnectorWorkspaceShare> {
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, action: "organisation:connector:manage" });
    const connector = (await this.deps.reader.listOrganisationConnectors(actor.organisationId)).find((item) => item.id === connectorId);
    const workspace = await this.deps.workspaces.findById(input.workspaceId);
    if (!connector || !workspace || workspace.organisationId !== actor.organisationId) throw new PlatformNotFoundError("Connector or workspace not found");
    const resources = await this.deps.reader.listConnectorResources(connectorId);
    if (!input.resourceIds.length || new Set(input.resourceIds).size !== input.resourceIds.length ||
        input.resourceIds.some((id) => !resources.some((resource) => resource.id === id))) {
      throw new PlatformInvalidInputError("Select valid connector resources");
    }
    const previous = (await this.deps.reader.listConnectorShares(connectorId)).find((item) => item.workspaceId === input.workspaceId) ?? null;
    if ((previous?.revision ?? null) !== input.expectedRevision || (!previous && input.status === "revoked")) {
      throw new PlatformConflictError("Connector share changed; retry");
    }
    const share: ConnectorWorkspaceShare = { id: previous?.id ?? this.deps.ids.next("connector-share"),
      organisationId: actor.organisationId, connectorId, workspaceId: input.workspaceId, resourceIds: [...input.resourceIds],
      capabilities: ["read"], status: input.status, revision: (previous?.revision ?? 0) + 1 };
    const audit = this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId: input.workspaceId,
      actorId: actor.principalId, action: "connector:share:update", resourceType: "connector", resourceId: connectorId,
      outcome: "success", requestId: actor.requestId,
      metadata: { connectorShareStatus: share.status, connectorShareRevision: share.revision, connectorShareResourceCount: share.resourceIds.length } });
    this.check(await this.deps.transactions.saveConnectorShare(previous, share, audit, proof, this.deps.clock), previous ? "updated" : "created");
    return share;
  }

  async listConnectors(actor: RequestActor, workspaceId: string): Promise<readonly PublicConnector[]> {
    await this.knowledgeScope(actor, workspaceId);
    return this.eligibleConnectors(actor, workspaceId);
  }

  async listGitHubRepositories(actor: RequestActor, workspaceId: string): Promise<readonly PublicConnector[]> {
    const workspace = await this.deps.workspaces.findById(workspaceId);
    if (workspace?.type !== "agent" || workspace.status !== "active" || workspace.organisationId !== actor.organisationId) return [];
    return this.eligibleConnectors(actor, workspaceId, item => item.provider === "github" && item.status === "active", resource =>
      resource.kind === "repository" && /^[1-9]\d*$/u.test(resource.providerResourceId) &&
        Number.isSafeInteger(Number(resource.providerResourceId)) && resource.capabilities.includes("read"));
  }

  private async eligibleConnectors(actor: RequestActor, workspaceId: string, connectorFilter = (_item: Connector) => true,
    resourceFilter = (_resource: ConnectorResource) => true): Promise<readonly PublicConnector[]> {
    await this.deps.authorisation.requireResourceScope({ ...actor, workspaceId, action: "connector:read" });
    const items = (await this.deps.reader.listConnectors(workspaceId)).filter(connectorFilter);
    const visible = await this.filter(actor, workspaceId, items.map((item) => [this.connectorScope(item, workspaceId)]), "connector:read");
    const accessible = items.filter((_item, index) => visible.allowed[index]);
    const base = await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "connector:read" });
    const use = await Promise.all(accessible.map((item) => this.deps.authorisation.evaluateWithValidity({
      ...actor, workspaceId, action: "connector:read", ...this.connectorScope(item, workspaceId),
      independentConnectorUse: item.ownership.type === "workspace"
    })));
    const contexts = await Promise.all(accessible.map(c => this.deps.governance.prepare(actor, workspaceId, c.id)));
    const inventory = await Promise.all(accessible.map(c => c.workspaceId ? this.deps.reader.listConnectorResources(c.id) :
      this.deps.reader.listSharedResources(workspaceId, c.id)));
    const end = await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "connector:read" });
    if (visible.revision !== end.revision || base.revision !== end.revision ||
        use.some(item => item.revision !== end.revision)) throw new AuthorisationStateChangedError();
    return accessible.flatMap((item, index) => {
      const ctx = contexts[index];
      if (!ctx || !ctx.current()) return [];
      const resources = inventory[index]!.filter(row => resourceFilter(row) && ctx.validity({ providerResourceId: row.providerResourceId, region: null,
        capability: "read", purpose: "interactive" }) !== null);
      const blocked = !permitsCredential(ctx.policy, item.provider, ctx.credential.authentication, !!item.workspaceId);
      if (!resources.length && item.createdBy !== actor.principalId && (item.workspaceId || !blocked)) return [];
      return [this.publicConnector(item, workspaceId, resources, blocked)];
    });
  }

  async createConnector(actor: RequestActor, workspaceId: string,
    input: ConnectorInput & Pick<Connector, "provider">): Promise<PublicConnector> {
    await this.knowledgeScope(actor, workspaceId);
    const proof = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "connector:update",
      independentConnectorUse: true });
    const workspace = await this.deps.workspaces.findById(workspaceId);
    if (!workspace || workspace.organisationId !== actor.organisationId) throw new PlatformNotFoundError("Workspace not found");
    if (workspace.connectorAccessMode !== "independent") {
      throw new PlatformConflictError("Managed workspaces cannot create local connectors");
    }
    const org = await this.deps.organisations.findById(actor.organisationId);
    if (!org || !permitsCredential(org.connectorPolicy, input.provider, sourceAuthentication(input.provider, true), true)) {
      throw new PlatformConflictError("Connector prohibited by organisation policy");
    }
    this.validateConnector(input);
    const now = this.deps.clock.now().toISOString();
    const item: Connector = { id: this.deps.ids.next("connector"), workspaceId,
      ownership: { type: "workspace", organisationId: actor.organisationId, workspaceId }, provider: input.provider, name: input.name.trim(),
      configuration: { ...input.configuration }, credentialReference: null, status: "active",
      createdBy: actor.principalId, createdAt: now, updatedAt: now };
    this.check(await this.deps.transactions.createConnector(item, this.event(actor, workspaceId, "connector:create", "connector", item.id),
      proof, this.deps.clock), "created");
    return this.publicConnector(item, workspaceId, []);
  }

  async updateConnector(actor: RequestActor, workspaceId: string, id: string, input: ConnectorInput | null): Promise<PublicConnector> {
    await this.knowledgeScope(actor, workspaceId);
    const previous = await this.connector(workspaceId, id);
    if (previous.ownership.type !== "workspace") throw new PlatformConflictError("Managed connectors are administered by the organisation");
    const proof = this.combine(await this.requireProof(actor, workspaceId, "connector:update", this.connectorScope(previous, workspaceId)),
      await this.requireProof(actor, workspaceId, "connector:read", this.connectorScope(previous, workspaceId)));
    if (input) this.validateConnector(input);
    const updated: Connector = { ...previous, ...(input ? { name: input.name.trim(), configuration: { ...input.configuration } }
      : { status: "disabled" as const }), updatedAt: this.deps.clock.now().toISOString() };
    this.check(await this.deps.transactions.updateConnector(previous, updated,
      this.event(actor, workspaceId, input ? "connector:update" : "connector:disable", "connector", id), proof, this.deps.clock), "updated");
    return this.publicConnector(updated, workspaceId, []);
  }

  async testConnector(actor: RequestActor, workspaceId: string, id: string) {
    await this.knowledgeScope(actor, workspaceId);
    const item = await this.connector(workspaceId, id);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "connector:read",
      ...this.connectorScope(item, workspaceId), independentConnectorUse: item.ownership.type === "workspace",
      connectorMustBeActive: item.ownership.type === "organisation" });
    const ctx = await this.deps.governance.prepare(actor, workspaceId, id);
    const current = () => ctx?.current() && (item.status === "active" ?
      ctx.credential.targets.some(t => ctx.validity({ ...t, purpose: "interactive" }) !== null) : item.createdBy === actor.principalId);
    if (!current()) throw new PlatformNotFoundError("Connector unavailable");
    await this.deps.audit.record({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      action: "connector:test", resourceType: "connector", resourceId: id, outcome: "success", requestId: actor.requestId });
    if (!current()) throw new PlatformNotFoundError("Connector unavailable");
    return { simulated: true as const, status: item.status === "active" ? "succeeded" as const : "unavailable" as const,
      message: item.status === "active" ? "Simulated connection succeeded; no external service was contacted."
        : "Connector is disabled; no external service was contacted." };
  }

  async listSources(actor: RequestActor, workspaceId: string): Promise<readonly KnowledgeSource[]> {
    await this.knowledgeScope(actor, workspaceId);
    const items = await this.deps.reader.listSources(workspaceId);
    const scopes = await Promise.all(items.map(async (item) => {
      const related = await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, item);
      return related && [this.sourceScope(item), ...related];
    }));
    const first = await this.visibleSources(actor, workspaceId, scopes);
    const second = await this.visibleSources(actor, workspaceId, scopes);
    if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
    return items.filter((_item, index) => first.allowed[index] && second.allowed[index]);
  }

  async getSource(actor: RequestActor, workspaceId: string, id: string): Promise<KnowledgeSource> {
    await this.knowledgeScope(actor, workspaceId);
    const item = await this.source(workspaceId, id);
    await this.requireSourceRead(actor, workspaceId, item);
    return item;
  }

  async createSource(actor: RequestActor, workspaceId: string, input: SourceInput): Promise<KnowledgeSource> {
    this.validateSourceName(input.name);
    const create = await this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action: "knowledge:create" });
    const related = await this.requireRelated(actor, workspaceId, input);
    const now = this.deps.clock.now().toISOString();
    const item: KnowledgeSource = { ...input, id: this.deps.ids.next("source"), workspaceId, name: input.name.trim(),
      syncStatus: "not-synced", lastSyncedAt: null, lastSuccessfulSyncAt: null, currentSnapshotIds: [],
      createdBy: actor.principalId, createdAt: now, updatedAt: now };
    this.check(await this.deps.transactions.createSource(item, this.event(actor, workspaceId, "knowledge-source:create", "knowledge-source", item.id),
      this.combine(create, ...related), this.deps.clock), "created");
    return item;
  }

  async updateSource(actor: RequestActor, workspaceId: string, id: string, input: SourceInput): Promise<KnowledgeSource> {
    this.validateSourceName(input.name);
    await this.knowledgeScope(actor, workspaceId);
    const previous = await this.source(workspaceId, id);
    const read = await this.requireSourceRead(actor, workspaceId, previous, "derived-read");
    const update = await this.requireProof(actor, workspaceId, "knowledge:update", this.sourceScope(previous));
    const related = await this.requireRelated(actor, workspaceId, input);
    const item: KnowledgeSource = { ...input, id, workspaceId, name: input.name.trim(), syncStatus: previous.type === "confluence" && previous.syncStatus === "syncing" ? "not-synced" : previous.syncStatus,
      lastSyncedAt: previous.lastSyncedAt, lastSuccessfulSyncAt: previous.lastSuccessfulSyncAt,
      currentSnapshotIds: [...previous.currentSnapshotIds],
      createdBy: previous.createdBy, createdAt: previous.createdAt, updatedAt: this.deps.clock.now().toISOString() };
    this.check(await this.deps.transactions.updateSource(previous, item,
      this.event(actor, workspaceId, "knowledge-source:update", "knowledge-source", id), this.combine(update, ...read, ...related), this.deps.clock), "updated");
    return item;
  }

  async previewSource(actor: RequestActor, workspaceId: string, input: SourceInput): Promise<{ simulated: true; items: PreviewItem[]; failures: string[] }> {
    await this.knowledgeScope(actor, workspaceId);
    const related = await this.requireRelated(actor, workspaceId, input);
    if (input.type === "git" && await this.deps.repositorySource?.manages(input.connectorId) ||
        input.type === "confluence" && await this.deps.confluenceSource?.manages(input.connectorId)) {
      throw new PlatformConflictError("Protected snapshots require foreground sync of a saved source.");
    }
    const result = await this.acquire(actor, workspaceId, input);
    const refreshed = await this.requireRelated(actor, workspaceId, input);
    const proof = this.combine(...related, ...result.proofs, ...refreshed);
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || now < proof.evaluatedAt || (proof.validUntil !== null && proof.validUntil <= now)) {
      throw new AuthorisationStateChangedError();
    }
    return { simulated: true, items: result.items, failures: result.failures };
  }

  async listSnapshots(actor: RequestActor, workspaceId: string, id: string): Promise<readonly SourceSnapshot[]> {
    return (await this.listSnapshotsWithValidity(actor, workspaceId, id)).snapshots;
  }

  async listSnapshotsWithValidity(actor: RequestActor, workspaceId: string, id: string): Promise<{
    snapshots: readonly SourceSnapshot[];
    accessRevision: number;
    validUntil: number | null;
  }> {
    await this.knowledgeScope(actor, workspaceId);
    const source = await this.source(workspaceId, id);
    const before = await this.requireSourceRead(actor, workspaceId, source, "derived-read");
    const snapshots = await this.deps.reader.listSnapshots(workspaceId, id);
    const groups = await Promise.all(snapshots.map((snapshot) => this.snapshotScopes(workspaceId, snapshot)));
    const first = await this.visibleSources(actor, workspaceId, groups);
    const second = await this.visibleSources(actor, workspaceId, groups);
    if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
    const after = await this.requireSourceRead(actor, workspaceId, source, "derived-read");
    if (JSON.stringify(await this.deps.reader.findSource(workspaceId, id)) !== JSON.stringify(source)) {
      throw new PlatformConflictError("Source changed; retry");
    }
    const proof = this.combine(...before, ...after);
    if (proof.revision !== second.revision) throw new AuthorisationStateChangedError();
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || now < proof.evaluatedAt || (proof.validUntil !== null && proof.validUntil <= now)) {
      throw new AuthorisationStateChangedError();
    }
    const authorisedIndexes = snapshots.flatMap((_snapshot, index) =>
      first.allowed[index] && second.allowed[index] &&
      (second.deadlines[index] === null || (second.deadlines[index] ?? 0) > now) ? [index] : []);
    const authorised = authorisedIndexes.map((index) => snapshots[index]!);
    const deadlines = [
      proof.validUntil,
      ...authorisedIndexes.flatMap((index) => [first.deadlines[index] ?? null, second.deadlines[index] ?? null])
    ].filter((value): value is number => value !== null);
    return {
      snapshots: authorised,
      accessRevision: proof.revision,
      validUntil: deadlines.length ? Math.min(...deadlines) : null
    };
  }

  async requireIngestionAccess(actor: RequestActor, workspaceId: string, sourceId: string, origin: KnowledgeSource,
    snapshotIds: readonly string[], write: boolean) {
    await this.knowledgeScope(actor, workspaceId);
    const source = await this.source(workspaceId, sourceId);
    if (origin.id !== source.id || origin.workspaceId !== workspaceId) throw new PlatformNotFoundError("Ingestion source not found");
    const purpose = write ? "interactive" : "derived-read";
    const proofs = await this.requireSourceRead(actor, workspaceId, source, purpose);
    proofs.push(...await this.requireRelated(actor, workspaceId, origin, source.connectorId === origin.connectorId ? purpose : "derived-read"));
    if (write) proofs.push(await this.requireProof(actor, workspaceId, "knowledge:update", this.sourceScope(source)));
    const all = await this.deps.reader.listSnapshots(workspaceId, sourceId);
    const snapshots = snapshotIds.map((id) => all.find((item) => item.id === id));
    if (snapshots.some((item) => !item)) throw new PlatformNotFoundError("Ingestion snapshot not found");
    const resolved = snapshots.filter((item): item is SourceSnapshot => !!item);
    for (const snapshot of resolved) {
      const scopes = await this.snapshotScopes(workspaceId, snapshot, purpose);
      if (!scopes) throw new PlatformNotFoundError("Ingestion snapshot not found");
      for (const scope of scopes) {
        proofs.push(await this.requireProof(actor, workspaceId,
          scope.resource.type === "connector" ? "connector:read" : "knowledge:read", scope));
      }
    }
    const proof = this.combine(...proofs);
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || now < proof.evaluatedAt || (proof.validUntil !== null && proof.validUntil <= now)) {
      throw new AuthorisationStateChangedError();
    }
    return { source, snapshots: resolved, proof };
  }

  async filterIngestion(actor: RequestActor, workspaceId: string,
    entries: readonly { sourceId: string; origin: KnowledgeSource | null; snapshotIds: readonly string[] }[]): Promise<readonly {
      visible: boolean; validUntil: number | null;
    }[]> {
    await this.knowledgeScope(actor, workspaceId);
    const groups = await Promise.all(entries.map(async (entry) => {
      const current = await this.deps.reader.findSource(workspaceId, entry.sourceId);
      if (!current || !entry.origin || entry.origin.id !== current.id || entry.origin.workspaceId !== workspaceId) return null;
      const related = await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, current);
      const original = await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, entry.origin);
      if (!related || !original) return null;
      const snapshots = await this.deps.reader.listSnapshots(workspaceId, current.id);
      const scopes = await Promise.all(entry.snapshotIds.map(async (id) => {
        const snapshot = snapshots.find((item) => item.id === id);
        return snapshot ? this.snapshotScopes(workspaceId, snapshot) : null;
      }));
      if (scopes.some((scope) => !scope)) return null;
      return [this.sourceScope(current), ...[...related, ...original].map(s => this.purpose(s, "derived-read")), ...scopes.flatMap((scope) => scope ?? [])];
    }));
    const first = await this.visibleSources(actor, workspaceId, groups);
    const second = await this.visibleSources(actor, workspaceId, groups);
    if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now)) throw new AuthorisationStateChangedError();
    return entries.map((_entry, index) => {
      const visible = !!first.allowed[index] && !!second.allowed[index] &&
        (second.deadlines[index] === null || (second.deadlines[index] ?? 0) > now);
      // Propagate the earliest originating grant deadline so provenance expiry can be enforced
      // atomically by downstream authorisation proofs at transaction commit.
      const deadlines = [first.deadlines[index] ?? null, second.deadlines[index] ?? null]
        .filter((value): value is number => value !== null);
      return { visible, validUntil: visible && deadlines.length ? Math.min(...deadlines) : null };
    });
  }

  async currentAccessRevision(actor: RequestActor, workspaceId: string): Promise<number> {
    return this.knowledgeScope(actor, workspaceId);
  }

  async syncSource(actor: RequestActor, workspaceId: string, id: string) {
    await this.knowledgeScope(actor, workspaceId);
    const previous = await this.source(workspaceId, id);
    const connector = previous.connectorId ? await this.connector(workspaceId, previous.connectorId) : null;
    const read = await this.requireSourceRead(actor, workspaceId, previous, connector?.status === "disabled" ? "derived-read" : "interactive");
    const write = await this.requireProof(actor, workspaceId, "knowledge:update", this.sourceScope(previous));
    const existing = await this.deps.reader.listSnapshots(workspaceId, id);
    const now = this.deps.clock.now().toISOString();
    if (connector?.status === "disabled") {
      const job: IngestionJob = { id: this.deps.ids.next("ingestion-job"), workspaceId, sourceId: id,
        snapshotIds: [], status: "failed", currentStage: "failed", attempt: 1, progress: 0,
        error: { code: "CONNECTOR_UNAVAILABLE", message: "The simulated connector is disabled." },
        createdAt: now, startedAt: now, completedAt: now };
      const updated: KnowledgeSource = { ...previous, syncStatus: "failed", lastSyncedAt: now, updatedAt: now };
      this.check(await this.deps.transactions.commitSourceSync({ previous, updated, connector, documents: [], notes: [],
        expectedSnapshotIds: existing.map((item) => item.id), snapshots: [], job,
        audit: this.syncEvent(actor, workspaceId, id, "failure"), proof: this.combine(write, ...read) }, this.deps.clock), "updated");
      return { outcome: "failed" as const, source: updated, snapshots: [], job };
    }
    const provider = this.deps.repositorySource;
    const repositoryAcquisition = previous.type === "git" && provider && await provider.manages(previous.connectorId)
      ? await provider.snapshot(previous) : undefined;
    const confluence = this.deps.confluenceSource;
    const confluenceAcquisition = previous.type === "confluence" && confluence && await confluence.manages(previous.connectorId)
      ? await confluence.snapshot(previous) : undefined;
    const protectedAcquisition = repositoryAcquisition ?? confluenceAcquisition;
    const acquired = protectedAcquisition
      ? { ...protectedAcquisition,documents: [],notes: [],proofs: await this.requireSourceRead(actor,workspaceId,previous) }
      : await this.acquire(actor, workspaceId, previous);
    const snapshots: SourceSnapshot[] = [];
    const currentSnapshots: SourceSnapshot[] = [];
    for (const item of acquired.items) {
      const last = reusableSourceSnapshot(existing,item);
      if (last) {
        currentSnapshots.push(last);
        continue;
      }
      const snapshotId = repositoryAcquisition ? await githubSourceSnapshotId(id,repositoryAcquisition.acquisitionId,item.externalResourceId)
        : confluenceAcquisition ? await confluenceSourceSnapshotId(id,confluenceAcquisition.acquisitionId,item.externalResourceId)
          : this.deps.ids.next("snapshot");
      const snapshot = { ...item, id: snapshotId, workspaceId, sourceId: id, capturedAt: now };
      snapshots.push(snapshot);
      currentSnapshots.push(snapshot);
    }
    const snapshotIds = currentSnapshots.map(snapshot => snapshot.id);
    const planned = confluenceAcquisition
      ? confluenceSourceSyncOutcome(previous,[...confluenceAcquisition.priorSnapshotIds,...snapshotIds],confluenceAcquisition,now)
      : sourceSyncOutcome(previous,snapshotIds,snapshots.length,acquired.failures,now);
    const { updated,outcome } = planned;
    const job = planned.job && { id: this.deps.ids.next("ingestion-job"),...planned.job };
    this.check(await this.deps.transactions.commitSourceSync({ previous, updated, connector, documents: acquired.documents,
      notes: acquired.notes, expectedSnapshotIds: existing.map((item) => item.id), snapshots, job,
      ...(repositoryAcquisition && { repositoryAcquisition }), ...(confluenceAcquisition && { confluenceAcquisition }),
      audit: this.syncEvent(actor, workspaceId, id, acquired.failures.length ? "failure" : "success"),
      proof: this.combine(write, ...read, ...acquired.proofs) }, this.deps.clock), "updated");
    return { outcome, source: updated, snapshots, job };
  }

  private async acquire(actor: RequestActor, workspaceId: string, input: SourceInput): Promise<{
    items: PreviewItem[]; failures: string[]; proofs: AuthorisationWriteProof[]; documents: KnowledgeDocument[]; notes: QuickNote[];
  }> {
    const items: PreviewItem[] = [];
    const proofs: AuthorisationWriteProof[] = [];
    const documents: KnowledgeDocument[] = [];
    const notes: QuickNote[] = [];
    const failures: string[] = [];
    if (input.type === "collection") {
      const candidates = (await this.deps.knowledge.listDocuments(workspaceId))
        .filter((document) => document.collectionId === input.configuration.collectionId && document.status !== "archived" &&
          document.currentDraftRevisionId !== null);
      const groups = await Promise.all(candidates.map((document) => this.documentScopes(workspaceId, document)));
      const first = await this.visibleSources(actor, workspaceId, groups);
      const second = await this.visibleSources(actor, workspaceId, groups);
      if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
      for (let index = 0; index < candidates.length; index++) {
        const document = candidates[index]!;
        const scopes = groups[index];
        if (!scopes || !first.allowed[index] || !second.allowed[index]) continue;
        const revisions = await this.deps.knowledge.listRevisions(workspaceId, document.id);
        const revision = revisions.find((item) => item.id === document.currentDraftRevisionId);
        if (!revision) throw new PlatformConflictError("Current document revision is unavailable");
        proofs.push(...await Promise.all(scopes.map((scope) => this.requireProof(actor, workspaceId,
          scope.resource.type === "connector" ? "connector:read" : "knowledge:read", scope))));
        documents.push(document);
        if (document.sourceNote) {
          const note = await this.deps.knowledge.findQuickNote(workspaceId, document.sourceNote.id);
          if (!note) throw new PlatformConflictError("Document source note is unavailable");
          notes.push(note);
        }
        items.push({ externalResourceId: document.id, sourceLocator: `document:${document.id}`,
          externalRevision: revision.id, title: document.title, content: revision.markdown, contentHash: revision.contentHash,
          sourceUpdatedAt: document.updatedAt, metadata: { kind: "document", resourceId: document.id,
            collectionId: document.collectionId, ...(document.sourceNote ? { sourceNoteId: document.sourceNote.id } : {}) } });
      }
    } else if (input.type === "quick-notes") {
      for (const id of input.configuration.noteIds) {
        const note = await this.deps.knowledge.findQuickNote(workspaceId, id);
        if (!note) throw new PlatformNotFoundError("Source selection not found");
        proofs.push(await this.requireProof(actor, workspaceId, "knowledge:read", {
          resource: { id: note.id, workspaceId, type: "quick-note" }
        }));
        notes.push(note);
        items.push({ externalResourceId: note.id, sourceLocator: `note:${note.id}`, externalRevision: String(note.version),
          title: note.title, content: note.content, contentHash: await hash(note.content), sourceUpdatedAt: note.updatedAt,
          metadata: { kind: "quick-note", resourceId: note.id } });
      }
    } else if (input.type === "git") {
      const connector = await this.connector(workspaceId, input.connectorId);
      if (connector.status !== "active") throw new PlatformConflictError("Simulated connector is disabled");
      const managedScope = connector.ownership.type === "organisation"
        ? (await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, input))?.[0]?.connectorResourceId : undefined;
      if (connector.ownership.type === "organisation" && !managedScope) throw new PlatformNotFoundError("Source selection not found");
      const { repository, branch, directory, filePaths, extensions } = input.configuration;
      const fixture = this.deps.fixtureGit?.(connector.id, repository);
      if (fixture && branch !== "main" && branch !== fixture.commitSha) throw new PlatformNotFoundError("Fixture repository ref unavailable");
      const defaults = fixture ? [fixture.path] : ["README.md", "docs/checkout.md"];
      const selected = [...new Set(filePaths.length ? filePaths : defaults)].filter((path) =>
        (!directory || path === directory || path.startsWith(`${directory.replace(/\/$/, "")}/`)) &&
        (!extensions.length || extensions.some((extension) => path.endsWith(extension))));
      for (const path of selected) {
        if (!defaults.includes(path)) {
          failures.push(`Synthetic file unavailable: ${path}`.slice(0, 1000));
          continue;
        }
        const externalResourceId = await hash(JSON.stringify({ repository, branch, path }));
        const content = fixture?.content ?? "# Synthetic Git content\n\nCheckout publishes order events to SQS. The reason for asynchronous processing is not documented.\n";
        items.push({ externalResourceId, sourceLocator: `simulated:git:${externalResourceId}`, externalRevision: fixture?.commitSha ?? "fixture-1",
          title: path, content, contentHash: await hash(content), sourceUpdatedAt: null,
          metadata: { kind: "connector", resourceId: connector.id, filePath: path, providerResourceId: repository, credentialVersion: "1",
            ...(managedScope ? { managedResourceId: managedScope, providerResourceId: repository } : {}) } });
      }
    } else {
      const connector = await this.connector(workspaceId, input.connectorId);
      if (connector.status !== "active") throw new PlatformConflictError("Simulated connector is disabled");
      const managedScope = connector.ownership.type === "organisation"
        ? (await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, input))?.[0]?.connectorResourceId : undefined;
      if (connector.ownership.type === "organisation" && !managedScope) throw new PlatformNotFoundError("Source selection not found");
      const managedSelection = sourceProviderResource(input, connector.ownership.type === "workspace");
      const selection = JSON.stringify({ type: input.type, configuration: input.configuration });
      const externalResourceId = managedSelection?.kind === "page" || managedSelection?.kind === "page-tree"
        ? managedSelection.providerResourceId : await hash(selection);
      const content = input.type === "confluence" && input.configuration.pageId
        ? `# Synthetic Confluence ${input.configuration.includeChildren ? "page tree" : "page"}\n\nCheckout publishes order events to SQS. The reason for asynchronous processing is not documented.\n`
        : `# Synthetic ${input.type} content\n\nCheckout publishes order events to SQS. The reason for asynchronous processing is not documented.\n`;
      items.push({ externalResourceId, sourceLocator: `simulated:${input.type}:${externalResourceId}`, externalRevision: "fixture-1",
        title: input.name, content, contentHash: await hash(content), sourceUpdatedAt: null,
        metadata: { kind: "connector", resourceId: connector.id, credentialVersion: "1",
          ...(managedSelection && { providerResourceId: managedSelection.providerResourceId }),
          ...(managedScope && managedSelection ? { managedResourceId: managedScope, providerResourceId: managedSelection.providerResourceId } : {}) } });
    }
    return { items, failures, proofs, documents, notes };
  }

  private async documentScopes(workspaceId: string, document: KnowledgeDocument, ancestors: readonly string[] = [],
    budget = { remaining: 1000 }): Promise<ResourceScope[] | null> {
    if (ancestors.includes(document.id) || ancestors.length >= 32 || --budget.remaining < 0) return null;
    const collection = await this.deps.knowledge.findCollection(workspaceId, document.collectionId);
    if (!collection || collection.organisationId !== document.organisationId) return null;
    const note = document.sourceNote && await this.deps.knowledge.findQuickNote(workspaceId, document.sourceNote.id);
    if (document.sourceNote && !note) return null;
    const scopes: ResourceScope[] = [{
      resource: { id: document.id, workspaceId, type: "knowledge-document" },
      parentResource: { id: collection.id, workspaceId, type: "knowledge-collection" },
      ...(note ? { sourceResource: { id: note.id, workspaceId, type: "quick-note" as const } } : {})
    }];
    if (!document.refinerySource) return scopes;
    const ref = document.refinerySource;
    const session = await this.deps.refinery.find(workspaceId, ref.sessionId);
    if (!session || session.session.status !== "completed") return null;
    const job = await this.deps.ingestion.findJob(workspaceId, session.ingestionJobId);
    if (!job || job.status !== "completed" || job.sourceId !== ref.sourceId) return null;
    const current = await this.deps.reader.findSource(workspaceId, ref.sourceId);
    const origin = await this.deps.ingestion.findJobSource(workspaceId, job.id);
    if (!current || !origin || current.id !== origin.id || origin.workspaceId !== workspaceId) return null;
    scopes.push(this.sourceScope(current));
    for (const source of [current, origin]) {
      const related = await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, source);
      if (!related) return null;
      scopes.push(...related.map(scope => this.purpose(scope, "derived-read")));
    }
    const snapshots = await this.deps.reader.listSnapshots(workspaceId, ref.sourceId);
    for (const id of job.snapshotIds) {
      const snapshot = snapshots.find(s => s.id === id);
      const related = snapshot && await this.snapshotScopes(workspaceId, snapshot, "derived-read", [...ancestors, document.id], budget);
      if (!related) return null;
      scopes.push(...related);
    }
    return scopes;
  }

  private async snapshotScopes(workspaceId: string, snapshot: SourceSnapshot, purpose: "interactive" | "derived-read" = "derived-read",
    ancestors: readonly string[] = [], budget = { remaining: 1000 }): Promise<ResourceScope[] | null> {
    const { kind, resourceId, collectionId, sourceNoteId, managedResourceId } = snapshot.metadata;
    if (!resourceId) return null;
    if (kind === "connector") {
      const connector = await this.deps.reader.findConnector(workspaceId, resourceId);
      if (!connector || !snapshot.metadata.providerResourceId || (connector.ownership.type === "organisation" && !managedResourceId)) return null;
      return [{ ...this.connectorScope(connector, workspaceId), independentConnectorUse: connector.ownership.type === "workspace",
        connectorMustBeActive: true, connectorUse: { purpose, capability: "read", region: null,
          providerResourceId: snapshot.metadata.providerResourceId, credentialVersion: Number(snapshot.metadata.credentialVersion ?? 1) }, ...(managedResourceId ? { connectorResourceId: managedResourceId } : {}) }];
    }
    if (kind === "quick-note") {
      const note = await this.deps.knowledge.findQuickNote(workspaceId, resourceId);
      return note ? [{ resource: { id: note.id, workspaceId, type: "quick-note" } }] : null;
    }
    if (kind === "document") {
      const document = await this.deps.knowledge.findDocument(workspaceId, resourceId);
      if (!document || document.collectionId !== collectionId || (document.sourceNote?.id ?? undefined) !== sourceNoteId) return null;
      return this.documentScopes(workspaceId, document, ancestors, budget);
    }
    return null;
  }

  private syncEvent(actor: RequestActor, workspaceId: string, resourceId: string, outcome: "success" | "failure") {
    return this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      action: "knowledge-source:sync", resourceType: "knowledge-source", resourceId, outcome, requestId: actor.requestId });
  }

  private async knowledgeScope(actor: RequestActor, workspaceId: string) {
    return this.deps.authorisation.requireResourceScope({ ...actor, workspaceId, action: "knowledge:read" });
  }
  private async connector(workspaceId: string, id: string): Promise<Connector> {
    const item = await this.deps.reader.findConnector(workspaceId, id);
    if (!item) throw new PlatformNotFoundError("Connector not found");
    return item;
  }
  private async source(workspaceId: string, id: string): Promise<KnowledgeSource> {
    const item = await this.deps.reader.findSource(workspaceId, id);
    if (!item) throw new PlatformNotFoundError("Source not found");
    return item;
  }
  private connectorScope(item: Connector, workspaceId: string): ResourceScope {
    return { resource: { id: item.id, workspaceId, type: "connector" } };
  }
  private sourceScope(item: KnowledgeSource): ResourceScope {
    return { resource: { id: item.id, workspaceId: item.workspaceId, type: "knowledge-source" } };
  }
  private purpose(scope: ResourceScope, purpose: "interactive" | "derived-read") {
    return scope.connectorUse ? { ...scope, connectorUse: { ...scope.connectorUse, purpose } } : scope;
  }
  private async requireRelated(actor: RequestActor, workspaceId: string, input: SourceSelection, purpose: "interactive" | "derived-read" = "interactive"): Promise<AuthorisationWriteProof[]> {
    const scopes = await sourceRelatedScopes(this.deps.knowledge, this.deps.reader, workspaceId, input);
    if (!scopes) {
      if (input.connectorId) await this.deps.audit.record({ organisationId: actor.organisationId, workspaceId,
        actorId: actor.principalId, action: "permission:deny", resourceType: "permission", resourceId: input.connectorId,
        outcome: "denied", requestId: actor.requestId, metadata: { permission: "connector:read", reasonCode: "CONNECTOR_SCOPE_DENIED" } });
      throw new PlatformNotFoundError("Source selection not found");
    }
    return Promise.all(scopes.map((scope) => this.requireProof(actor, workspaceId,
      scope.resource.type === "connector" ? "connector:read" : "knowledge:read", this.purpose(scope, purpose))));
  }
  private async requireSourceRead(actor: RequestActor, workspaceId: string, source: KnowledgeSource, purpose: "interactive" | "derived-read" = "interactive"): Promise<AuthorisationWriteProof[]> {
    const own = await this.requireProof(actor, workspaceId, "knowledge:read", this.sourceScope(source));
    return [own, ...await this.requireRelated(actor, workspaceId, source, purpose)];
  }
  private requireProof(actor: RequestActor, workspaceId: string, action: Permission, scope: ResourceScope) {
    return this.deps.authorisation.requireForWrite({ ...actor, workspaceId, action, ...scope });
  }
  private async filter(actor: RequestActor, workspaceId: string, scopes: readonly ResourceScope[][], action: Permission) {
    const request = { ...actor, workspaceId, action };
    const flattened = scopes.flat();
    const first = await this.deps.authorisation.evaluateResources(request, flattened);
    const second = await this.deps.authorisation.evaluateResources(request, flattened);
    if (first.revision !== second.revision) throw new AuthorisationStateChangedError();
    return { revision: second.revision,
      allowed: flattened.map((_scope, index) => !!first.decisions[index]?.allowed && !!second.decisions[index]?.allowed) };
  }
  private async visibleSources(actor: RequestActor, workspaceId: string, groups: readonly (ResourceScope[] | null)[]) {
    const base = await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "knowledge:read" });
    const decisions = await Promise.all(groups.map(async (group) => {
      if (!group) return null;
      const results = await Promise.all(group.map((scope) => this.deps.authorisation.evaluateWithValidity({
        ...actor, workspaceId, action: scope.resource.type === "connector" ? "connector:read" : "knowledge:read", ...scope
      })));
      if (results.some((result) => result.revision !== base.revision)) throw new AuthorisationStateChangedError();
      return results;
    }));
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || now < base.evaluatedAt ||
        decisions.some((group) => group?.some((result) => now < result.evaluatedAt))) throw new AuthorisationStateChangedError();
    const allowed = decisions.map((group) => !!group && group.every((result) => result.decision.allowed &&
      (result.validUntil === null || result.validUntil > now)));
    const deadlines = decisions.map((group) => {
      const values = group?.map((result) => result.validUntil).filter((value): value is number => value !== null) ?? [];
      return values.length ? Math.min(...values) : null;
    });
    return { revision: base.revision, allowed, deadlines };
  }
  private combine(...proofs: AuthorisationWriteProof[]): AuthorisationWriteProof {
    const [first, ...rest] = proofs;
    if (!first || rest.some((proof) => proof.revision !== first.revision)) throw new AuthorisationStateChangedError();
    const deadlines = proofs.map((proof) => proof.validUntil).filter((value): value is number => value !== null);
    return { revision: first.revision, evaluatedAt: Math.max(...proofs.map((proof) => proof.evaluatedAt)),
      validUntil: deadlines.length ? Math.min(...deadlines) : null };
  }
  private publicConnector(item: Connector, workspaceId: string, resources: readonly ConnectorResource[], policyBlocked = false): PublicConnector {
    const { credentialReference: _reference, ...result } = item;
    return { ...result, workspaceId, resources: [...resources], status: policyBlocked ? "policy-blocked" : item.status };
  }
  private validateConnector(input: ConnectorInput) {
    if (!input.name.trim() || input.name.trim().length > 200 || input.configuration.accountLabel.length > 200) {
      throw new PlatformInvalidInputError("Invalid connector");
    }
  }
  private validateSourceName(name: string) {
    if (!name.trim() || name.trim().length > 200) throw new PlatformInvalidInputError("Invalid source name");
  }
  private check(result: PlatformWriteResult, expected: "created" | "updated") {
    if (result === expected) return;
    if (result === "not_found") throw new PlatformNotFoundError("Resource not found");
    throw new PlatformConflictError("Resource or access changed; retry");
  }
  private event(actor: RequestActor, workspaceId: string, action: AuditInput["action"],
    resourceType: "connector" | "knowledge-source", resourceId: string) {
    return this.deps.audit.createEvent({ organisationId: actor.organisationId, workspaceId, actorId: actor.principalId,
      action, resourceType, resourceId, outcome: "success", requestId: actor.requestId });
  }
}
