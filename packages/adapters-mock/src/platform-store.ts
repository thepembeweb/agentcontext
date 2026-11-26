import {
  OrganisationRoles, ResourcePermissionMap, UserStatuses, WorkspaceRoles, WorkspaceTypes,
  type Agent, type AuditEvent, type Connector, type DocumentRevision, type IngestionJob, type IngestionOutput, type KnowledgeCollection, type KnowledgeDocument, type KnowledgeSource, type QuickNote, type SourceSnapshot, type Organisation, type ResourceGrant, type User, type Workspace,
  type WorkspaceMembership, type WorkspaceRole, type RefineryRecord
} from "@agentcontext/domain";
import type {
  AccessRevision, AccountRecord, AgentReader, AgentTransactions, MembershipRepository, OrganisationRepository, PlatformTransactions, PlatformWriteResult,
  AuthorisationWriteProof, Clock, DurableIdentityRepository, DurableIdentityState, IngestionDirectory, IngestionTransactions, KnowledgeReader, KnowledgeTransactions, ResourceGrantRepository, SourceDirectory, SourceSyncCommit, SourceTransactions, UserTransactions, WorkspaceDirectory, RefineryDirectory, RefineryTransactions
} from "@agentcontext/ports";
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

export class InMemoryPlatformStore extends InMemoryIdentityStore implements PlatformTransactions, AgentTransactions, UserTransactions, KnowledgeTransactions, SourceTransactions, IngestionTransactions, RefineryTransactions {
  constructor(durable?: { repository: DurableIdentityRepository; snapshot: DurableIdentityState }) {
    super();
    this.state.durable = durable ?? null;
  }
  readonly access: AccessRevision = { current: async () => this.state.accessRevision };
  readonly organisations: OrganisationRepository = {
    findById: async (id) => {
      const item = this.state.organisations.get(id);
      return item ? { ...item } : null;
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

  readonly sources: SourceDirectory = {
    findConnector: async (workspaceId, id) => {
      const item = this.state.connectors.get(id);
      return item?.workspaceId === workspaceId ? structuredClone(item) : null;
    },
    listConnectors: async (workspaceId) => [...this.state.connectors.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => structuredClone(item)),
    findSource: async (workspaceId, id) => {
      const item = this.state.sources.get(id);
      return item?.workspaceId === workspaceId ? structuredClone(item) : null;
    },
    listSources: async (workspaceId) => [...this.state.sources.values()]
      .filter((item) => item.workspaceId === workspaceId).map((item) => structuredClone(item)),
    listSnapshots: async (workspaceId, sourceId) => [...this.state.sourceSnapshots.values()]
      .filter((item) => item.workspaceId === workspaceId && item.sourceId === sourceId).map((item) => structuredClone(item))
  };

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
        if (next.credentialReference !== null || !["confluence", "jira", "github"].includes(next.provider) ||
            !["active", "disabled"].includes(next.status) || next.configuration.accountLabel.length > 200 ||
            (before && (!("provider" in before) || before.provider !== next.provider ||
              before.credentialReference !== next.credentialReference || before.status === "disabled"))) return "conflict";
      } else {
        if (before && ("provider" in before || next.type !== before.type || next.syncStatus !== before.syncStatus ||
            next.lastSyncedAt !== before.lastSyncedAt || next.lastSuccessfulSyncAt !== before.lastSuccessfulSyncAt)) return "conflict";
        if (next.type === "collection") {
          if (this.state.collections.get(next.configuration.collectionId)?.workspaceId !== next.workspaceId) return "not_found";
        } else if (next.type === "quick-notes") {
          if (!next.configuration.noteIds.length || new Set(next.configuration.noteIds).size !== next.configuration.noteIds.length ||
              next.configuration.noteIds.some((id) => this.state.quickNotes.get(id)?.workspaceId !== next.workspaceId)) return "not_found";
        } else {
          const connector = this.state.connectors.get(next.connectorId);
          const provider = next.type === "git" ? "github" : next.type;
          if (!connector || connector.workspaceId !== next.workspaceId) return "not_found";
          if (connector.provider !== provider || connector.status !== "active") return "conflict";
        }
      }
      this.validateAudit(event, workspace);
      if (!this.matchesKnowledgeProof(auth, clock)) return "stale_authorisation";
      records.set(next.id, next);
      this.state.auditEvents.set(event.id, event);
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
      this.state.documents.set(next.id, next);
      this.state.auditEvents.set(event.id, event);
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
    this.state.organisations.set(organisation.id, { ...organisation });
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
        workspace.createdBy !== stored.createdBy || workspace.createdAt !== stored.createdAt) {
      throw new Error("Workspace identity cannot be changed");
    }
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
        this.state.connectors.get(grant.resourceId)?.workspaceId !== workspace.id) return "not_found";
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

  private matchesKnowledgeProof(proof: AuthorisationWriteProof, clock: Clock): boolean {
    const now = clock.now().getTime();
    return this.matchesRevision(proof.revision) && Number.isFinite(now) &&
      Number.isFinite(proof.evaluatedAt) && now >= proof.evaluatedAt &&
      (proof.validUntil === null || (Number.isFinite(proof.validUntil) &&
        proof.validUntil > proof.evaluatedAt && now < proof.validUntil));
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

  private validateWorkspace(workspace: Workspace): void {
    if (!workspace.id || !workspace.organisationId || !workspace.createdBy || !workspace.name ||
        workspace.name !== workspace.name.trim() || workspace.name.length > 100 || workspace.description.length > 1000 ||
        !WorkspaceTypes.some((type) => type === workspace.type) ||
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
