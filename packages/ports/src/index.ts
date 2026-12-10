import type {
  Agent, AuditEvent, Connector, ConnectorInstallation, ConnectorResource, ConnectorWorkspaceShare, DemoPrincipal, DocumentRevision, IngestionJob, IngestionOutput, KnowledgeCollection, KnowledgeDocument, KnowledgeSource, QuickNote, SourceSnapshot, Organisation, Permission, ResourceGrant, ResourceType, Session, User,
  UserCredential, Workspace, WorkspaceMembership, WorkspaceRole, RefineryRecord, PublicationPolicy, Publication, PublicationReview, KnowledgeChunk,
  EvaluationDataset, EvaluationRun, PublicationTransition
} from "@agentcontext/domain";

export type * from "./trigger";
export type * from "./task-notifications";
export type * from "./scout";
export type * from "./artifact";
export type * from "./approval";
export type * from "./agent-evaluation";
export type * from "./tool-policy";
export type * from "./agent-composition";
export type * from "./model-gateway";
export type * from "./confluence-publication-review";

export interface AgentReader {
  listByWorkspace(workspaceId: string): Promise<readonly Agent[]>;
}

export interface KnowledgeDirectory {
  findCollection(workspaceId: string, collectionId: string): Promise<KnowledgeCollection | null>;
  findDocument(workspaceId: string, documentId: string): Promise<KnowledgeDocument | null>;
  findQuickNote(workspaceId: string, noteId: string): Promise<QuickNote | null>;
}

export interface KnowledgeReader extends KnowledgeDirectory {
  listCollections(workspaceId: string): Promise<readonly KnowledgeCollection[]>;
  listDocuments(workspaceId: string): Promise<readonly KnowledgeDocument[]>;
  listRevisions(workspaceId: string, documentId: string): Promise<readonly DocumentRevision[]>;
  listQuickNotes(workspaceId: string): Promise<readonly QuickNote[]>;
}

export interface PublicationDirectory {
  listReviews(workspaceId: string): Promise<readonly PublicationReview[]>;
  findReview(workspaceId: string, reviewId: string): Promise<PublicationReview | null>;
  listPublications(workspaceId: string, documentId: string): Promise<readonly Publication[]>;
  listAllPublications(workspaceId: string,documentIds?: readonly string[]): Promise<readonly Publication[]>;
}

export interface RetrievalDirectory {
  /** Search candidates may be incomplete while retained citation records remain available. */
  listSearchCandidates?(workspaceId: string, publicationIds?: readonly string[]): Promise<readonly KnowledgeChunk[]>;
  listChunks(workspaceId: string, filter?: { chunkIds?: readonly string[]; documentIds?: readonly string[] }): Promise<readonly KnowledgeChunk[]>;
}

export interface EvaluationDirectory {
  listDatasets(workspaceId: string): Promise<readonly EvaluationDataset[]>;
  listDatasetVersions(workspaceId: string, datasetId: string): Promise<readonly EvaluationDataset[]>;
  findDataset(workspaceId: string, datasetId: string, version?: number): Promise<EvaluationDataset | null>;
  listRuns(workspaceId: string): Promise<readonly EvaluationRun[]>;
}

