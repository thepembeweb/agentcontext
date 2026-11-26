import type {
  Agent, AuditEvent, DemoPrincipal, Organisation, Permission, ResourceGrant, ResourceType, Session, User,
  UserCredential, Workspace, WorkspaceMembership, WorkspaceRole
} from "@agentcontext/domain";

export interface AgentReader {
  listByWorkspace(workspaceId: string): Promise<readonly Agent[]>;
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

export interface AuthorisationRequest {
  principalId: string;
  organisationId: string;
  workspaceId?: string;
  action: Permission;
  /** Must be loaded from a trusted repository, never constructed from an unchecked client request. */
  resource?: { id: string; workspaceId: string; type: ResourceType };
  requestId: string;
}

export interface AuthorisationDecision {
  allowed: boolean;
  reasonCode: string;
  policyVersion: string;
}

export interface AuthorisationService {
  evaluate(request: AuthorisationRequest): Promise<AuthorisationDecision>;
  require(request: AuthorisationRequest): Promise<number>;
  requireResourceScope(request: AuthorisationRequest): Promise<number>;
}

export interface AccessRevision {
  /** Changes whenever account, organisation, workspace, membership or grant policy state changes. */
  current(): Promise<number>;
}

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
  /** Update or archive only if the stored workspace still matches the supplied snapshot. */
  updateWorkspace(workspace: Workspace, previous: Workspace, audit: AuditEvent, revision: number | null): Promise<PlatformWriteResult>;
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
