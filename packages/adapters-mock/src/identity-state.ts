import type {
  Agent, AuditEvent, Connector, ConnectorInstallation, ConnectorResource, ConnectorWorkspaceShare, DocumentRevision, IngestionJob, IngestionOutput, KnowledgeCollection, KnowledgeDocument, KnowledgeSource, QuickNote, SourceSnapshot, Organisation, ResourceGrant, Session, Workspace, WorkspaceMembership, RefineryRecord, Publication, PublicationReview, KnowledgeChunk, EvaluationDataset, EvaluationRun
} from "@agentcontext/domain";
import type { AccountRecord, DurableIdentityRepository, DurableIdentityState } from "@agentcontext/ports";

export class IdentityState {
  private writeTail: Promise<void> = Promise.resolve();
  durable: { repository: DurableIdentityRepository; snapshot: DurableIdentityState } | null = null;
  accessRevision = 0;
  observeAuthorityChange: () => void = () => {};
  readonly accounts = new Map<string, AccountRecord>();
  readonly emails = new Map<string, string>();
  readonly sessions = new Map<string, Session>();
  readonly organisations = new Map<string, Organisation>();
  readonly workspaces = new Map<string, Workspace>();
  readonly memberships = new Map<string, WorkspaceMembership>();
  readonly grants = new Map<string, ResourceGrant>();
  readonly auditEvents = new Map<string, AuditEvent>();
  readonly agents = new Map<string, Agent>();
  readonly collections = new Map<string, KnowledgeCollection>();
  readonly documents = new Map<string, KnowledgeDocument>();
  readonly revisions = new Map<string, DocumentRevision>();
  readonly publicationReviews = new Map<string, PublicationReview>();
  readonly publications = new Map<string, Publication>();
  readonly chunks = new Map<string, KnowledgeChunk>();
  readonly evaluationDatasets = new Map<string, EvaluationDataset[]>();
  readonly evaluationRuns = new Map<string, EvaluationRun>();
  readonly quickNotes = new Map<string, QuickNote>();
  readonly connectors = new Map<string, Connector>();
  readonly connectorInstallations = new Map<string, ConnectorInstallation>();
  readonly connectorResources = new Map<string, ConnectorResource>();
  readonly connectorShares = new Map<string, ConnectorWorkspaceShare>();
  readonly policyRestrictedConnectors = new Set<string>();
  readonly sources = new Map<string, KnowledgeSource>();
  readonly sourceSnapshots = new Map<string, SourceSnapshot>();
  readonly ingestionJobs = new Map<string, IngestionJob>();
  readonly ingestionJobSources = new Map<string, KnowledgeSource>();
  readonly ingestionOutputs = new Map<string, IngestionOutput>();
  readonly refineries = new Map<string, RefineryRecord>();

  async write<T>(operation: () => T | Promise<T>): Promise<T> {
    const previous = this.writeTail;
    let release!: () => void;
    this.writeTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const revision = this.accessRevision;
    try { return await operation(); } finally {
      try { if (revision !== this.accessRevision) this.observeAuthorityChange(); }
      finally { release(); }
    }
  }

  async persistAccount(account: AccountRecord, ownershipEvent?: AuditEvent): Promise<AuditEvent | undefined> {
    const durable = this.durable;
    if (!durable) return undefined;
    const existing = durable.snapshot.accounts.some((item) => item.user.id === account.user.id);
    if (!existing && account.user.organisationRole !== "organisation-owner") return undefined;
    const accounts = durable.snapshot.accounts.filter((item) => item.user.id !== account.user.id);
    accounts.push({ user: { ...account.user }, credential: { ...account.credential } });
    const event = ownershipEvent ? {
      ...ownershipEvent, id: `owner-audit-${durable.snapshot.ownershipAudit.length + 1}`,
      metadata: { ...ownershipEvent.metadata }
    } : undefined;
    const snapshot: DurableIdentityState = {
      organisation: { ...durable.snapshot.organisation },
      accounts,
      ownershipAudit: event ? [...durable.snapshot.ownershipAudit, event] : durable.snapshot.ownershipAudit
    };
    await durable.repository.save(snapshot);
    durable.snapshot = snapshot;
    return event;
  }
}
