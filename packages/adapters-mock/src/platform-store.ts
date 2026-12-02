import {
  ConnectorAccessModes, managedSourceResource, OrganisationRoles, PublicationPolicies, ResourcePermissionMap, UserStatuses, WorkspaceRoles, WorkspaceTypes,
  type Agent, type AuditEvent, type Connector, type ConnectorInstallation, type ConnectorResource, type ConnectorWorkspaceShare, type DocumentRevision, type IngestionJob, type IngestionOutput, type KnowledgeCollection, type KnowledgeDocument, type KnowledgeSource, type QuickNote, type SourceSnapshot, type Organisation, type ResourceGrant, type User, type Workspace,
  type WorkspaceMembership, type WorkspaceRole, type RefineryRecord, type PublicationPolicy, type Publication, type PublicationReview,
  type KnowledgeChunk, type EvaluationDataset, type EvaluationRun
} from "@agentcontext/domain";
import type {
  AccessRevision, AccountRecord, AgentReader, AgentTransactions, MembershipRepository, OrganisationRepository, PlatformTransactions, PlatformWriteResult,
  AuthorisationWriteProof, AwsWriteFailure, Clock, DurableIdentityRepository, DurableIdentityState, IngestionDirectory, IngestionTransactions, KnowledgeReader, KnowledgeTransactions, ResourceGrantRepository, SourceDirectory, SourceSyncCommit, SourceTransactions, UserTransactions, WorkspaceDirectory, RefineryDirectory, RefineryTransactions, PublicationDirectory, PublicationTransactions, PublicationCommit, RetrievalDirectory,
  EvaluationDirectory, EvaluationTransactions
} from "@agentcontext/ports";
import { permitsCredential, defaultConnectorRestrictions, activeConnectorShare, matchesConnectorOwner } from "@agentcontext/domain";
import { personalSourceInventory } from "./knowledge-entitlements";
import { InMemoryIdentityStore } from "./identity-store";
import { validateAccount } from "./accounts";

function copyEvent(event: AuditEvent): AuditEvent {
  return { ...event, metadata: { ...event.metadata } };
}