export interface EvaluationTransactions {
  /** Atomically insert the dataset with audit under a current unexpired proof. */
  createEvaluationDataset(dataset: EvaluationDataset, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  /** Append a new immutable dataset version if the expected latest version is still current. */
  updateEvaluationDataset(previous: EvaluationDataset, updated: EvaluationDataset, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  /** Compare the dataset snapshot used by the run, then insert the completed run and audit atomically. */
  recordEvaluationRun(run: EvaluationRun, dataset: EvaluationDataset, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
}

export interface PublicationCommit extends PublicationTransition {
  reviewAuthorizationId?: string;
  proof: AuthorisationWriteProof;
}

export interface PublicationTransactions {
  readonly resumableIndexing?: boolean;
  readonly productionIndexing?: boolean;
  commitReview(commit: PublicationCommit, clock: Clock): Promise<PlatformWriteResult>;
  indexPublication(publication: Publication, document: KnowledgeDocument, proof: AuthorisationWriteProof,
    clock: Clock): Promise<PlatformWriteResult>;
  archivePublication(previous: Publication, document: KnowledgeDocument, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
}

export interface KnowledgeTransactions {
  /** Validate the proof against the injected clock inside the atomic commit, then write data and audit. */
  createCollection(collection: KnowledgeCollection, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  /** Atomically insert the initial draft and immutable revision with audit, or leave all state unchanged. */
  createDocumentDraft(document: KnowledgeDocument, initialRevision: DocumentRevision, audit: readonly AuditEvent[],
    proof: AuthorisationWriteProof, clock: Clock, sourceNote?: QuickNote): Promise<PlatformWriteResult>;
  createQuickNote(note: QuickNote, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  updateQuickNote(previous: QuickNote, updated: QuickNote, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  /** Compare the full stored collection snapshot and commit its metadata or archive state with audit. */
  updateCollection(previous: KnowledgeCollection, updated: KnowledgeCollection, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  /** Compare the current draft and document snapshot, then append a new immutable revision and audit atomically. */
  saveDocument(previous: KnowledgeDocument, updated: KnowledgeDocument, next: DocumentRevision,
    audit: readonly AuditEvent[], proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  /** Compare the document snapshot before archiving; revisions remain unchanged. */
  archiveDocument(previous: KnowledgeDocument, updated: KnowledgeDocument, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
}

export interface SourceDirectory {
  findConnector(workspaceId: string, id: string): Promise<Connector | null>;
  listConnectors(workspaceId: string): Promise<readonly Connector[]>;
  listOrganisationConnectors(organisationId: string): Promise<readonly Connector[]>;
  findConnectorInstallation(connectorId: string): Promise<ConnectorInstallation | null>;
  listConnectorResources(connectorId: string): Promise<readonly ConnectorResource[]>;
  listConnectorShares(connectorId: string): Promise<readonly ConnectorWorkspaceShare[]>;
  listSharedResources(workspaceId: string, connectorId: string): Promise<readonly ConnectorResource[]>;
  requiresActiveConnectorForDerivedContent(workspaceId: string, id: string): Promise<boolean>;
  findSource(workspaceId: string, id: string): Promise<KnowledgeSource | null>;
  listSources(workspaceId: string): Promise<readonly KnowledgeSource[]>;
  listSnapshots(workspaceId: string, sourceId: string): Promise<readonly SourceSnapshot[]>;
}

export interface SourceSyncCommit {
  previous: KnowledgeSource;
  updated: KnowledgeSource;
  connector: Connector | null;
  documents: readonly KnowledgeDocument[];
  notes: readonly QuickNote[];
  expectedSnapshotIds: readonly string[];
  snapshots: readonly SourceSnapshot[];
  repositoryAcquisition?: import("@agentcontext/domain").RepositoryAcquisition;
  confluenceAcquisition?: import("@agentcontext/domain").ConfluenceAcquisition;
  job: IngestionJob | null;
  audit: AuditEvent;
  proof: AuthorisationWriteProof;
}

export interface SourceTransactions {
  createConnector(connector: Connector, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  updateConnector(previous: Connector, updated: Connector, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  createOrganisationConnector(connector: Connector, installation: ConnectorInstallation, resources: readonly ConnectorResource[], audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  saveConnectorShare(previous: ConnectorWorkspaceShare | null, updated: ConnectorWorkspaceShare, audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  createSource(source: KnowledgeSource, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  updateSource(previous: KnowledgeSource, updated: KnowledgeSource, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  commitSourceSync(commit: SourceSyncCommit, clock: Clock): Promise<PlatformWriteResult>;
}

export interface IngestionDirectory {
  listJobs(workspaceId: string): Promise<readonly IngestionJob[]>;
  findJob(workspaceId: string, jobId: string): Promise<IngestionJob | null>;
  findJobSource(workspaceId: string, jobId: string): Promise<KnowledgeSource | null>;
  findOutput(workspaceId: string, jobId: string): Promise<IngestionOutput | null>;
}

export interface IngestionTransactions {
  updateJob(previous: IngestionJob, updated: IngestionJob, source: KnowledgeSource, snapshots: readonly SourceSnapshot[],
    output: IngestionOutput | null, audit: AuditEvent, proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  failRunningJob(previous: IngestionJob, updated: IngestionJob, audit: AuditEvent): Promise<PlatformWriteResult>;
}

export interface RefineryDirectory {
  list(workspaceId: string): Promise<readonly RefineryRecord[]>;
  find(workspaceId: string, sessionId: string): Promise<RefineryRecord | null>;
}

export interface RefineryTransactions {
  saveRefinery(previous: RefineryRecord | null, updated: RefineryRecord, job: IngestionJob,
    source: KnowledgeSource, snapshots: readonly SourceSnapshot[], audit: AuditEvent,
    proof: AuthorisationWriteProof, clock: Clock): Promise<PlatformWriteResult>;
  convertRefinery(previous: RefineryRecord, updated: RefineryRecord, document: KnowledgeDocument,
    revision: DocumentRevision, audit: readonly AuditEvent[], proof: AuthorisationWriteProof,
    clock: Clock): Promise<PlatformWriteResult>;
}

export interface AgentRepository extends AgentReader {
  /** Atomically insert only if the case-insensitive name is unique within the workspace. */
  createUnique(agent: Agent): Promise<{ created: true; agent: Agent } | { created: false }>;
}

export interface AgentTransactions {
  /** Atomically compare policy state, enforce name uniqueness, and append the creation audit event. */
  createAgent(agent: Agent, audit: AuditEvent, revision: number): Promise<PlatformWriteResult>;
}

export interface WorkspaceRepository {
  exists(workspaceId: string): Promise<boolean>;
}

export interface Authorization {
  allows(principal: DemoPrincipal, workspaceId: string, action: "read" | "create"): Promise<boolean>;
}

export type { ConnectorGovernanceDirectory, ConnectorGovernanceMutation } from "./connector-governance";
export type { MigrationUndo, ResourceGroupRepository } from "./connector-management";

export interface AuthorisationRequest {
  principalId: string;
  organisationId: string;
  workspaceId?: string;
  action: Permission;
  /** Must be loaded from a trusted repository, never constructed from an unchecked client request. */
  resource?: { id: string; workspaceId: string; type: ResourceType };
  /** For a knowledge document, its collection resolved from trusted storage. */
  parentResource?: { id: string; workspaceId: string; type: "knowledge-collection" };
  /** Source note resolved from trusted document storage; its read permission is mandatory. */
  sourceResource?: { id: string; workspaceId: string; type: "quick-note" | "knowledge-source" };
  /** Internal, trusted indication that this operation uses a workspace-owned connector. */
  independentConnectorUse?: boolean;
  /** Require the trusted connector backing historical content to remain active. */
  connectorMustBeActive?: boolean;
  /** Trusted shared-resource ID resolved from a source or immutable snapshot. */
  connectorResourceId?: string;
  connectorUse?: import("@agentcontext/domain").ConnectorUse;
  /** Internal, trusted indication that this operation selects Independent mode. */
  selectIndependentMode?: boolean;
  requestId: string;
}

export interface AuthorisationDecision {
  allowed: boolean;
  reasonCode: string;
  policyVersion: string;
}

/** Internal proof from an authorised snapshot; validUntil is exclusive, in epoch milliseconds. */
export interface AuthorisationWriteProof {
  revision: number;
  evaluatedAt: number;
  validUntil: number | null;
}

export interface ResourceScope {
  resource: NonNullable<AuthorisationRequest["resource"]>;
  parentResource?: NonNullable<AuthorisationRequest["parentResource"]>;
  sourceResource?: NonNullable<AuthorisationRequest["sourceResource"]>;
  independentConnectorUse?: boolean;
  connectorMustBeActive?: boolean;
  connectorResourceId?: string;
  connectorUse?: import("@agentcontext/domain").ConnectorUse;
}

export interface AuthorisationService {
  evaluate(request: AuthorisationRequest): Promise<AuthorisationDecision>;
  /** Non-auditing decision and expiry from a revision-consistent policy snapshot. */
  evaluateWithValidity(request: AuthorisationRequest): Promise<{
    decision: AuthorisationDecision; revision: number; evaluatedAt: number; validUntil: number | null;
  }>;
  /** Non-auditing filtering only. Resolve each scope from trusted storage and re-evaluate before returning protected data. */
  evaluateResources(request: Omit<AuthorisationRequest, "resource" | "parentResource" | "sourceResource"> & { workspaceId: string },
    resources: readonly ResourceScope[]): Promise<{ revision: number; decisions: readonly AuthorisationDecision[] }>;
  require(request: AuthorisationRequest): Promise<number>;
  requireForWrite(request: AuthorisationRequest): Promise<AuthorisationWriteProof>;
  requireResourceScope(request: AuthorisationRequest): Promise<number>;
}

export interface AccessRevision {
  /** Changes whenever account, organisation, workspace, membership or grant policy state changes. */
  current(): Promise<number>;
}

export * from "./aws-connector";
export * from "./production-retrieval";

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, passwordHash: string): Promise<boolean>;
}

export interface SessionTokenProvider {
  issue(): Promise<{ token: string; tokenHash: string }>;
  hash(token: string): Promise<string>;
  verify(token: string, tokenHash: string): Promise<boolean>;
}

export interface SessionRepository {
  /** Atomically enforce uniqueness of both session ID and secret hash. */
  create(session: Session): Promise<boolean>;
  /** Read the current account for this exact active session and credential version. */
  currentUser?(expected: Session, now: Date): User | null;
  findActiveBySecretHash(secretHash: string, now: Date): Promise<Session | null>;
  touch(id: string, now: Date): Promise<Session | null>;
  revoke(id: string, now: Date): Promise<boolean>;
  revokeForUser(userId: string, now: Date): Promise<number>;
}

export interface AccountRecord {
  user: User;
  credential: UserCredential;
}

export interface DurableIdentityState {
  organisation: Organisation;
  accounts: readonly AccountRecord[];
  ownershipAudit: readonly AuditEvent[];
}

export interface DurableIdentityRepository {
  load(): Promise<DurableIdentityState>;
  /** Atomically replace the complete validated identity snapshot or leave it unchanged. */
  save(snapshot: DurableIdentityState): Promise<void>;
}

export interface AccountRepository {
  /** Atomically create the account and credential, enforcing globally unique normalized email and user ID. */
  create(account: AccountRecord): Promise<boolean>;
  findById(userId: string): Promise<AccountRecord | null>;
  findByEmail(email: string): Promise<AccountRecord | null>;
  listUsersByOrganisation(organisationId: string): Promise<readonly User[]>;
}

export interface AuditEventRepository {
  append(event: AuditEvent): Promise<void>;
  listByOrganisation(organisationId: string): Promise<readonly AuditEvent[]>;
}

export interface PasswordRotationRepository {
  /** Atomically change the credential, revoke prior sessions and insert the replacement session. */
  rotatePassword(userId: string, currentSessionId: string, expectedVersion: number, passwordHash: string, replacement: Session, now: Date): Promise<boolean>;
}

export interface AuthenticatedSessionRepository {
  /** Atomically validate account state, persist any durable last-login update, rotate the previous session and insert the new session. */
  createAuthenticatedSession(userId: string, credentialVersion: number, session: Session, previousSessionId: string | null, now: Date): Promise<User | null>;
}

export interface LoginThrottle {
  /** Atomically consume one attempt for a trusted client key in a bounded window. */
  consume(clientKey: string, now: Date): Promise<boolean>;
  clear(clientKey: string): Promise<void>;
}

export interface OrganisationRepository {
  findById(id: string): Promise<Organisation | null>;
}

export interface WorkspaceDirectory {
  findById(id: string): Promise<Workspace | null>;
  listByOrganisation(organisationId: string): Promise<readonly Workspace[]>;
}

export interface MembershipRepository {
  findByWorkspaceAndUser(workspaceId: string, userId: string): Promise<WorkspaceMembership | null>;
  listByWorkspace(workspaceId: string): Promise<readonly WorkspaceMembership[]>;
}

export interface ResourceGrantRepository {
  listByWorkspace(workspaceId: string): Promise<readonly ResourceGrant[]>;
}

export type PlatformWriteResult = "created" | "updated" | "not_found" | "conflict" | "archived" | "last_owner" | "stale_authorisation";

export interface PlatformTransactions {
  /** Null revision is reserved for trusted scenario seeding. Normal writes must pass an authorisation revision. */
  createWorkspace(workspace: Workspace, owner: WorkspaceMembership, audit: readonly AuditEvent[], revision: number | null): Promise<PlatformWriteResult>;
  /** Compare the stored workspace snapshot and reject connector mode changes with incompatible bindings atomically. */
  updateWorkspace(workspace: Workspace, previous: Workspace, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult>;
  updateConnectorPolicy(organisationId: string, previous: boolean, next: boolean, audit: AuditEvent, revision: number,
    change?: { restrictions?: import("@agentcontext/domain").ConnectorRestrictions | undefined; allowIndependentJiraTaskCreation?: boolean | undefined; expectedRevision: number },
    current?: () => boolean): Promise<PlatformWriteResult>;
  updateOrganisationPublicationPolicy(organisationId: string, previous: boolean, next: boolean, audit: AuditEvent, revision: number): Promise<PlatformWriteResult>;
  updateWorkspacePublicationPolicy(workspaceId: string, previous: PublicationPolicy, next: PublicationPolicy, audit: AuditEvent, revision: number): Promise<PlatformWriteResult>;
  addMember(membership: WorkspaceMembership, account: AccountRecord | null, audit: readonly AuditEvent[], revision: number | null): Promise<PlatformWriteResult>;
  changeMemberRole(workspaceId: string, membershipId: string, role: WorkspaceRole, now: Date, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult>;
  removeMember(workspaceId: string, membershipId: string, now: Date, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult>;
  /** The caller must verify that the resource exists in this workspace before adding a grant. */
  addGrant(grant: ResourceGrant, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult>;
  removeGrant(workspaceId: string, grantId: string, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult>;
}

export interface UserTransactions {
  /** Atomically compare policy and user snapshots, preserve active owners, revoke sessions and append audit. */
  updateUser(previous: User, updated: User, passwordHash: string | null, revokeSessions: boolean,
    now: Date, audit: AuditEvent, revision: number): Promise<PlatformWriteResult>;
}
export * from "./lambda-tools";