async function validateRevisionHash(revision: DocumentRevision): Promise<void> {
  if (revision.markdown.length > 500000) throw new Error("Knowledge revision is too large");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(revision.markdown));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== revision.contentHash) throw new Error("Knowledge revision content hash does not match");
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function createChunks(document: KnowledgeDocument, revision: DocumentRevision, publication: Publication): Promise<KnowledgeChunk[]> {
  const blocks = revision.markdown.split(/\n{2,}/u).map((text) => text.trim()).filter(Boolean).slice(0, 1000);
  if (blocks.length === 0) blocks.push(document.title);
  const chunks: KnowledgeChunk[] = [];
  let headingPath: string[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    const heading = block.match(/^#{1,6}\s+(.+)$/mu);
    if (heading) {
      headingPath = [heading[1]!.trim()];
    }
    const content = block.slice(0, 500000);
    chunks.push({ id: `chunk-${publication.id}-${index + 1}`, workspaceId: document.workspaceId,
      collectionId: document.collectionId, documentId: document.id, revisionId: revision.id,
      publicationId: publication.id, content, headingPath: [...headingPath], ordinal: index,
      contentHash: await sha256(content), metadata: { title: document.title, publicationId: publication.id },
      provenance: revision.provenance.map((entry) => ({ ...entry })),
      embeddingReference: null, indexVersion: "simulated-v1" });
  }
  return chunks;
}

import type { MigrationUndo } from "@agentcontext/ports";
import { writeMigrationEntry } from "./migration-writes";

export class InMemoryPlatformStore extends InMemoryIdentityStore implements PlatformTransactions, AgentTransactions, UserTransactions, KnowledgeTransactions, SourceTransactions, IngestionTransactions, RefineryTransactions, PublicationTransactions, EvaluationTransactions {
  private readonly personalInventory = new Map<string, ConnectorResource[]>();
  private readonly credentialExpiry = new Map<string, number>();
  private indexingFailureAfter: number | null = null;
  private migrationDependencies: (ws: string) => boolean = () => false;
  registerMigrationDependencies(check: (ws: string) => boolean) { this.migrationDependencies = check; }
  observeAuthorityChanges(check: () => void) { this.state.observeAuthorityChange = check; }

  /** Synchronous facts for checking authority again at an in-memory mutation boundary. */
  workspaceAuthority(organisationId: string, ws: string, userId: string) {
    const user = this.state.accounts.get(userId)?.user, organisation = this.state.organisations.get(organisationId);
    const workspace = this.state.workspaces.get(ws);
    if (!user || !organisation || !workspace) return null;
    const membership = [...this.state.memberships.values()].find(m => m.workspaceId === ws && m.userId === userId) ?? null;
    const grants = [...this.state.grants.values()].filter(g => g.workspaceId === ws);
    return structuredClone({ user, organisation, workspace, membership, grants });
  }


  migrationInventory(ws: string) {
    const shares = [...this.state.connectorShares.values()].filter(s => s.workspaceId === ws && s.status === "active");
    const connectors = [...this.state.connectors.values()].filter(c => (c.workspaceId === ws && c.status === "active") || shares.some(s => s.connectorId === c.id));
    const sources = [...this.state.sources.values()].filter(s => s.workspaceId === ws && s.connectorId !== null);
    return structuredClone({ shares, connectors, sources });
  }
  knowledgeWorkActive(ws: string) {
    return [...this.state.ingestionJobs.values()].some(j => j.workspaceId === ws && (j.status === "queued" || j.status === "running")) ||
      [...this.state.refineries.values()].some(r => r.session.workspaceId === ws && r.session.status !== "completed" && r.session.status !== "cancelled");
  }
  activateKnowledgeMigration(writes: import("@agentcontext/domain").KnowledgeMigrationWrites, lifetime: number, register: MigrationUndo) {
    for (const c of writes.connectors) {
      writeMigrationEntry(register,this.state.connectors,c.id,c);
      if (c.workspaceId) {
        if (!this.state.policyRestrictedConnectors.has(c.id)) register(() => { this.state.policyRestrictedConnectors.delete(c.id); });
        this.state.policyRestrictedConnectors.add(c.id);
        if (c.status === "active") {
          writeMigrationEntry(register,this.personalInventory,c.id,writes.resources.filter(r => r.connectorId === c.id));
          writeMigrationEntry(register,this.credentialExpiry,c.id,Date.parse(c.createdAt) + lifetime);
        }
      }
    }
    for (const i of writes.installations) writeMigrationEntry(register,this.state.connectorInstallations,i.id,i);
    for (const r of writes.resources) writeMigrationEntry(register,this.state.connectorResources,r.id,r);
    for (const s of writes.shares) writeMigrationEntry(register,this.state.connectorShares,s.id,s);
    for (const s of writes.sources) writeMigrationEntry(register,this.state.sources,s.id,s);
  }
  commitModeMigration(workspace: Workspace, event: AuditEvent, current: () => boolean, activate: (register: MigrationUndo) => void) {
    const next = structuredClone(workspace), audit = copyEvent(event);
    return this.state.write(() => {
      const old = this.state.workspaces.get(next.id);
      if (!old || old.status !== "active" || old.connectorAccessMode === next.connectorAccessMode) return false;
      this.validateAudit(audit, old);
      if (!current()) return false;
      const rollback: Array<() => void> = [];
      const register: MigrationUndo = undo => { rollback.push(undo); };
      try {
        activate(register);
        writeMigrationEntry(register,this.state.workspaces,next.id,next);
        writeMigrationEntry(register,this.state.auditEvents,audit.id,audit);
        this.state.accessRevision++;
        return true;
      } catch (error) {
        for (const undo of rollback.reverse()) undo();
        throw error;
      }
    });
  }

  constructor(durable?: { repository: DurableIdentityRepository; snapshot: DurableIdentityState },
    private readonly agentConnectorVisible?: (workspace: Workspace, id: string) => boolean,
    private readonly observedTime?: () => number,
    private readonly failIndexing?: () => boolean) {
    super();
    this.state.durable = durable ?? null;
  }

  injectIndexingFailureAfter(successfulAttempts: number): void {
    if (!Number.isSafeInteger(successfulAttempts) || successfulAttempts < 0) throw new RangeError("Invalid indexing failure schedule");
    this.indexingFailureAfter = successfulAttempts;
  }
  readonly access: AccessRevision = { current: async () => this.state.accessRevision };
  permitsJiraObservation(orgId: string) {
    const org = this.state.organisations.get(orgId);
    return !!org && permitsCredential(org.connectorPolicy, "jira", "atlassian-integration", false);
  }
  readonly organisations: OrganisationRepository = {
    findById: async (id) => {
      const item = this.state.organisations.get(id);
      return item ? structuredClone(item) : null;
    }
  };

  readonly workspaces: WorkspaceDirectory = {
    findById: async (id) => {
      const item = this.state.workspaces.get(id);
      return item ? { ...item } : null;
    },
    listByOrganisation: async (organisationId) => [...this.state.workspaces.values()]
      .filter((item) => item.organisationId === organisationId).map((item) => ({ ...item }))
  };

  readonly memberships: MembershipRepository = {
    findByWorkspaceAndUser: async (workspaceId, userId) => {
      const item = [...this.state.memberships.values()].find((member) => member.workspaceId === workspaceId && member.userId === userId);
      return item ? { ...item } : null;
    },
    listByWorkspace: async (workspaceId) => [...this.state.memberships.values()]
      .filter((item) => item.workspaceId === workspaceId && item.status === "active").map((item) => ({ ...item }))
  };

  readonly grants: ResourceGrantRepository = {
    listByWorkspace: async (workspaceId) => [...this.state.grants.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => ({ ...item, actions: [...item.actions] }))
  };

  readonly agents: AgentReader = {
    listByWorkspace: async (workspaceId) => [...this.state.agents.values()]
      .filter((agent) => agent.workspaceId === workspaceId).map((agent) => ({ ...agent }))
  };

  readonly knowledge: KnowledgeReader = {
    findCollection: async (workspaceId, id) => {
      const item = this.state.collections.get(id);
      return item?.workspaceId === workspaceId ? { ...item, tags: [...item.tags] } : null;
    },
    findDocument: async (workspaceId, id) => {
      const item = this.state.documents.get(id);
      return item?.workspaceId === workspaceId ? { ...item, tags: [...item.tags] } : null;
    },
    findQuickNote: async (workspaceId, id) => {
      const item = this.state.quickNotes.get(id);
      return item?.workspaceId === workspaceId ? structuredClone(item) : null;
    },
    listCollections: async (workspaceId) => [...this.state.collections.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => ({ ...item, tags: [...item.tags] })),
    listDocuments: async (workspaceId) => [...this.state.documents.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => ({ ...item, tags: [...item.tags] })),
    listQuickNotes: async (workspaceId) => [...this.state.quickNotes.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => structuredClone(item)),
    listRevisions: async (workspaceId, documentId) => [...this.state.revisions.values()]
      .filter((item) => item.workspaceId === workspaceId && item.documentId === documentId)
      .map((item) => ({ ...item, provenance: item.provenance.map((entry) => ({ ...entry })) }))
  };

  readonly publication: PublicationDirectory = {
    listReviews: async (workspaceId) => [...this.state.publicationReviews.values()]
      .filter((review) => review.workspaceId === workspaceId).map((review) => structuredClone(review)),
    findReview: async (workspaceId, id) => {
      const review = this.state.publicationReviews.get(id);
      return review?.workspaceId === workspaceId ? structuredClone(review) : null;
    },
    listPublications: async (workspaceId, documentId) => [...this.state.publications.values()]
      .filter((publication) => publication.workspaceId === workspaceId && publication.documentId === documentId)
      .map((publication) => ({ ...publication })),
    listAllPublications: async (workspaceId) => [...this.state.publications.values()]
      .filter((publication) => publication.workspaceId === workspaceId).map((publication) => ({ ...publication }))
  };

  readonly retrieval: RetrievalDirectory = {
    listChunks: async (workspaceId) => [...this.state.chunks.values()]
      .filter((chunk) => chunk.workspaceId === workspaceId)
      .map((chunk) => ({ ...chunk, headingPath: [...chunk.headingPath],
        metadata: { ...chunk.metadata }, provenance: chunk.provenance.map((entry) => ({ ...entry })) }))
  };

  readonly evaluation: EvaluationDirectory = {
    listDatasets: async (workspaceId) => [...this.state.evaluationDatasets.values()]
      .map((versions) => versions[versions.length - 1])
      .filter((dataset): dataset is EvaluationDataset => dataset?.workspaceId === workspaceId)
      .map((dataset) => structuredClone(dataset)),
    listDatasetVersions: async (workspaceId, datasetId) => (this.state.evaluationDatasets.get(datasetId) ?? [])
      .filter((dataset) => dataset.workspaceId === workspaceId).map((dataset) => structuredClone(dataset)),
    findDataset: async (workspaceId, datasetId, version) => {
      const versions = this.state.evaluationDatasets.get(datasetId) ?? [];
      const dataset = version === undefined ? versions[versions.length - 1] : versions.find((item) => item.version === version);
      return dataset?.workspaceId === workspaceId ? structuredClone(dataset) : null;
    },
    listRuns: async (workspaceId) => [...this.state.evaluationRuns.values()]
      .filter((run) => run.workspaceId === workspaceId).map((run) => structuredClone(run))
  };

  async createEvaluationDataset(dataset: EvaluationDataset, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ dataset, audit, proof });
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(data.dataset.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge") return "conflict";
      const name = data.dataset.name;
      if (!data.dataset.id || data.dataset.id.length > 128 || data.dataset.version !== 1 ||
          !name || name !== name.trim() || name.length > 200 || data.dataset.description.length > 1000 ||
          data.dataset.cases.length === 0 || data.dataset.cases.length > 1000 ||
          new Set(data.dataset.cases.map((item) => item.id)).size !== data.dataset.cases.length ||
          data.dataset.cases.some((item) => !item.id || !item.query.trim() || !item.principalId) ||
          !data.dataset.createdBy || !Number.isFinite(Date.parse(data.dataset.createdAt))) {
        throw new Error("Invalid evaluation dataset");
      }
      const nameTaken = [...this.state.evaluationDatasets.values()].some((versions) => {
        const latest = versions[versions.length - 1];
        return latest !== undefined && latest.workspaceId === workspace.id &&
          latest.name.toLowerCase() === name.toLowerCase();
      });
      if (this.state.evaluationDatasets.has(data.dataset.id) || nameTaken) return "conflict";
      this.validateAudit(data.audit, workspace);
      if (data.audit.action !== "evaluation:dataset:create" || data.audit.resourceType !== "evaluation-dataset" ||
          data.audit.resourceId !== data.dataset.id || data.audit.outcome !== "success") {
        throw new Error("Invalid evaluation dataset audit");
      }
      this.state.evaluationDatasets.set(data.dataset.id, [data.dataset]);
      this.state.auditEvents.set(data.audit.id, data.audit);
      return "created";
    });
  }

  async updateEvaluationDataset(previous: EvaluationDataset, updated: EvaluationDataset, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, updated, audit, proof });
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(data.updated.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge" || data.previous.workspaceId !== workspace.id ||
          data.updated.workspaceId !== workspace.id) return "conflict";
      const versions = this.state.evaluationDatasets.get(data.previous.id);
      const latest = versions?.[versions.length - 1];
      if (!versions || !latest || JSON.stringify(latest) !== JSON.stringify(data.previous) ||
          data.updated.id !== data.previous.id || data.updated.version !== data.previous.version + 1) return "conflict";
      const name = data.updated.name;
      if (!name || name !== name.trim() || name.length > 200 || data.updated.description.length > 1000 ||
          data.updated.cases.length === 0 || data.updated.cases.length > 1000 ||
          new Set(data.updated.cases.map((item) => item.id)).size !== data.updated.cases.length ||
          data.updated.cases.some((item) => !item.id || !item.query.trim() || !item.principalId) ||
          !data.updated.createdBy || !Number.isFinite(Date.parse(data.updated.createdAt))) {
        throw new Error("Invalid evaluation dataset version");
      }
      const nameTaken = [...this.state.evaluationDatasets.entries()].some(([id, entries]) => {
        const current = entries[entries.length - 1];
        return id !== data.updated.id && current !== undefined && current.workspaceId === workspace.id &&
          current.name.toLowerCase() === name.toLowerCase();
      });
      if (nameTaken) return "conflict";
      this.validateAudit(data.audit, workspace);
      if (data.audit.action !== "evaluation:dataset:update" || data.audit.resourceType !== "evaluation-dataset" ||
          data.audit.resourceId !== data.updated.id || data.audit.outcome !== "success" ||
          data.audit.metadata.datasetId !== data.updated.id ||
          data.audit.metadata.datasetVersion !== data.updated.version) {
        throw new Error("Invalid evaluation dataset update audit");
      }
      versions.push(data.updated);
      this.state.auditEvents.set(data.audit.id, data.audit);
      return "updated";
    });
  }

  async recordEvaluationRun(run: EvaluationRun, dataset: EvaluationDataset, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ run, dataset, audit, proof });
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(data.run.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      const datasetVersion = (this.state.evaluationDatasets.get(data.dataset.id) ?? [])
        .find((item) => item.version === data.dataset.version);
      if (workspace.type !== "knowledge" || JSON.stringify(datasetVersion) !== JSON.stringify(data.dataset) ||
          this.state.evaluationRuns.has(data.run.id)) return "conflict";
      const metrics = data.run.results.flatMap((result) => Object.values(result.metrics))
        .concat(data.run.aggregateMetrics ? Object.values(data.run.aggregateMetrics) : []);
      if (!data.run.id || data.run.id.length > 128 || data.run.datasetId !== data.dataset.id ||
          data.run.datasetVersion !== data.dataset.version || data.run.status !== "completed" ||
          data.run.workspaceId !== data.dataset.workspaceId ||
          JSON.stringify(data.run.results.map((result) => result.caseId)) !==
            JSON.stringify(data.dataset.cases.map((item) => item.id)) ||
          metrics.some((value) => value !== null && (!Number.isFinite(value) || value < 0 || value > 1)) ||
          (data.run.results.length > 0) !== (data.run.aggregateMetrics !== null) ||
          !Number.isFinite(Date.parse(data.run.createdAt)) || data.run.completedAt === null ||
          !Number.isFinite(Date.parse(data.run.completedAt)) ||
          Date.parse(data.run.completedAt) < Date.parse(data.run.createdAt)) {
        throw new Error("Invalid evaluation run");
      }
      this.validateAudit(data.audit, workspace);
      if (data.audit.action !== "evaluation:run" || data.audit.resourceType !== "evaluation-run" ||
          data.audit.resourceId !== data.run.id || data.audit.outcome !== "success" ||
          data.audit.metadata.datasetId !== data.dataset.id || data.audit.metadata.datasetVersion !== data.dataset.version) {
        throw new Error("Invalid evaluation run audit");
      }
      this.state.evaluationRuns.set(data.run.id, data.run);
      this.state.auditEvents.set(data.audit.id, data.audit);
      return "created";
    });
  }

  readonly sources: SourceDirectory = {
    findConnector: async (workspaceId, id) => {
      const item = this.state.connectors.get(id);
      return item && this.connectorVisible(workspaceId, item) ? structuredClone(item) : null;
    },
    listConnectors: async (workspaceId) => [...this.state.connectors.values()]
      .filter((item) => this.connectorVisible(workspaceId, item)).map((item) => structuredClone(item)),
    listOrganisationConnectors: async (organisationId) => [...this.state.connectors.values()]
      .filter((item) => item.ownership.type === "organisation" && item.ownership.organisationId === organisationId)
      .map((item) => structuredClone(item)),
    findConnectorInstallation: async (connectorId) => {
      const item = [...this.state.connectorInstallations.values()].find((installation) => installation.connectorId === connectorId);
      return item ? structuredClone(item) : null;
    },
    listConnectorResources: async (connectorId) => {
      const c = this.state.connectors.get(connectorId);
      return c?.ownership.type === "workspace" ? structuredClone(this.personalInventory.get(c.id) ?? []) : [...this.state.connectorResources.values()]
        .filter(row => row.connectorId === connectorId).map(row => structuredClone(row));
    },
    listConnectorShares: async (connectorId) => [...this.state.connectorShares.values()]
      .filter((item) => item.connectorId === connectorId).map((item) => structuredClone(item)),
    listSharedResources: async (workspaceId, connectorId) => {
      const connector = this.state.connectors.get(connectorId);
      if (!connector || !this.connectorVisible(workspaceId, connector) || connector.ownership.type !== "organisation") return [];
      const share = [...this.state.connectorShares.values()].find((item) =>
        item.connectorId === connectorId && item.workspaceId === workspaceId && item.status === "active");
      if (!share || !share.capabilities.includes("read")) return [];
      return [...this.state.connectorResources.values()].filter((item) =>
        item.connectorId === connectorId && share.resourceIds.includes(item.id) && item.capabilities.includes("read"))
        .map((item) => structuredClone(item));
    },
    requiresActiveConnectorForDerivedContent: async (workspaceId, id) =>
      this.state.connectors.get(id)?.ownership.type === "organisation" ||
        (this.state.connectors.get(id)?.workspaceId === workspaceId && this.state.policyRestrictedConnectors.has(id)),
    findSource: async (workspaceId, id) => {
      const item = this.state.sources.get(id);
      return item?.workspaceId === workspaceId ? structuredClone(item) : null;
    },
    listSources: async (workspaceId) => [...this.state.sources.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => structuredClone(item)),
    listSnapshots: async (workspaceId, sourceId) => [...this.state.sourceSnapshots.values()]
      .filter((item) => item.workspaceId === workspaceId && item.sourceId === sourceId).map((item) => structuredClone(item))
  };

  private connectorVisible(workspaceId: string, connector: Connector): boolean {
    const workspace = this.state.workspaces.get(workspaceId);
    if (!workspace || !matchesConnectorOwner(workspace, connector.ownership)) return false;
    if (connector.ownership.type === "workspace") return connector.workspaceId === workspaceId;
    return [...this.state.connectorShares.values()].some(share =>
      activeConnectorShare(share, workspace.organisationId, workspaceId, connector.id));
  }

  readonly ingestion: IngestionDirectory = {
    listJobs: async (workspaceId) => [...this.state.ingestionJobs.values()]
      .filter((job) => job.workspaceId === workspaceId).map((job) => structuredClone(job)),
    findJob: async (workspaceId, id) => {
      const job = this.state.ingestionJobs.get(id);
      return job?.workspaceId === workspaceId ? structuredClone(job) : null;
    },
    findJobSource: async (workspaceId, id) => {
      const source = this.state.ingestionJobSources.get(id);
      return source?.workspaceId === workspaceId ? structuredClone(source) : null;
    },
    findOutput: async (workspaceId, id) => {
      const output = this.state.ingestionOutputs.get(id);
      return output?.workspaceId === workspaceId ? structuredClone(output) : null;
    }
  };

  readonly refinery: RefineryDirectory = {
    list: async (workspaceId) => [...this.state.refineries.values()].filter((item) => item.session.workspaceId === workspaceId)
      .map((item) => structuredClone(item)),
    find: async (workspaceId, id) => {
      const item = this.state.refineries.get(id);
      return item?.session.workspaceId === workspaceId ? structuredClone(item) : null;
    }
  };

  async saveRefinery(previous: RefineryRecord | null, updated: RefineryRecord, job: IngestionJob,
    source: KnowledgeSource, snapshots: readonly SourceSnapshot[], audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, updated, job, source, snapshots, audit, proof });
    return this.state.write(() => {
      const workspace = this.state.workspaces.get(data.updated.session.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge" || !this.matchesRevision(data.proof.revision)) return "stale_authorisation";
      const existing = this.state.refineries.get(data.updated.session.id) ?? null;
      if (JSON.stringify(existing) !== JSON.stringify(data.previous) ||
          JSON.stringify(this.state.ingestionJobs.get(data.job.id)) !== JSON.stringify(data.job) ||
          JSON.stringify(this.state.sources.get(data.source.id)) !== JSON.stringify(data.source) ||
          JSON.stringify(this.state.ingestionOutputs.get(data.job.id)) !== JSON.stringify(data.updated.source) ||
          data.snapshots.some((item) => JSON.stringify(this.state.sourceSnapshots.get(item.id)) !== JSON.stringify(item))) return "conflict";
      if (data.job.status !== "completed" || data.job.workspaceId !== workspace.id ||
          data.updated.ingestionJobId !== data.job.id || data.source.id !== data.job.sourceId ||
          JSON.stringify(data.updated.session.sourceSnapshotIds) !== JSON.stringify(data.job.snapshotIds) ||
          JSON.stringify(data.snapshots.map((item) => item.id)) !== JSON.stringify(data.job.snapshotIds) ||
          (data.previous !== null && (data.previous.session.id !== data.updated.session.id ||
            data.previous.ingestionJobId !== data.updated.ingestionJobId ||
            data.updated.version !== data.previous.version + 1)) ||
          (data.previous === null && data.updated.version !== 1)) throw new Error("Invalid refinery transition");
      this.validateAudit(data.audit, workspace);
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      this.state.refineries.set(data.updated.session.id, data.updated);
      this.state.auditEvents.set(data.audit.id, data.audit);
      return data.previous ? "updated" : "created";
    });
  }

  async convertRefinery(previous: RefineryRecord, updated: RefineryRecord, document: KnowledgeDocument,
    revision: DocumentRevision, audit: readonly AuditEvent[], proof: AuthorisationWriteProof,
    clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, updated, document, revision, audit, proof });
    await validateRevisionHash(data.revision);
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(data.document.workspaceId);
      const storedRefinery = this.state.refineries.get(data.previous.session.id);
      const collection = this.state.collections.get(data.document.collectionId);
      const ingestionJob = this.state.ingestionJobs.get(data.previous.ingestionJobId);
      if (!workspace || !storedRefinery || !collection) return "not_found";
      if (workspace.status !== "active" || collection.status !== "active" ||
          collection.workspaceId !== workspace.id || this.state.documents.has(data.document.id)) return "conflict";
      if (JSON.stringify(storedRefinery) !== JSON.stringify(data.previous) ||
          data.previous.session.status !== "in-review" || data.previous.draftMarkdown === null ||
          data.previous.session.currentStage !== "reviewDraft" ||
          data.updated.session.status !== "completed" || data.updated.session.currentStage !== "completed" ||
          data.updated.session.draftRevisionId !== data.revision.id ||
          data.updated.version !== data.previous.version + 1 ||
          data.document.status !== "draft" || data.document.currentDraftRevisionId !== data.revision.id ||
          data.document.refinerySource?.sourceId !== this.state.ingestionJobs.get(data.previous.ingestionJobId)?.sourceId ||
          data.document.refinerySource?.sessionId !== data.previous.session.id ||
          data.revision.documentId !== data.document.id || data.revision.revisionNumber !== 1 ||
          data.revision.parentRevisionId !== null || data.revision.markdown !== data.previous.draftMarkdown ||
          !ingestionJob || ingestionJob.status !== "completed" ||
          data.revision.provenance.some((entry) => entry.type === "source" &&
            (!ingestionJob.snapshotIds.includes(entry.referenceId) ||
              this.state.sourceSnapshots.get(entry.referenceId)?.workspaceId !== workspace.id)) ||
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.document.slug) ||
          [...this.state.documents.values()].some((item) =>
            item.collectionId === data.document.collectionId && item.slug === data.document.slug)) return "conflict";
      for (const event of data.audit) this.validateAudit(event, workspace);
      if (data.audit.length !== 3 || data.audit[0]?.action !== "refinery:convert" ||
          data.audit[1]?.action !== "knowledge-document:create" ||
          data.audit[2]?.action !== "knowledge-revision:create" ||
          data.audit.some((event) => event.resourceId === null)) throw new Error("Invalid refinery conversion audit");
      this.state.documents.set(data.document.id, data.document);
      this.state.revisions.set(data.revision.id, data.revision);
      this.state.refineries.set(data.updated.session.id, data.updated);
      for (const event of data.audit) this.state.auditEvents.set(event.id, event);
      this.state.accessRevision += 1;
      return "created";
    });
  }

  async updateJob(previous: IngestionJob, updated: IngestionJob, source: KnowledgeSource, snapshots: readonly SourceSnapshot[],
    output: IngestionOutput | null, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, updated, source, snapshots, output, audit, proof });
    return this.state.write(() => {
      if (!this.matchesRevision(data.proof.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(data.previous.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge" ||
          JSON.stringify(this.state.ingestionJobs.get(data.previous.id)) !== JSON.stringify(data.previous) ||
          JSON.stringify(this.state.sources.get(data.source.id)) !== JSON.stringify(data.source)) return "conflict";
      if (data.updated.id !== data.previous.id || data.updated.workspaceId !== workspace.id ||
          data.updated.sourceId !== data.previous.sourceId || data.source.id !== data.previous.sourceId ||
          JSON.stringify(data.updated.snapshotIds) !== JSON.stringify(data.previous.snapshotIds) ||
          JSON.stringify(data.snapshots.map((item) => item.id)) !== JSON.stringify(data.previous.snapshotIds) ||
          data.snapshots.some((item) => JSON.stringify(this.state.sourceSnapshots.get(item.id)) !== JSON.stringify(item))) {
        return "conflict";
      }
      if (data.output && (data.output.jobId !== data.previous.id || data.output.workspaceId !== workspace.id ||
          data.updated.status !== "completed")) throw new Error("Invalid ingestion output");
      this.validateAudit(data.audit, workspace);
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      this.state.ingestionJobs.set(data.updated.id, data.updated);
      if (data.output) this.state.ingestionOutputs.set(data.updated.id, data.output);
      this.state.auditEvents.set(data.audit.id, data.audit);
      return "updated";
    });
  }

  async failRunningJob(previous: IngestionJob, updated: IngestionJob, audit: AuditEvent): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, updated, audit });
    return this.state.write(() => {
      const workspace = this.state.workspaces.get(data.previous.workspaceId);
      if (!workspace) return "not_found";
      if (JSON.stringify(this.state.ingestionJobs.get(data.previous.id)) !== JSON.stringify(data.previous)) return "conflict";
      if (data.previous.status !== "running" || data.updated.status !== "failed" ||
          data.updated.currentStage !== "failed" || data.updated.id !== data.previous.id ||
          data.updated.workspaceId !== data.previous.workspaceId || data.updated.sourceId !== data.previous.sourceId ||
          JSON.stringify(data.updated.snapshotIds) !== JSON.stringify(data.previous.snapshotIds)) {
        throw new Error("Invalid system ingestion failure");
      }
      this.validateAudit(data.audit, workspace);
      this.state.ingestionJobs.set(data.updated.id, data.updated);
      this.state.auditEvents.set(data.audit.id, data.audit);
      return "updated";
    });
  }

  async createConnector(connector: Connector, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    return this.writeSourceRecord(this.state.connectors, null, connector, audit, proof, clock);
  }
  async updateConnector(previous: Connector, updated: Connector, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    return this.writeSourceRecord(this.state.connectors, previous, updated, audit, proof, clock);
  }
  async createOrganisationConnector(connector: Connector, installation: ConnectorInstallation, resources: readonly ConnectorResource[], audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ connector, installation, resources, audit, proof });
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      if (data.connector.ownership.type !== "organisation" || data.connector.workspaceId !== null ||
          !this.state.organisations.has(data.connector.ownership.organisationId)) return "not_found";
      if (this.state.connectors.has(data.connector.id)) return "conflict";
      if (!data.audit.id || this.state.auditEvents.has(data.audit.id) ||
          data.audit.organisationId !== data.connector.ownership.organisationId || data.audit.workspaceId !== null ||
          data.audit.action !== "connector:create" || data.audit.resourceType !== "connector" ||
          data.audit.resourceId !== data.connector.id || data.audit.outcome !== "success" ||
          !data.connector.id || !data.connector.createdBy || !data.connector.name || data.connector.name !== data.connector.name.trim() ||
          data.connector.name.length > 200 || data.connector.configuration.accountLabel.length > 200 ||
          !["github", "jira", "confluence"].includes(data.connector.provider) || data.connector.status !== "active" ||
          !Number.isFinite(Date.parse(data.connector.createdAt)) || !Number.isFinite(Date.parse(data.connector.updatedAt)) ||
          data.connector.credentialReference !== null || !data.installation.id ||
          data.installation.connectorId !== data.connector.id || !data.installation.providerInstallationId ||
          this.state.connectorInstallations.has(data.installation.id) || !data.resources.length ||
          new Set(data.resources.map((item) => item.id)).size !== data.resources.length ||
          new Set(data.resources.map((item) => item.providerResourceId)).size !== data.resources.length ||
          data.resources.some((item) => item.connectorId !== data.connector.id || item.installationId !== data.installation.id ||
            !item.id || !item.name || !item.providerResourceId || item.providerResourceId.length > 128 ||
            !(data.connector.provider === "github" ? item.kind === "repository" :
              data.connector.provider === "jira" ? item.kind === "project" :
                ["space", "page", "page-tree"].includes(item.kind)) ||
            item.capabilities.length !== 1 || item.capabilities[0] !== "read" || this.state.connectorResources.has(item.id))) {
        throw new Error("Invalid organisation connector");
      }
      this.state.connectors.set(data.connector.id, data.connector);
      this.state.connectorInstallations.set(data.installation.id, data.installation);
      for (const resource of data.resources) this.state.connectorResources.set(resource.id, resource);
      this.state.auditEvents.set(data.audit.id, data.audit);
      this.state.accessRevision += 1;
      return "created";
    });
  }
  async saveConnectorShare(previous: ConnectorWorkspaceShare | null, updated: ConnectorWorkspaceShare, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, updated, audit, proof });
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const { updated: share } = data;
      const connector = this.state.connectors.get(share.connectorId);
      const workspace = this.state.workspaces.get(share.workspaceId);
      if (!connector || connector.ownership.type !== "organisation" || !workspace ||
          workspace.organisationId !== share.organisationId || connector.ownership.organisationId !== share.organisationId) return "not_found";
      if (workspace.status !== "active" || workspace.connectorAccessMode !== "managed" || connector.status !== "active") return "conflict";
      const stored = [...this.state.connectorShares.values()].find((item) =>
        item.connectorId === share.connectorId && item.workspaceId === share.workspaceId) ?? null;
      if (JSON.stringify(stored) !== JSON.stringify(data.previous) ||
          (stored && (share.id !== stored.id || share.revision !== stored.revision + 1)) ||
          (!stored && (share.revision !== 1 || this.state.connectorShares.has(share.id)))) return "conflict";
      if (!share.resourceIds.length || share.resourceIds.length > 100 || !Number.isSafeInteger(share.revision) ||
          new Set(share.resourceIds).size !== share.resourceIds.length ||
          share.resourceIds.some((id) => this.state.connectorResources.get(id)?.connectorId !== connector.id) ||
          share.capabilities.length !== 1 || share.capabilities[0] !== "read" ||
          (share.status !== "active" && share.status !== "revoked")) throw new Error("Invalid connector share");
      this.validateAudit(data.audit, workspace);
      if (data.audit.action !== "connector:share:update" || data.audit.resourceType !== "connector" ||
          data.audit.resourceId !== connector.id || data.audit.outcome !== "success" ||
          data.audit.metadata.connectorShareStatus !== share.status || data.audit.metadata.connectorShareRevision !== share.revision ||
          data.audit.metadata.connectorShareResourceCount !== share.resourceIds.length) throw new Error("Invalid connector share audit");
      this.state.connectorShares.set(share.id, share);
      this.state.auditEvents.set(data.audit.id, data.audit);
      this.state.accessRevision += 1;
      return stored ? "updated" : "created";
    });
  }
  async createSource(source: KnowledgeSource, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    return this.writeSourceRecord(this.state.sources, null, source, audit, proof, clock);
  }
  async updateSource(previous: KnowledgeSource, updated: KnowledgeSource, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    return this.writeSourceRecord(this.state.sources, previous, updated, audit, proof, clock);
  }

  async commitSourceSync(input: SourceSyncCommit, clock: Clock): Promise<PlatformWriteResult> {
    const commit = structuredClone(input);
    for (const snapshot of commit.snapshots) {
      if (snapshot.content.length > 500000) throw new Error("Source snapshot is too large");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(snapshot.content));
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      if (hash !== snapshot.contentHash) throw new Error("Source snapshot content hash does not match");
    }
    return this.state.write(() => {
      if (!this.matchesRevision(commit.proof.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(commit.previous.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge" ||
          JSON.stringify(this.state.sources.get(commit.previous.id)) !== JSON.stringify(commit.previous)) return "conflict";
      if (commit.updated.id !== commit.previous.id || commit.updated.workspaceId !== commit.previous.workspaceId ||
          commit.updated.type !== commit.previous.type) throw new Error("Invalid source synchronization");
      if (commit.connector && JSON.stringify(this.state.connectors.get(commit.connector.id)) !== JSON.stringify(commit.connector)) return "conflict";
      if (commit.documents.some((item) => JSON.stringify(this.state.documents.get(item.id)) !== JSON.stringify(item)) ||
          commit.notes.some((item) => JSON.stringify(this.state.quickNotes.get(item.id)) !== JSON.stringify(item))) return "conflict";
      const existing = [...this.state.sourceSnapshots.values()]
        .filter((item) => item.workspaceId === workspace.id && item.sourceId === commit.previous.id).map((item) => item.id);
      if (JSON.stringify(existing) !== JSON.stringify(commit.expectedSnapshotIds)) return "conflict";
      if (new Set(commit.snapshots.map((item) => item.id)).size !== commit.snapshots.length ||
          commit.snapshots.some((item) => item.workspaceId !== workspace.id || item.sourceId !== commit.previous.id ||
          this.state.sourceSnapshots.has(item.id))) throw new Error("Invalid source snapshot");
      if (commit.job && (commit.job.workspaceId !== workspace.id || commit.job.sourceId !== commit.previous.id ||
          this.state.ingestionJobs.has(commit.job.id) ||
          new Set(commit.job.snapshotIds).size !== commit.job.snapshotIds.length ||
          commit.job.snapshotIds.some((id) => ![...existing, ...commit.snapshots.map((item) => item.id)].includes(id)))) {
        throw new Error("Invalid ingestion job");
      }
      if (new Set(commit.updated.currentSnapshotIds).size !== commit.updated.currentSnapshotIds.length ||
          commit.updated.currentSnapshotIds.some((id) =>
            ![...existing, ...commit.snapshots.map((item) => item.id)].includes(id))) {
        throw new Error("Invalid source snapshot membership");
      }
      this.validateAudit(commit.audit, workspace);
      if (!this.matchesKnowledgeProof(commit.proof, clock)) return "stale_authorisation";
      this.state.sources.set(commit.updated.id, commit.updated);
      for (const snapshot of commit.snapshots) this.state.sourceSnapshots.set(snapshot.id, snapshot);
      if (commit.job) {
        this.state.ingestionJobs.set(commit.job.id, commit.job);
        this.state.ingestionJobSources.set(commit.job.id, commit.previous);
      }
      this.state.auditEvents.set(commit.audit.id, commit.audit);
      return "updated";
    });
  }

  private async writeSourceRecord<T extends Connector | KnowledgeSource>(records: Map<string, T>, previous: T | null,
    updated: T, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const before = previous && structuredClone(previous);
    const next = structuredClone(updated);
    const event = copyEvent(audit);
    const auth = { ...proof };
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      if (!next.workspaceId) throw new Error("Source record requires a workspace");
      const workspace = this.state.workspaces.get(next.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge") throw new Error("Source requires a knowledge workspace");
      const stored = records.get(next.id);
      if (before) {
        if (!stored || stored.workspaceId !== next.workspaceId) return "not_found";
        if (JSON.stringify(stored) !== JSON.stringify(before)) return "conflict";
        if (next.id !== before.id || next.workspaceId !== before.workspaceId ||
            next.createdBy !== before.createdBy || next.createdAt !== before.createdAt) throw new Error("Invalid source identity");
      } else if (stored) return "conflict";
      if (!next.id || !next.createdBy || !next.name || next.name !== next.name.trim() || next.name.length > 200 ||
          !Number.isFinite(Date.parse(next.createdAt)) || !Number.isFinite(Date.parse(next.updatedAt))) throw new Error("Invalid source record");
      if ("provider" in next) {
        if (workspace.connectorAccessMode !== "independent") return "conflict";
        if (next.ownership.type !== "workspace" || next.ownership.workspaceId !== next.workspaceId ||
            next.ownership.organisationId !== workspace.organisationId) return "conflict";
        const organisation = this.state.organisations.get(workspace.organisationId);
        if (!organisation) return "not_found";
        if (!before && !organisation.connectorPolicy.allowIndependentConnectors) return "conflict";
        if (next.credentialReference !== null || !["confluence", "jira", "github"].includes(next.provider) ||
            !["active", "disabled"].includes(next.status) || next.configuration.accountLabel.length > 200 ||
            (before && (!("provider" in before) || before.provider !== next.provider ||
              before.credentialReference !== next.credentialReference || before.status === "disabled"))) return "conflict";
      } else {
        if (before && ("provider" in before || next.type !== before.type || next.syncStatus !== before.syncStatus ||
            next.lastSyncedAt !== before.lastSyncedAt || next.lastSuccessfulSyncAt !== before.lastSuccessfulSyncAt ||
            JSON.stringify(next.currentSnapshotIds) !== JSON.stringify(before.currentSnapshotIds))) return "conflict";
        if (next.type === "collection") {
          if (this.state.collections.get(next.configuration.collectionId)?.workspaceId !== next.workspaceId) return "not_found";
        } else if (next.type === "quick-notes") {
          if (!next.configuration.noteIds.length || new Set(next.configuration.noteIds).size !== next.configuration.noteIds.length ||
              next.configuration.noteIds.some((id) => this.state.quickNotes.get(id)?.workspaceId !== next.workspaceId)) return "not_found";
        } else {
          const connector = this.state.connectors.get(next.connectorId);
          const provider = next.type === "git" ? "github" : next.type;
          if (!connector || !this.connectorVisible(workspace.id, connector)) return "not_found";
          if (connector.provider !== provider || connector.status !== "active") return "conflict";
          if (connector.ownership.type === "organisation") {
            const selection = managedSourceResource(next);
            const share = [...this.state.connectorShares.values()].find((item) =>
              item.connectorId === connector.id && item.workspaceId === workspace.id && item.status === "active");
            if (!selection || !share || !share.capabilities.includes("read") ||
                !share.resourceIds.some((id) => {
                  const resource = this.state.connectorResources.get(id);
                  return resource?.connectorId === connector.id && resource.kind === selection.kind &&
                    resource.providerResourceId === selection.providerResourceId && resource.capabilities.includes("read");
                })) return "conflict";
          }
        }
      }
      this.validateAudit(event, workspace);
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      if (!before && "provider" in next) {
        const rules = this.state.organisations.get(workspace.organisationId)!.connectorPolicy.restrictions ?? defaultConnectorRestrictions;
        this.personalInventory.set(next.id, personalSourceInventory(next));
        this.credentialExpiry.set(next.id, Date.parse(next.createdAt) + rules.maxPersonalLifetimeMs);
      }
      records.set(next.id, next);
      this.state.auditEvents.set(event.id, event);
      if (before && "provider" in next) this.state.accessRevision += 1;
      return before ? "updated" : "created";
    });
  }

  async seedCollection(collection: KnowledgeCollection): Promise<boolean> {
    const snapshot = { ...collection, tags: [...collection.tags] };
    return this.state.write(() => this.insertCollection(snapshot));
  }

  async seedDraftDocument(document: KnowledgeDocument, revision: DocumentRevision): Promise<boolean> {
    const snapshot = { ...document, tags: [...document.tags] };
    const revisionSnapshot = { ...revision, provenance: revision.provenance.map((entry) => ({ ...entry })) };
    await validateRevisionHash(revisionSnapshot);
    return this.state.write(() => this.insertDraftDocument(snapshot, revisionSnapshot));
  }

  async seedQuickNote(note: QuickNote): Promise<boolean> {
    const snapshot = structuredClone(note);
    return this.state.write(() => {
      const workspace = this.state.workspaces.get(snapshot.workspaceId);
      if (!workspace || workspace.type !== "knowledge") throw new Error("Quick note has invalid workspace");
      this.validateQuickNote(snapshot);
      if (this.state.quickNotes.has(snapshot.id)) return false;
      this.state.quickNotes.set(snapshot.id, snapshot);
      return true;
    });
  }

  async createQuickNote(note: QuickNote, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const snapshot = structuredClone(note);
    const event = copyEvent(audit);
    const auth = { ...proof };
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(snapshot.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.type !== "knowledge" || snapshot.status !== "active" || snapshot.version !== 1) throw new Error("Invalid new quick note");
      this.validateQuickNote(snapshot);
      this.validateAudit(event, workspace);
      if (this.state.quickNotes.has(snapshot.id)) return "conflict";
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      this.state.quickNotes.set(snapshot.id, snapshot);
      this.state.auditEvents.set(event.id, event);
      return "created";
    });
  }

  async updateQuickNote(previous: QuickNote, updated: QuickNote, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const before = structuredClone(previous);
    const next = structuredClone(updated);
    const event = copyEvent(audit);
    const auth = { ...proof };
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(before.workspaceId);
      const stored = this.state.quickNotes.get(before.id);
      if (!workspace || !stored || stored.workspaceId !== before.workspaceId) return "not_found";
      if (workspace.status !== "active" || stored.status !== "active") return "archived";
      if (JSON.stringify(stored) !== JSON.stringify(before)) return "conflict";
      this.validateQuickNote(next);
      if (next.id !== stored.id || next.workspaceId !== stored.workspaceId || next.createdBy !== stored.createdBy ||
          next.createdAt !== stored.createdAt || next.version !== stored.version + 1 ||
          (next.status === "archived" && (next.title !== stored.title || next.content !== stored.content ||
            JSON.stringify(next.tags) !== JSON.stringify(stored.tags)))) throw new Error("Invalid quick note update");
      this.validateAudit(event, workspace);
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      this.state.quickNotes.set(next.id, next);
      this.state.auditEvents.set(event.id, event);
      return "updated";
    });
  }

  async createCollection(collection: KnowledgeCollection, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const snapshot = { ...collection, tags: [...collection.tags] };
    const auditSnapshot = copyEvent(audit);
    const auth = { ...proof };
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(snapshot.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      this.validateAudit(auditSnapshot, workspace);
      if (snapshot.status !== "active") throw new Error("New collection must be active");
      let stale = false;
      if (!this.insertCollection(snapshot, () => {
        stale = !this.matchesKnowledgeProof(auth, clock);
        return !stale;
      })) return stale ? "stale_authorisation" : "conflict";
      this.state.auditEvents.set(auditSnapshot.id, auditSnapshot);
      return "created";
    });
  }

  async createDocumentDraft(document: KnowledgeDocument, initialRevision: DocumentRevision, audit: readonly AuditEvent[],
    proof: AuthorisationWriteProof, clock: Clock, sourceNote?: QuickNote): Promise<PlatformWriteResult> {
    const snapshot = { ...document, tags: [...document.tags] };
    const revisionSnapshot = { ...initialRevision, provenance: initialRevision.provenance.map((entry) => ({ ...entry })) };
    const auditSnapshot = audit.map(copyEvent);
    const auth = { ...proof };
    const note = sourceNote && structuredClone(sourceNote);
    await validateRevisionHash(revisionSnapshot);
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(snapshot.workspaceId);
      if (!workspace) return "not_found";
      if (workspace.status !== "active") return "archived";
      const collection = this.state.collections.get(snapshot.collectionId);
      if (!collection || collection.workspaceId !== workspace.id) return "not_found";
      if (collection.status !== "active") return "archived";
      if (note) {
        const stored = this.state.quickNotes.get(note.id);
        if (!stored || stored.workspaceId !== workspace.id) return "not_found";
        if (stored.status !== "active" || JSON.stringify(stored) !== JSON.stringify(note)) return "conflict";
        if (revisionSnapshot.markdown !== note.content || snapshot.sourceNote?.id !== note.id ||
            snapshot.sourceNote.version !== note.version) throw new Error("Promoted draft must preserve note source");
      } else if (snapshot.sourceNote !== null) {
        throw new Error("Promoted draft requires a verified note snapshot");
      }
      this.validateAudits(auditSnapshot, workspace);
      let stale = false;
      if (!this.insertDraftDocument(snapshot, revisionSnapshot, () => {
        stale = !this.matchesKnowledgeProof(auth, clock);
        return !stale;
      })) return stale ? "stale_authorisation" : "conflict";
      for (const event of auditSnapshot) this.state.auditEvents.set(event.id, event);
      return "created";
    });
  }

  async updateCollection(previous: KnowledgeCollection, updated: KnowledgeCollection, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const before = structuredClone(previous);
    const next = structuredClone(updated);
    const event = copyEvent(audit);
    const auth = { ...proof };
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(before.workspaceId);
      const stored = this.state.collections.get(before.id);
      if (!workspace || !stored || stored.workspaceId !== before.workspaceId) return "not_found";
      if (workspace.status !== "active" || stored.status !== "active") return "archived";
      if (JSON.stringify(stored) !== JSON.stringify(before)) return "conflict";
      if (next.id !== stored.id || next.workspaceId !== stored.workspaceId || next.organisationId !== stored.organisationId ||
          next.createdAt !== stored.createdAt || next.createdBy !== stored.createdBy ||
          !["active", "archived"].includes(next.status) || !next.name || next.name !== next.name.trim() ||
          next.name.length > 100 || next.description.length > 1000 || next.tags.length > 50 ||
          next.tags.some((tag) => !tag || tag !== tag.trim() || tag.length > 50) ||
          !Number.isFinite(Date.parse(next.updatedAt))) throw new Error("Invalid collection update");
      this.validateAudit(event, workspace);
      if ([...this.state.collections.values()].some((item) => item.id !== next.id &&
          item.workspaceId === next.workspaceId && item.name.toLowerCase() === next.name.toLowerCase())) return "conflict";
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      this.state.collections.set(next.id, next);
      this.state.auditEvents.set(event.id, event);
      return "updated";
    });
  }

  async saveDocument(previous: KnowledgeDocument, updated: KnowledgeDocument, next: DocumentRevision,
    audit: readonly AuditEvent[], proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const before = structuredClone(previous);
    const document = structuredClone(updated);
    const draft = structuredClone(next);
    const events = audit.map(copyEvent);
    const auth = { ...proof };
    await validateRevisionHash(draft);
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(before.workspaceId);
      const stored = this.state.documents.get(before.id);
      if (!workspace || !stored || stored.workspaceId !== before.workspaceId) return "not_found";
      const collection = this.state.collections.get(stored.collectionId);
      if (!collection || collection.workspaceId !== workspace.id) return "not_found";
      if (workspace.status !== "active" || collection.status !== "active" || stored.status === "archived") return "archived";
      if (JSON.stringify(stored) !== JSON.stringify(before)) return "conflict";
      const parent = stored.currentDraftRevisionId ? this.state.revisions.get(stored.currentDraftRevisionId) : undefined;
      if (!parent || parent.documentId !== stored.id || parent.workspaceId !== stored.workspaceId) return "conflict";
      if (document.id !== stored.id || document.workspaceId !== stored.workspaceId ||
          document.organisationId !== stored.organisationId || document.collectionId !== stored.collectionId ||
          document.createdAt !== stored.createdAt || document.createdBy !== stored.createdBy ||
          document.publishedRevisionId !== stored.publishedRevisionId ||
          document.searchableRevisionId !== stored.searchableRevisionId ||
          JSON.stringify(document.sourceNote) !== JSON.stringify(stored.sourceNote) || document.archivedAt !== null ||
          document.status !== "draft" || document.currentDraftRevisionId !== draft.id ||
          !document.title || document.title !== document.title.trim() || document.title.length > 200 ||
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(document.slug) || document.slug.length > 200 ||
          document.description.length > 1000 || document.tags.length > 50 ||
          document.tags.some((tag) => !tag || tag !== tag.trim() || tag.length > 50) ||
          !Number.isFinite(Date.parse(document.updatedAt)) ||
          draft.documentId !== stored.id || draft.workspaceId !== stored.workspaceId || !draft.id || !draft.createdBy ||
          draft.parentRevisionId !== parent.id || draft.revisionNumber !== parent.revisionNumber + 1 ||
          draft.changeSummary.length > 1000 || draft.provenance.length > 1000 ||
          draft.provenance.some((entry) => !entry.referenceId || !["source", "interview", "inferred"].includes(entry.type)) ||
          !Number.isFinite(Date.parse(draft.createdAt))) throw new Error("Invalid knowledge revision");
      this.validateAudits(events, workspace);
      if (this.state.revisions.has(draft.id) || [...this.state.documents.values()].some((item) =>
        item.id !== document.id && item.collectionId === document.collectionId && item.slug === document.slug)) return "conflict";
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      for (const review of this.state.publicationReviews.values()) {
        if (review.documentId === stored.id && review.workspaceId === stored.workspaceId &&
            ["awaiting-review", "changes-requested", "approved"].includes(review.status)) {
          this.state.publicationReviews.set(review.id, { ...review, status: "superseded", version: review.version + 1 });
        }
      }
      this.state.documents.set(document.id, document);
      this.state.revisions.set(draft.id, draft);
      for (const event of events) this.state.auditEvents.set(event.id, event);
      return "updated";
    });
  }

  async archiveDocument(previous: KnowledgeDocument, updated: KnowledgeDocument, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const before = structuredClone(previous);
    const next = structuredClone(updated);
    const event = copyEvent(audit);
    const auth = { ...proof };
    return this.state.write(() => {
      if (!this.matchesRevision(auth.revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(before.workspaceId);
      const stored = this.state.documents.get(before.id);
      if (!workspace || !stored || stored.workspaceId !== before.workspaceId) return "not_found";
      const collection = this.state.collections.get(stored.collectionId);
      if (!collection || collection.workspaceId !== workspace.id) return "not_found";
      if (workspace.status !== "active" || collection.status !== "active" || stored.status === "archived") return "archived";
      if (JSON.stringify(stored) !== JSON.stringify(before)) return "conflict";
      if (JSON.stringify({ ...next, status: stored.status, archivedAt: stored.archivedAt, updatedAt: stored.updatedAt }) !== JSON.stringify(stored) ||
          next.status !== "archived" || next.archivedAt === null ||
          !Number.isFinite(Date.parse(next.archivedAt)) || !Number.isFinite(Date.parse(next.updatedAt))) {
        throw new Error("Invalid document archive");
      }
      this.validateAudit(event, workspace);
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      for (const publication of this.state.publications.values()) {
        if (publication.documentId === stored.id && publication.workspaceId === stored.workspaceId && publication.status === "published") {
          this.state.publications.set(publication.id, { ...publication, status: "archived" });
        }
      }
      for (const review of this.state.publicationReviews.values()) {
        if (review.documentId === stored.id && review.workspaceId === stored.workspaceId &&
            ["awaiting-review", "changes-requested", "approved"].includes(review.status)) {
          this.state.publicationReviews.set(review.id, { ...review, status: "archived", version: review.version + 1 });
        }
      }
      this.state.documents.set(next.id, next);
      this.state.auditEvents.set(event.id, event);
      return "updated";
    });
  }

  async commitReview(input: PublicationCommit, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone(input);
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const { previousDocument: before, updatedDocument: document, previousReview: previous, updatedReview: review, audit, publication } = data;
      const workspace = this.state.workspaces.get(before.workspaceId);
      const stored = this.state.documents.get(before.id);
      if (!workspace || !stored || stored.workspaceId !== workspace.id) return "not_found";
      const collection = this.state.collections.get(stored.collectionId);
      if (!collection || collection.workspaceId !== workspace.id) return "not_found";
      if (workspace.status !== "active" || collection.status !== "active" || stored.status === "archived") return "archived";
      if (JSON.stringify(stored) !== JSON.stringify(before)) return "conflict";
      const revision = this.state.revisions.get(review.revisionId);
      if (!revision || revision.workspaceId !== workspace.id || revision.documentId !== stored.id ||
          stored.currentDraftRevisionId !== revision.id || revision.createdBy !== review.authorId) return "conflict";
      if (review.workspaceId !== workspace.id || review.documentId !== stored.id || !review.id ||
          JSON.stringify({ ...document, status: stored.status, publishedRevisionId: stored.publishedRevisionId,
            searchableRevisionId: stored.searchableRevisionId, updatedAt: stored.updatedAt }) !== JSON.stringify(stored) ||
          !Number.isFinite(Date.parse(document.updatedAt))) throw new Error("Invalid publication document transition");
      this.validateAudit(audit, workspace);
      if (audit.resourceType !== "publication-review" || audit.resourceId !== review.id || audit.outcome !== "success") {
        throw new Error("Invalid publication review audit");
      }
      if (audit.metadata.revisionId !== review.revisionId || !Number.isFinite(Date.parse(review.submittedAt))) {
        throw new Error("Invalid publication review metadata");
      }
      if (!previous) {
        if (audit.action !== "publication:submit" || review.status !== "awaiting-review" || review.version !== 1 ||
            review.submittedBy !== audit.actorId || review.changeRequest !== null || review.approvals.length !== 0 ||
            stored.publishedRevisionId === review.revisionId || document.status !== "in-review" ||
            document.publishedRevisionId !== stored.publishedRevisionId || publication !== null ||
            this.state.publicationReviews.has(review.id) || [...this.state.publicationReviews.values()].some((item) =>
              item.documentId === stored.id && item.revisionId === review.revisionId)) return "conflict";
      } else {
        if (JSON.stringify(this.state.publicationReviews.get(previous.id)) !== JSON.stringify(previous) ||
            review.id !== previous.id || review.version !== previous.version + 1 ||
            JSON.stringify({ ...review, status: previous.status, version: previous.version, changeRequest: previous.changeRequest,
              approvals: previous.approvals }) !== JSON.stringify(previous)) return "conflict";
        if (audit.action === "publication:changes-requested") {
          if (previous.status !== "awaiting-review" || review.status !== "changes-requested" || !review.changeRequest ||
              review.changeRequest.requestedBy !== audit.actorId || !review.changeRequest.message.trim() ||
              review.changeRequest.message.length > 1000 || JSON.stringify(review.approvals) !== JSON.stringify(previous.approvals) ||
              document.status !== "draft" || document.publishedRevisionId !== stored.publishedRevisionId || publication !== null) {
            throw new Error("Invalid change request");
          }
        } else if (audit.action === "publication:approval:invalidate") {
          const previousApproval = previous.approvals.at(-1);
          const invalidatedApproval = review.approvals.at(-1);
          if (previous.status !== "approved" || review.status !== "awaiting-review" || !previousApproval ||
            previousApproval.invalidatedAt !== null || !invalidatedApproval ||
            invalidatedApproval.invalidatedAt !== audit.timestamp ||
            JSON.stringify({ ...invalidatedApproval, invalidatedAt: previousApproval.invalidatedAt }) !== JSON.stringify(previousApproval) ||
            JSON.stringify(review.approvals.slice(0, -1)) !== JSON.stringify(previous.approvals.slice(0, -1)) ||
            document.status !== stored.status || document.publishedRevisionId !== stored.publishedRevisionId ||
            document.searchableRevisionId !== stored.searchableRevisionId || publication !== null ||
            audit.metadata.reviewerId !== previousApproval.reviewerId || audit.metadata.authorId !== previousApproval.authorId ||
            audit.metadata.revisionId !== previousApproval.revisionId || audit.metadata.reviewPolicy !== previousApproval.policy ||
            audit.metadata.selfApproval !== previousApproval.selfApproval) {
          throw new Error("Invalid publication approval invalidation");
          }
        } else if (audit.action === "publication:approve") {
          const approval = review.approvals.at(-1);
          const organisation = this.state.organisations.get(workspace.organisationId);
          const member = approval && [...this.state.memberships.values()].find((item) =>
            item.workspaceId === workspace.id && item.userId === approval.reviewerId && item.status === "active");
          const effective = organisation?.publicationPolicy.requireIndependentReview ? "require-independent-reviewer" : workspace.publicationPolicy;
          if (previous.status !== "awaiting-review" || review.status !== "approved" || !approval || !organisation ||
              review.approvals.length !== previous.approvals.length + 1 ||
              JSON.stringify(review.approvals.slice(0, -1)) !== JSON.stringify(previous.approvals) ||
              approval.reviewerId !== audit.actorId || approval.authorId !== revision.createdBy ||
              approval.revisionId !== revision.id || approval.policy !== effective ||
              approval.selfApproval !== (approval.reviewerId === revision.createdBy) ||
              (approval.selfApproval && (effective !== "allow-owner-self-approval" || member?.role !== "owner")) ||
              approval.invalidatedAt !== null || !approval.id || !Number.isFinite(Date.parse(approval.approvedAt)) ||
              audit.metadata.reviewerId !== approval.reviewerId || audit.metadata.authorId !== approval.authorId ||
              audit.metadata.reviewPolicy !== approval.policy || audit.metadata.selfApproval !== approval.selfApproval || publication !== null ||
              document.status !== "in-review" || document.publishedRevisionId !== stored.publishedRevisionId) {
            throw new Error("Invalid publication approval");
          }
        } else if (audit.action === "publication:publish") {
          const approval = previous.approvals.at(-1);
          const organisation = this.state.organisations.get(workspace.organisationId);
          const member = approval && [...this.state.memberships.values()].find((item) =>
            item.workspaceId === workspace.id && item.userId === approval.reviewerId && item.status === "active");
          if (previous.status !== "approved" || review.status !== "published" || !approval || approval.invalidatedAt ||
              !organisation || (approval.selfApproval && (organisation.publicationPolicy.requireIndependentReview ||
                workspace.publicationPolicy !== "allow-owner-self-approval" || member?.role !== "owner")) ||
              JSON.stringify(review.approvals) !== JSON.stringify(previous.approvals) || !publication ||
              publication.workspaceId !== workspace.id || publication.documentId !== stored.id || publication.revisionId !== revision.id ||
              publication.approvedBy !== approval.reviewerId || publication.publishedBy !== audit.actorId ||
              publication.status !== "published" || !publication.id || !Number.isFinite(Date.parse(publication.publishedAt)) ||
              audit.metadata.reviewerId !== approval.reviewerId || audit.metadata.authorId !== approval.authorId ||
              audit.metadata.reviewPolicy !== approval.policy || audit.metadata.selfApproval !== approval.selfApproval ||
              this.state.publications.has(publication.id) ||
              document.status !== "published" || document.publishedRevisionId !== revision.id) {
            throw new Error("Invalid publication");
          }
        } else throw new Error("Invalid publication review action");
      }
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      if (publication) {
        for (const existing of this.state.publications.values()) {
          if (existing.documentId === stored.id && existing.workspaceId === workspace.id && existing.status === "published") {
            this.state.publications.set(existing.id, { ...existing, status: "superseded" });
          }
        }
        this.state.publications.set(publication.id, publication);
      }
      this.state.documents.set(document.id, document);
      this.state.publicationReviews.set(review.id, review);
      this.state.auditEvents.set(audit.id, audit);
      this.state.accessRevision += 1;
      return previous ? "updated" : "created";
    });
  }

  async indexPublication(publication: Publication, document: KnowledgeDocument, proof: AuthorisationWriteProof,
    clock: Clock): Promise<PlatformWriteResult> {
    const inputPublication = structuredClone(publication);
    const inputDocument = structuredClone(document);
    const authorization = { ...proof };
    const started = await this.state.write(() => {
      if (!this.matchesKnowledgeProof(authorization, clock)) return "stale_authorisation" as const;
      const workspace = this.state.workspaces.get(inputDocument.workspaceId);
      const storedDocument = this.state.documents.get(inputDocument.id);
      const storedPublication = this.state.publications.get(inputPublication.id);
      if (!workspace || !storedDocument || !storedPublication) return "not_found" as const;
      if (workspace.status !== "active" || storedDocument.status === "archived" || storedDocument.archivedAt !== null) {
        return "archived" as const;
      }
      if (storedPublication.status !== "published" || storedPublication.revisionId !== inputDocument.publishedRevisionId ||
          storedDocument.publishedRevisionId !== inputPublication.revisionId ||
          storedPublication.documentId !== storedDocument.id || storedPublication.workspaceId !== storedDocument.workspaceId) {
        return "conflict" as const;
      }
      if (storedPublication.indexingStatus === "indexed") return "updated" as const;
      if (!["pending", "failed"].includes(storedPublication.indexingStatus) ||
          storedDocument.searchableRevisionId !== inputDocument.searchableRevisionId) return "conflict" as const;
      const indexing = { ...storedPublication, indexingStatus: "indexing" as const,
        indexingAttempt: storedPublication.indexingAttempt + 1 };
      this.state.publications.set(indexing.id, indexing);
      const shouldFail = this.indexingFailureAfter === 0 || !!this.failIndexing?.();
      if (this.indexingFailureAfter !== null) {
        this.indexingFailureAfter = shouldFail ? null : this.indexingFailureAfter - 1;
      }
      return { publication: indexing, shouldFail } as const;
    });
    if (started === "updated" || typeof started === "string") return started;

    const revision = this.state.revisions.get(started.publication.revisionId);
    if (!revision) throw new Error("Published revision is unavailable for indexing");
    const chunks = started.shouldFail ? [] : await createChunks(inputDocument, revision, started.publication);
    return this.state.write(() => {
      const currentPublication = this.state.publications.get(started.publication.id);
      const currentDocument = this.state.documents.get(inputDocument.id);
      if (!currentPublication || !currentDocument || currentPublication.indexingStatus !== "indexing" ||
          currentPublication.indexingAttempt !== started.publication.indexingAttempt ||
          currentDocument.publishedRevisionId !== started.publication.revisionId) return "conflict";
      if (started.shouldFail || !this.matchesKnowledgeProof(authorization, clock) ||
          currentDocument.status === "archived" || currentDocument.archivedAt !== null) {
        this.state.publications.set(currentPublication.id, { ...currentPublication, indexingStatus: "failed" });
        return started.shouldFail ? "updated" : "stale_authorisation";
      }
      this.state.publications.set(currentPublication.id, { ...currentPublication, indexingStatus: "indexed" });
      this.state.documents.set(currentDocument.id, { ...currentDocument, searchableRevisionId: revision.id });
      for (const chunk of chunks) this.state.chunks.set(chunk.id, chunk);
      return "updated";
    });
  }

  async archivePublication(previous: Publication, document: KnowledgeDocument, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult> {
    const data = structuredClone({ previous, document, audit, proof });
    return this.state.write(() => {
      if (!this.matchesKnowledgeProof(data.proof, clock)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(data.previous.workspaceId);
      const stored = this.state.documents.get(data.document.id);
      if (!workspace || !stored || stored.workspaceId !== workspace.id) return "not_found";
      const collection = this.state.collections.get(stored.collectionId);
      if (!collection || collection.status !== "active" || workspace.status !== "active" || stored.status === "archived") return "archived";
      if (JSON.stringify(stored) !== JSON.stringify(data.document) ||
          JSON.stringify(this.state.publications.get(data.previous.id)) !== JSON.stringify(data.previous) ||
          data.previous.documentId !== stored.id || data.previous.workspaceId !== stored.workspaceId ||
          !["published", "superseded"].includes(data.previous.status) ||
          (stored.publishedRevisionId !== data.previous.revisionId &&
            stored.searchableRevisionId !== data.previous.revisionId)) return "conflict";
      this.validateAudit(data.audit, workspace);
      if (data.audit.action !== "publication:archive" || data.audit.resourceType !== "publication" ||
          data.audit.resourceId !== data.previous.id || data.audit.outcome !== "success" ||
          data.audit.metadata.revisionId !== data.previous.revisionId) throw new Error("Invalid publication archive audit");
      this.state.publications.set(data.previous.id, { ...data.previous, status: "archived" });
      this.state.documents.set(stored.id, {
        ...stored,
        publishedRevisionId: stored.publishedRevisionId === data.previous.revisionId ? null : stored.publishedRevisionId,
        searchableRevisionId: stored.searchableRevisionId === data.previous.revisionId ? null : stored.searchableRevisionId,
        status: stored.publishedRevisionId === data.previous.revisionId && stored.status === "published" ? "draft" : stored.status,
        updatedAt: data.audit.timestamp
      });
      this.state.auditEvents.set(data.audit.id, data.audit);
      this.state.accessRevision += 1;
      return "updated";
    });
  }

  async seedAgent(agent: Agent): Promise<boolean> {
    return this.state.write(() => {
    const workspace = this.state.workspaces.get(agent.workspaceId);
    if (!workspace || workspace.type !== "agent") throw new Error("Agent fixture has no agent workspace");
    return this.insertAgent(agent).created;
    });
  }

  async createAgent(agent: Agent, audit: AuditEvent, revision: number): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const workspace = this.state.workspaces.get(agent.workspaceId);
    if (!workspace) return "not_found";
    if (workspace.status !== "active") return "archived";
    if (workspace.type !== "agent") throw new Error("Cannot create an agent in a knowledge workspace");
    this.validateAudit(audit, workspace);
    const result = this.insertAgent(agent);
    if (!result.created) return "conflict";
    this.state.auditEvents.set(audit.id, copyEvent(audit));
    return "created";
    });
  }

  async seedOrganisation(organisation: Organisation): Promise<boolean> {
    return this.state.write(() => {
    if (this.state.organisations.has(organisation.id) ||
        [...this.state.organisations.values()].some((item) => item.slug === organisation.slug)) return false;
    this.state.organisations.set(organisation.id, structuredClone(organisation));
    this.state.accessRevision += 1;
    return true;
    });
  }

  async createWorkspace(workspace: Workspace, owner: WorkspaceMembership, audit: readonly AuditEvent[], revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    this.validateWorkspace(workspace);
    const organisation = this.state.organisations.get(workspace.organisationId);
    const user = this.state.accounts.get(owner.userId)?.user;
    if (!organisation || organisation.status !== "active" || !user || user.organisationId !== organisation.id ||
        user.status !== "active" || user.mustChangePassword) return "not_found";
    if (revision !== null && workspace.connectorAccessMode === "independent" &&
        !organisation.connectorPolicy.allowIndependentConnectors) return "conflict";
    if (owner.workspaceId !== workspace.id || owner.userId !== workspace.createdBy ||
        owner.role !== "owner" || owner.status !== "active" || workspace.status !== "active") {
      throw new Error("Invalid initial workspace owner");
    }
    this.validateAudits(audit, workspace);
    if (this.state.workspaces.has(workspace.id) || this.state.memberships.has(owner.id) ||
        [...this.state.workspaces.values()].some((item) =>
          item.organisationId === workspace.organisationId && item.name.toLowerCase() === workspace.name.toLowerCase())) return "conflict";
    this.state.workspaces.set(workspace.id, { ...workspace });
    this.state.memberships.set(owner.id, { ...owner });
    for (const event of audit) this.state.auditEvents.set(event.id, copyEvent(event));
    this.state.accessRevision += 1;
    return "created";
    });
  }

  async updateWorkspace(workspace: Workspace, previous: Workspace, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    this.validateWorkspace(workspace);
    const stored = this.state.workspaces.get(workspace.id);
    if (!stored) return "not_found";
    if (stored.status !== "active") return "archived";
    if (Object.keys(stored).some((key) => stored[key as keyof Workspace] !== previous[key as keyof Workspace])) return "conflict";
    if (workspace.organisationId !== stored.organisationId || workspace.type !== stored.type ||
        workspace.publicationPolicy !== stored.publicationPolicy ||
        workspace.createdBy !== stored.createdBy || workspace.createdAt !== stored.createdAt) {
      throw new Error("Workspace identity cannot be changed");
    }
    if (workspace.connectorAccessMode !== stored.connectorAccessMode &&
        (this.migrationDependencies(workspace.id) || [...this.state.connectors.values()].some((connector) => connector.workspaceId === workspace.id) ||
         [...this.state.connectorShares.values()].some((share) => share.workspaceId === workspace.id))) return "conflict";
    const organisation = this.state.organisations.get(stored.organisationId);
    if (!organisation) return "not_found";
    if (workspace.connectorAccessMode !== stored.connectorAccessMode && workspace.connectorAccessMode === "independent" &&
        !organisation.connectorPolicy.allowIndependentConnectors) return "conflict";
    this.validateAudit(audit, workspace);
    if ([...this.state.workspaces.values()].some((item) =>
      item.id !== workspace.id && item.organisationId === workspace.organisationId &&
      item.name.toLowerCase() === workspace.name.toLowerCase())) return "conflict";
    this.state.workspaces.set(workspace.id, { ...workspace });
    this.state.auditEvents.set(audit.id, copyEvent(audit));
    this.state.accessRevision += 1;
    return "updated";
    });
  }

  async updateConnectorPolicy(organisationId: string, previous: boolean, next: boolean,
    audit: AuditEvent, revision: number, change?: { restrictions: import("@agentcontext/domain").ConnectorRestrictions; expectedRevision: number },
    current: () => boolean = () => true): Promise<PlatformWriteResult> {
    return this.state.write(async () => {
      if (!this.matchesRevision(revision)) return "stale_authorisation";
      const organisation = this.state.organisations.get(organisationId);
      if (!organisation) return "not_found";
      if (!current() || (change && change.expectedRevision !== (organisation.connectorPolicy.revision ?? 0)) || organisation.connectorPolicy.allowIndependentConnectors !== previous) return "conflict";
      if (typeof next !== "boolean" || !audit.id || this.state.auditEvents.has(audit.id) ||
          audit.organisationId !== organisationId || audit.workspaceId !== null ||
          audit.action !== "organisation:connector-policy:update" || audit.resourceType !== "organisation" ||
          audit.resourceId !== organisationId || audit.outcome !== "success" ||
          audit.metadata.previousAllowIndependentConnectors !== previous || audit.metadata.allowIndependentConnectors !== next) {
        throw new Error("Invalid organisation connector policy update");
      }
      const updated = { ...organisation, connectorPolicy: { ...organisation.connectorPolicy, allowIndependentConnectors: next,
        ...(change && { restrictions: structuredClone(change.restrictions) }),
        ...((change || organisation.connectorPolicy.revision) && { revision: (organisation.connectorPolicy.revision ?? 0) + 1 }) }, updatedAt: audit.timestamp };
      const durable = this.state.durable;
      let event = copyEvent(audit);
      if (durable) {
        if (durable.snapshot.organisation.id !== organisationId ||
            durable.snapshot.organisation.connectorPolicy.allowIndependentConnectors !== previous) return "conflict";
        event = { ...event, id: `owner-audit-${durable.snapshot.ownershipAudit.length + 1}` };
        const snapshot = { ...durable.snapshot, organisation: structuredClone(updated),
          ownershipAudit: [...durable.snapshot.ownershipAudit, event] };
        await durable.repository.save(snapshot);
        durable.snapshot = snapshot;
      }
      this.state.organisations.set(organisationId, updated);
      if (!next) {
        for (const connector of this.state.connectors.values()) {
          if (connector.workspaceId && this.state.workspaces.get(connector.workspaceId)?.organisationId === organisationId) {
            this.state.policyRestrictedConnectors.add(connector.id);
          }
        }
      }
      this.state.auditEvents.set(event.id, event);
      this.state.accessRevision += 1;
      return "updated";
    });
  }

  async updateOrganisationPublicationPolicy(organisationId: string, previous: boolean, next: boolean,
    audit: AuditEvent, revision: number): Promise<PlatformWriteResult> {
    return this.state.write(async () => {
      if (!this.matchesRevision(revision)) return "stale_authorisation";
      const organisation = this.state.organisations.get(organisationId);
      if (!organisation) return "not_found";
      if (organisation.publicationPolicy.requireIndependentReview !== previous) return "conflict";
      if (typeof next !== "boolean" || !audit.id || this.state.auditEvents.has(audit.id) ||
          audit.organisationId !== organisationId || audit.workspaceId !== null ||
          audit.action !== "organisation:publication-policy:update" || audit.resourceType !== "organisation" ||
          audit.resourceId !== organisationId || audit.outcome !== "success" ||
          audit.metadata.previousRequireIndependentReview !== previous || audit.metadata.requireIndependentReview !== next) {
        throw new Error("Invalid organisation publication policy update");
      }
      const updated = { ...organisation, publicationPolicy: { requireIndependentReview: next }, updatedAt: audit.timestamp };
      const invalidations = next ? this.preparePublicationInvalidations(
        [...this.state.workspaces.values()].filter((item) => item.organisationId === organisationId).map((item) => item.id), audit) : [];
      const durable = this.state.durable;
      let event = copyEvent(audit);
      if (durable) {
        if (durable.snapshot.organisation.id !== organisationId ||
            durable.snapshot.organisation.publicationPolicy.requireIndependentReview !== previous) return "conflict";
        event = { ...event, id: `owner-audit-${durable.snapshot.ownershipAudit.length + 1}` };
        const snapshot = { ...durable.snapshot, organisation: structuredClone(updated),
          ownershipAudit: [...durable.snapshot.ownershipAudit, event] };
        await durable.repository.save(snapshot);
        durable.snapshot = snapshot;
      }
      this.state.organisations.set(organisationId, updated);
      this.applyPublicationInvalidations(invalidations);
      this.state.auditEvents.set(event.id, event);
      this.state.accessRevision += 1;
      return "updated";
    });
  }

  async updateWorkspacePublicationPolicy(workspaceId: string, previous: PublicationPolicy, next: PublicationPolicy,
    audit: AuditEvent, revision: number): Promise<PlatformWriteResult> {
    return this.state.write(() => {
      if (!this.matchesRevision(revision)) return "stale_authorisation";
      const workspace = this.state.workspaces.get(workspaceId);
      if (!workspace || workspace.type !== "knowledge") return "not_found";
      if (workspace.status !== "active") return "archived";
      if (workspace.publicationPolicy !== previous) return "conflict";
      if (!PublicationPolicies.some((policy) => policy === next)) throw new Error("Invalid publication policy");
      this.validateAudit(audit, workspace);
      if (audit.action !== "workspace:publication-policy:update" || audit.resourceType !== "workspace" ||
          audit.resourceId !== workspace.id || audit.outcome !== "success" ||
          audit.metadata.previousPublicationPolicy !== previous || audit.metadata.publicationPolicy !== next) {
        throw new Error("Invalid workspace publication policy audit");
      }
      const invalidations = next === "require-independent-reviewer" ? this.preparePublicationInvalidations([workspace.id], audit) : [];
      this.state.workspaces.set(workspace.id, { ...workspace, publicationPolicy: next, updatedAt: audit.timestamp });
      this.applyPublicationInvalidations(invalidations);
      this.state.auditEvents.set(audit.id, copyEvent(audit));
      this.state.accessRevision += 1;
      return "updated";
    });
  }

  async addMember(membership: WorkspaceMembership, account: AccountRecord | null, audit: readonly AuditEvent[], revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const workspace = this.state.workspaces.get(membership.workspaceId);
    if (!workspace) return "not_found";
    if (workspace.status !== "active") return "archived";
    this.validateAudits(audit, workspace);
    if (!membership.id || !membership.userId || membership.status !== "active" ||
        !WorkspaceRoles.some((role) => role === membership.role)) throw new Error("Invalid new membership");
    const existingMembership = [...this.state.memberships.values()].find((item) =>
      item.workspaceId === membership.workspaceId && item.userId === membership.userId);
    if (existingMembership) {
      if (existingMembership.status !== "removed" || existingMembership.id !== membership.id || account ||
          existingMembership.createdAt !== membership.createdAt || existingMembership.createdBy !== membership.createdBy) return "conflict";
    } else if (this.state.memberships.has(membership.id)) return "conflict";
    if (account) {
      validateAccount(account);
      const email = account.user.email;
      if (account.user.id !== membership.userId || account.user.organisationId !== workspace.organisationId) {
        throw new Error("Invalid provisioned account");
      }
      if (this.state.accounts.has(account.user.id) || this.state.emails.has(email)) return "conflict";
    } else {
      const user = this.state.accounts.get(membership.userId)?.user;
      if (!user || user.organisationId !== workspace.organisationId) return "not_found";
    }
    if (account) {
      this.state.accounts.set(account.user.id, { user: { ...account.user }, credential: { ...account.credential } });
      this.state.emails.set(account.user.email, account.user.id);
    }
    this.state.memberships.set(membership.id, { ...membership });
    for (const event of audit) this.state.auditEvents.set(event.id, copyEvent(event));
    this.state.accessRevision += 1;
    return "created";
    });
  }

  async changeMemberRole(workspaceId: string, membershipId: string, role: WorkspaceRole, now: Date, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const workspace = this.state.workspaces.get(workspaceId);
    const membership = this.state.memberships.get(membershipId);
    if (!workspace || !membership || membership.workspaceId !== workspaceId || membership.status !== "active") return "not_found";
    if (workspace.status !== "active") return "archived";
    if (!Number.isFinite(now.getTime()) || !WorkspaceRoles.some((value) => value === role)) {
      throw new Error("Invalid membership update");
    }
    this.validateAudit(audit, workspace);
    if (this.isUsableOwner(membership) && role !== "owner" && this.activeOwnerCount(workspaceId) <= 1) return "last_owner";
    this.state.memberships.set(membership.id, { ...membership, role, updatedAt: now.toISOString() });
    this.state.auditEvents.set(audit.id, copyEvent(audit));
    this.state.accessRevision += 1;
    return "updated";
    });
  }

  async removeMember(workspaceId: string, membershipId: string, now: Date, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const workspace = this.state.workspaces.get(workspaceId);
    const membership = this.state.memberships.get(membershipId);
    if (!workspace || !membership || membership.workspaceId !== workspaceId || membership.status !== "active") return "not_found";
    if (workspace.status !== "active") return "archived";
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid membership timestamp");
    this.validateAudit(audit, workspace);
    if (this.isUsableOwner(membership) && this.activeOwnerCount(workspaceId) <= 1) return "last_owner";
    this.state.memberships.set(membership.id, { ...membership, status: "removed", updatedAt: now.toISOString() });
    this.state.auditEvents.set(audit.id, copyEvent(audit));
    this.state.accessRevision += 1;
    return "updated";
    });
  }

  async addGrant(grant: ResourceGrant, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const workspace = this.state.workspaces.get(grant.workspaceId);
    if (!workspace) return "not_found";
    if (workspace.status !== "active") return "archived";
    this.validateAudit(audit, workspace);
    if (!grant.id || !grant.resourceId || grant.actions.length === 0 ||
        new Set(grant.actions).size !== grant.actions.length ||
        grant.actions.some((action) => !ResourcePermissionMap[grant.resourceType]?.includes(action)) ||
        (grant.subjectType === "workspace-role" && !WorkspaceRoles.some((role) => role === grant.subjectId)) ||
        (grant.subjectType !== "user" && grant.subjectType !== "workspace-role") ||
        (grant.effect !== "allow" && grant.effect !== "deny") ||
        (grant.expiresAt !== null && !Number.isFinite(Date.parse(grant.expiresAt)))) {
      throw new Error("Invalid resource grant");
    }
    if (grant.subjectType === "user" && ![...this.state.memberships.values()].some((member) =>
      member.workspaceId === workspace.id && member.userId === grant.subjectId && member.status === "active")) return "not_found";
    if (grant.resourceType === "knowledge-collection" &&
        this.state.collections.get(grant.resourceId)?.workspaceId !== workspace.id) return "not_found";
    if (grant.resourceType === "knowledge-document" &&
        this.state.documents.get(grant.resourceId)?.workspaceId !== workspace.id) return "not_found";
    if (grant.resourceType === "quick-note" &&
        this.state.quickNotes.get(grant.resourceId)?.workspaceId !== workspace.id) return "not_found";
    if (grant.resourceType === "connector" &&
        this.state.connectors.get(grant.resourceId)?.workspaceId !== workspace.id &&
        !this.agentConnectorVisible?.(workspace, grant.resourceId)) return "not_found";
    if (grant.resourceType === "knowledge-source" &&
        this.state.sources.get(grant.resourceId)?.workspaceId !== workspace.id) return "not_found";
    const actions = [...grant.actions].sort().join(",");
    if (this.state.grants.has(grant.id) || [...this.state.grants.values()].some((existing) =>
      existing.workspaceId === grant.workspaceId && existing.resourceType === grant.resourceType &&
      existing.resourceId === grant.resourceId && existing.subjectType === grant.subjectType &&
      existing.subjectId === grant.subjectId && existing.effect === grant.effect &&
      [...existing.actions].sort().join(",") === actions)) return "conflict";
    this.state.grants.set(grant.id, { ...grant, actions: [...grant.actions] });
    this.state.auditEvents.set(audit.id, copyEvent(audit));
    this.state.accessRevision += 1;
    return "created";
    });
  }

  async removeGrant(workspaceId: string, grantId: string, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult> {
    return this.state.write(() => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const workspace = this.state.workspaces.get(workspaceId);
    const grant = this.state.grants.get(grantId);
    if (!workspace || !grant || grant.workspaceId !== workspaceId) return "not_found";
    if (workspace.status !== "active") return "archived";
    this.validateAudit(audit, workspace);
    this.state.grants.delete(grant.id);
    this.state.auditEvents.set(audit.id, copyEvent(audit));
    this.state.accessRevision += 1;
    return "updated";
    });
  }

  async updateUser(previous: User, updated: User,
    passwordHash: string | null, revokeSessions: boolean, now: Date, audit: AuditEvent, revision: number): Promise<PlatformWriteResult> {
    return this.state.write(async () => {
    if (!this.matchesRevision(revision)) return "stale_authorisation";
    const account = this.state.accounts.get(previous.id);
    if (!account || account.user.organisationId !== previous.organisationId) return "not_found";
    if (Object.keys(account.user).some((key) => account.user[key as keyof typeof previous] !== previous[key as keyof typeof previous])) return "conflict";
    if (updated.id !== previous.id || updated.organisationId !== previous.organisationId ||
        updated.email !== previous.email || updated.createdAt !== previous.createdAt ||
        !updated.displayName.trim() || updated.displayName !== updated.displayName.trim() || updated.displayName.length > 100 ||
        !UserStatuses.some((status) => status === updated.status) || !OrganisationRoles.some((role) => role === updated.organisationRole) ||
        updated.lastLoginAt !== previous.lastLoginAt ||
        (updated.updatedAt !== previous.updatedAt && updated.updatedAt !== now.toISOString()) ||
        !Number.isFinite(now.getTime()) || !audit.id || this.state.auditEvents.has(audit.id) ||
        audit.organisationId !== previous.organisationId || audit.workspaceId !== null) throw new Error("Invalid user update");
    if (!revokeSessions && (passwordHash !== null || updated.status !== previous.status ||
        updated.organisationRole !== previous.organisationRole || updated.mustChangePassword !== previous.mustChangePassword)) {
      throw new Error("Security changes require session revocation");
    }
    const wasUsable = previous.status === "active" && !previous.mustChangePassword;
    const remainsUsable = updated.status === "active" && !updated.mustChangePassword;
    const durable = this.state.durable;
    if (durable && durable.snapshot.accounts.some((item) => item.user.id === previous.id) &&
        previous.organisationRole === "organisation-owner" && wasUsable &&
        (updated.organisationRole !== "organisation-owner" || !remainsUsable) &&
        durable.snapshot.accounts.filter(({ user }) => user.organisationRole === "organisation-owner" &&
          user.status === "active" && !user.mustChangePassword).length <= 1) return "last_owner";
    if (wasUsable && previous.organisationRole === "organisation-owner" &&
        (!remainsUsable || updated.organisationRole !== "organisation-owner") &&
        [...this.state.accounts.values()].filter(({ user }) => user.organisationId === previous.organisationId &&
          user.organisationRole === "organisation-owner" && user.status === "active" && !user.mustChangePassword).length <= 1) return "last_owner";
    if (wasUsable && !remainsUsable && [...this.state.memberships.values()].some((member) =>
      member.userId === previous.id && this.isUsableOwner(member) &&
      this.state.workspaces.get(member.workspaceId)?.status === "active" && this.activeOwnerCount(member.workspaceId) <= 1)) return "last_owner";
    if (passwordHash !== null && (!passwordHash || account.credential.credentialVersion >= Number.MAX_SAFE_INTEGER)) {
      throw new Error("Invalid credential reset");
    }
    const sessions = [...this.state.sessions.values()].filter((session) => session.userId === previous.id && session.revokedAt === null);
    if (revokeSessions && sessions.some((session) => Date.parse(session.createdAt) > now.getTime())) {
      throw new RangeError("Revocation predates session creation");
    }
    const credential = passwordHash === null ? account.credential : {
      ...account.credential, passwordHash, passwordChangedAt: now.toISOString(), credentialVersion: account.credential.credentialVersion + 1
    };
    const ownershipChange = previous.organisationRole !== updated.organisationRole || previous.status !== updated.status;
    const durableEvent = await this.state.persistAccount({ user: updated, credential }, ownershipChange ? audit : undefined);
    this.state.accounts.set(previous.id, { user: { ...updated }, credential: { ...credential } });
    if (revokeSessions) for (const session of sessions) session.revokedAt = now.toISOString();
    const event = durableEvent ?? audit;
    this.state.auditEvents.set(event.id, copyEvent(event));
    this.state.accessRevision += 1;
    return "updated";
    });
  }

  private activeOwnerCount(workspaceId: string): number {
    return [...this.state.memberships.values()].filter((item) => item.workspaceId === workspaceId && this.isUsableOwner(item)).length;
  }

  private insertAgent(agent: Agent): { created: true; agent: Agent } | { created: false } {
    if (this.state.agents.has(agent.id) || [...this.state.agents.values()].some((existing) =>
      existing.workspaceId === agent.workspaceId && existing.name.toLowerCase() === agent.name.toLowerCase())) return { created: false };
    const copy = { ...agent };
    this.state.agents.set(agent.id, copy);
    return { created: true, agent: { ...copy } };
  }

  private matchesRevision(revision: number | null): boolean {
    return revision === null || (Number.isSafeInteger(revision) && revision === this.state.accessRevision);
  }

  /** Source selection edits can change Refinery eligibility without an IAM revision. */
  citationSourceGuard(c: { documentId: string }) {
    const origin = this.state.documents.get(c.documentId)?.refinerySource;
    if (!origin) return () => true;
    const source = this.state.sources.get(origin.sourceId);
    return () => !!source && this.state.sources.get(origin.sourceId) === source;
  }

  /** Called synchronously alongside IAM and provenance validity at disclosure and mutation. */
  citationRetained(c: import("@agentcontext/domain").KnowledgeCitation, mode: "published" | "searchable" | "historical") {
    const chunk = this.state.chunks.get(c.chunkId), document = this.state.documents.get(c.documentId);
    const publication = chunk && this.state.publications.get(chunk.publicationId);
    const collection = this.state.collections.get(c.collectionId);
    return !!(document && publication && collection && chunk && document.status !== "archived" &&
      document.workspaceId === c.workspaceId && collection.workspaceId === c.workspaceId && collection.status === "active" &&
      document.collectionId === c.collectionId && chunk.collectionId === c.collectionId && chunk.documentId === document.id &&
      chunk.workspaceId === c.workspaceId && chunk.revisionId === c.revisionId && publication.revisionId === c.revisionId &&
      publication.documentId === c.documentId && publication.indexingStatus === "indexed" &&
      (publication.status === "published" || (mode !== "published" && publication.status === "superseded")) &&
      (mode === "historical" || document.searchableRevisionId === c.revisionId) &&
      (!document.sourceNote || this.state.quickNotes.get(document.sourceNote.id)?.status === "active"));
  }

  /** IAM covers connector/share/policy grants. These selected knowledge records can change without an IAM write. */
  private ingestionSelectionCurrent(document: KnowledgeDocument) {
    const origin = document.refinerySource;
    if (!origin) return true;
    const session = this.state.refineries.get(origin.sessionId);
    const job = session && this.state.ingestionJobs.get(session.ingestionJobId);
    const source = this.state.sources.get(origin.sourceId);
    const original = job && this.state.ingestionJobSources.get(job.id);
    if (!job || job.sourceId !== origin.sourceId || job.workspaceId !== document.workspaceId || !original || !source) return false;
    const activeNote = (id: string) => {
      const note = this.state.quickNotes.get(id);
      return note?.workspaceId === document.workspaceId && note.status === "active";
    };
    const activeCollection = (id: string) => {
      const collection = this.state.collections.get(id);
      return collection?.workspaceId === document.workspaceId && collection.status === "active";
    };
    for (const selection of [original, source]) {
      if (selection.type === "collection" && !activeCollection(selection.configuration.collectionId)) return false;
      if (selection.type === "quick-notes" && !selection.configuration.noteIds.every(activeNote)) return false;
    }
    return job.snapshotIds.every(id => {
      const snapshot = this.state.sourceSnapshots.get(id);
      if (!snapshot || snapshot.workspaceId !== document.workspaceId || snapshot.sourceId !== origin.sourceId) return false;
      const { kind, resourceId, collectionId, sourceNoteId } = snapshot.metadata;
      if (!resourceId) return false;
      if (kind === "quick-note") return activeNote(resourceId);
      if (kind === "connector") return true;
      const item = this.state.documents.get(resourceId);
      return kind === "document" && item?.workspaceId === document.workspaceId && item.status !== "archived" &&
        item.collectionId === collectionId && activeCollection(item.collectionId) &&
        item.sourceNote?.id === sourceNoteId && (!sourceNoteId || activeNote(sourceNoteId));
    });
  }

  /** Pair this synchronous storage fence with KnowledgeService.citationReadProof for the same document. */
  knowledgeDocumentGuard(expected: KnowledgeDocument) {
    const document = this.state.documents.get(expected.id);
    if (!document || document.workspaceId !== expected.workspaceId || document.organisationId !== expected.organisationId ||
        document.collectionId !== expected.collectionId || document.title !== expected.title ||
        document.searchableRevisionId !== expected.searchableRevisionId) return null;
    const sourceCurrent = this.citationSourceGuard({ documentId: document.id });
    const retained = () => !document.searchableRevisionId || [...this.state.publications.values()].some(p =>
      p.workspaceId === document.workspaceId && p.documentId === document.id && p.revisionId === document.searchableRevisionId &&
      p.indexingStatus === "indexed" && (p.status === "published" || p.status === "superseded"));
    const current = () => this.state.documents.get(document.id) === document && document.status !== "archived" &&
      this.state.collections.get(document.collectionId)?.status === "active" &&
      (!document.sourceNote || this.state.quickNotes.get(document.sourceNote.id)?.status === "active") &&
      sourceCurrent() && this.ingestionSelectionCurrent(document) && retained();
    return current() ? current : null;
  }

  personalCredentialExpiry(id: string) { return this.credentialExpiry.get(id) ?? 0; }

  /** Synthetic upstream observation, unavailable over both transports. */
  async withdrawPersonalResource(connectorId: string, providerResourceId: string, expectedAccessRevision: number) {
    return this.state.write(() => {
      const rows = this.personalInventory.get(connectorId);
      if (!rows || this.state.accessRevision !== expectedAccessRevision || !rows.some(r => r.providerResourceId === providerResourceId)) return false;
      this.personalInventory.set(connectorId, rows.filter(r => r.providerResourceId !== providerResourceId));
      this.state.accessRevision++;
      return true;
    });
  }

  currentAccessRevision() { return this.state.accessRevision; }

  managementScopeCurrent(scope: import("@agentcontext/domain").KnowledgeScope, name: string) {
    const workspace = this.state.workspaces.get(scope.workspaceId);
    if (workspace?.type !== "knowledge" || workspace.status !== "active") return false;
    if (scope.type === "workspace") return workspace.name === name;
    if (scope.type !== "collection") return false;
    const collection = this.state.collections.get(scope.collectionId);
    return collection?.workspaceId === workspace.id && collection.status === "active" && collection.name === name;
  }

  async commitManagementEvent(event: AuditEvent, agent: Agent | null, previousStatus: Agent["status"] | null, apply: (at: string) => boolean,
    boundary?: { timestamp(): string; committed?: (() => undefined) | undefined }) {
    const audit = copyEvent(event);
    const next = agent && structuredClone(agent);
    return this.state.write(() => {
      const workspace = audit.workspaceId && this.state.workspaces.get(audit.workspaceId);
      if (!workspace || workspace.status !== "active" || workspace.type !== "agent") return false;
      this.validateAudit(audit, workspace);
      if (next) {
        const previous = this.state.agents.get(next.id);
        if (next.workspaceId !== workspace.id || (previous?.status ?? null) !== previousStatus ||
          (previous && previous.workspaceId !== workspace.id) || [...this.state.agents.values()].some(a =>
            a.id !== next.id && a.workspaceId === next.workspaceId && a.name.toLowerCase() === next.name.toLowerCase())) return false;
      }
      if (boundary) audit.timestamp = boundary.timestamp();
      if (!apply(audit.timestamp)) return false;
      if (next) this.state.agents.set(next.id, next);
      this.state.auditEvents.set(audit.id, audit);
      boundary?.committed?.();
      if (next || /^(agent:|skill:|tool-policy:)/u.test(audit.action)) this.state.observeAuthorityChange();
      return true;
    });
  }

  commitTrigger(event: AuditEvent, apply: () => boolean) {
    return this.commitMonitoringEvents([event], apply);
  }

  commitMonitoringEvents(events: AuditEvent[], apply: () => boolean) {
    const entries = events.map(copyEvent);
    return this.state.write(() => {
      const id = entries[0]?.workspaceId;
      const workspace = id && this.state.workspaces.get(id);
      if (!workspace) return false;
      this.validateAudits(entries, workspace);
      if (!apply()) return false;
      for (const entry of entries) this.state.auditEvents.set(entry.id, entry);
      if (entries.some(entry => entry.action === "task:blocked" || entry.action === "task:cancel")) this.state.observeAuthorityChange();
      return true;
    });
  }

  commitConnectorGovernance(event: AuditEvent, clock: Clock, apply: (at: number) => boolean, observed?: (event: AuditEvent) => void) {
    const entry = copyEvent(event);
    return this.state.write(() => {
      const workspace = entry.workspaceId && this.state.workspaces.get(entry.workspaceId);
      if (!workspace) return false;
      this.validateAudit(entry, workspace);
      const at = clock.now();
      entry.timestamp = at.toISOString();
      if (!apply(at.getTime())) return false;
      this.state.auditEvents.set(entry.id, entry);
      this.state.accessRevision++;
      try { observed?.(copyEvent(entry)); } catch { /* Mutation and audit have already committed. */ }
      return true;
    });
  }

  commitAwsConnectorEvent(event: AuditEvent, apply: () => AwsWriteFailure | null): AwsWriteFailure | null {
    const entry = copyEvent(event);
    if (!entry.id || this.state.auditEvents.has(entry.id)) throw new Error("Duplicate connector audit event");
    const failure = apply();
    if (failure !== null) return failure;
    this.state.auditEvents.set(entry.id, entry);
    this.state.observeAuthorityChange();
    return null;
  }

  private matchesKnowledgeProof(proof: AuthorisationWriteProof, clock: Clock): boolean {
    const sample = clock.now().getTime();
    const now = proof.validUntil === null ? sample : Math.max(sample, this.observedTime?.() ?? sample);
    return this.matchesRevision(proof.revision) && Number.isFinite(now) &&
      Number.isFinite(proof.evaluatedAt) && now >= proof.evaluatedAt &&
      (proof.validUntil === null || (Number.isFinite(proof.validUntil) &&
        proof.validUntil > proof.evaluatedAt && now < proof.validUntil));
  }

  /** Shared IAM guard for synchronous writes in the offline execution store. */
  isAuthorisationProofCurrent(proof: AuthorisationWriteProof, clock: Clock): boolean {
    return this.matchesKnowledgeProof(proof, clock);
  }

  private validateQuickNote(note: QuickNote): void {
    if (!note.id || !note.workspaceId || !note.createdBy || !note.title || note.title !== note.title.trim() ||
        note.title.length > 200 || note.content.length > 500000 || note.tags.length > 50 ||
        note.tags.some((tag) => !tag || tag !== tag.trim() || tag.length > 50) ||
        !["active", "archived"].includes(note.status) || !Number.isSafeInteger(note.version) || note.version < 1 ||
        !Number.isFinite(Date.parse(note.createdAt)) || !Number.isFinite(Date.parse(note.updatedAt))) {
      throw new Error("Invalid quick note");
    }
  }

  private insertCollection(collection: KnowledgeCollection, beforeInsert?: () => boolean): boolean {
    const workspace = this.state.workspaces.get(collection.workspaceId);
    if (!workspace || workspace.type !== "knowledge" || workspace.organisationId !== collection.organisationId) {
      throw new Error("Knowledge collection has invalid workspace");
    }
    if (!collection.id || !collection.createdBy || !collection.name || collection.name !== collection.name.trim() ||
        collection.name.length > 100 || collection.description.length > 1000 ||
        !["active", "archived"].includes(collection.status) ||
        collection.tags.length > 50 || collection.tags.some((tag) => !tag || tag !== tag.trim() || tag.length > 50) ||
        !Number.isFinite(Date.parse(collection.createdAt)) || !Number.isFinite(Date.parse(collection.updatedAt))) {
      throw new Error("Invalid knowledge collection");
    }
    if (this.state.collections.has(collection.id) || [...this.state.collections.values()].some((item) =>
      item.workspaceId === collection.workspaceId && item.name.toLowerCase() === collection.name.toLowerCase())) return false;
    if (beforeInsert && !beforeInsert()) return false;
    this.state.collections.set(collection.id, { ...collection, tags: [...collection.tags] });
    return true;
  }

  private insertDraftDocument(document: KnowledgeDocument, revision: DocumentRevision, beforeInsert?: () => boolean): boolean {
    const collection = this.state.collections.get(document.collectionId);
    if (!collection || collection.workspaceId !== document.workspaceId || collection.organisationId !== document.organisationId ||
        document.status !== "draft" || document.publishedRevisionId !== null || document.archivedAt !== null ||
        (document.sourceNote !== null && (!document.sourceNote.id || !Number.isSafeInteger(document.sourceNote.version) ||
          document.sourceNote.version < 1 || this.state.quickNotes.get(document.sourceNote.id)?.workspaceId !== document.workspaceId)) ||
        document.currentDraftRevisionId !== revision.id || revision.documentId !== document.id ||
        revision.workspaceId !== document.workspaceId || revision.revisionNumber !== 1 || revision.parentRevisionId !== null ||
        !document.id || !document.createdBy || !document.title || document.title !== document.title.trim() ||
        document.title.length > 200 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(document.slug) || document.slug.length > 200 ||
        document.description.length > 1000 || document.tags.length > 50 ||
        document.tags.some((tag) => !tag || tag !== tag.trim() || tag.length > 50) ||
        !revision.id || !revision.createdBy || revision.markdown.length > 500000 ||
        !/^[a-f0-9]{64}$/.test(revision.contentHash) || revision.changeSummary.length > 1000 ||
        !Number.isFinite(Date.parse(document.createdAt)) || !Number.isFinite(Date.parse(document.updatedAt)) ||
        !Number.isFinite(Date.parse(revision.createdAt))) {
      throw new Error("Invalid knowledge draft fixture or creation");
    }
    if (this.state.documents.has(document.id) || this.state.revisions.has(revision.id) ||
        [...this.state.documents.values()].some((item) => item.collectionId === document.collectionId && item.slug === document.slug)) return false;
    if (beforeInsert && !beforeInsert()) return false;
    this.state.documents.set(document.id, { ...document, tags: [...document.tags] });
    this.state.revisions.set(revision.id, { ...revision, provenance: revision.provenance.map((entry) => ({ ...entry })) });
    return true;
  }

  private preparePublicationInvalidations(workspaceIds: readonly string[], cause: AuditEvent): { review: PublicationReview; audit: AuditEvent }[] {
    const result: { review: PublicationReview; audit: AuditEvent }[] = [];
    for (const review of this.state.publicationReviews.values()) {
      if (!workspaceIds.includes(review.workspaceId) || review.status !== "approved") continue;
      const approval = review.approvals.at(-1);
      if (!approval || !approval.selfApproval || approval.invalidatedAt !== null) continue;
      const id = `invalidate-${approval.id}`;
      if (id.length > 128 || this.state.auditEvents.has(id)) throw new Error("Invalid publication invalidation audit");
      result.push({
        review: { ...review, status: "awaiting-review", version: review.version + 1,
          approvals: review.approvals.map((item) => item.id === approval.id ? { ...item, invalidatedAt: cause.timestamp } : item) },
        audit: { id, organisationId: cause.organisationId, workspaceId: review.workspaceId, actorId: cause.actorId,
          action: "publication:approval:invalidate", resourceType: "publication-review", resourceId: review.id,
          outcome: "success", requestId: cause.requestId, timestamp: cause.timestamp,
          metadata: { reviewerId: approval.reviewerId, authorId: approval.authorId, revisionId: approval.revisionId,
            reviewPolicy: approval.policy, selfApproval: approval.selfApproval } }
      });
    }
    return result;
  }

  private applyPublicationInvalidations(items: { review: PublicationReview; audit: AuditEvent }[]): void {
    for (const item of items) {
      this.state.publicationReviews.set(item.review.id, item.review);
      this.state.auditEvents.set(item.audit.id, item.audit);
    }
  }

  private validateWorkspace(workspace: Workspace): void {
    if (!workspace.id || !workspace.organisationId || !workspace.createdBy || !workspace.name ||
        workspace.name !== workspace.name.trim() || workspace.name.length > 100 || workspace.description.length > 1000 ||
        !WorkspaceTypes.some((type) => type === workspace.type) ||
        !ConnectorAccessModes.some((mode) => mode === workspace.connectorAccessMode) ||
        !PublicationPolicies.some((policy) => policy === workspace.publicationPolicy) ||
        (workspace.status !== "active" && workspace.status !== "archived") ||
        !Number.isFinite(Date.parse(workspace.createdAt)) || !Number.isFinite(Date.parse(workspace.updatedAt))) {
      throw new Error("Invalid workspace");
    }
  }

  private isUsableOwner(membership: WorkspaceMembership): boolean {
    const user = this.state.accounts.get(membership.userId)?.user;
    return membership.status === "active" && membership.role === "owner" &&
      user?.status === "active" && !user.mustChangePassword;
  }

  private validateAudit(event: AuditEvent, workspace: Workspace): void {
    if (!event.id || event.organisationId !== workspace.organisationId || event.workspaceId !== workspace.id ||
        this.state.auditEvents.has(event.id)) throw new Error("Invalid or duplicate audit event");
  }

  private validateAudits(events: readonly AuditEvent[], workspace: Workspace): void {
    if (events.length === 0 || new Set(events.map((event) => event.id)).size !== events.length) {
      throw new Error("Audit events must be nonempty and unique");
    }
    for (const event of events) this.validateAudit(event, workspace);
  }
}
