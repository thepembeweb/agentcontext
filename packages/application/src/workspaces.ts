import { ConnectorAccessModes, Permissions, PublicationPolicies, WorkspaceRoles, WorkspaceTypes, type ConnectorAccessMode, type Permission, type PublicationPolicy, type User, type Workspace, type WorkspaceMembership, type WorkspaceRole, type WorkspaceType } from "@agentcontext/domain";
import type {
  AccessRevision, AccountRecord, AccountRepository, AuthorisationService, Clock, IdGenerator, MembershipRepository,
  OrganisationRepository, PasswordHasher, PlatformTransactions, PlatformWriteResult, SessionTokenProvider, WorkspaceDirectory
} from "@agentcontext/ports";
import type { AuditInput, AuditService } from "./audit";

export class PlatformNotFoundError extends Error {}
export class PlatformConflictError extends Error {}
export class PlatformInvalidInputError extends Error {}

export interface RequestActor {
  principalId: string;
  organisationId: string;
  requestId: string;
}

export class WorkspaceService {
  constructor(private readonly deps: {
    accounts: AccountRepository;
    workspaces: WorkspaceDirectory;
    memberships: MembershipRepository;
    organisations: OrganisationRepository;
    access: AccessRevision;
    transactions: PlatformTransactions;
    authorisation: AuthorisationService;
    hasher: PasswordHasher;
    tokens: SessionTokenProvider;
    clock: Clock;
    ids: IdGenerator;
    audit: AuditService;
  }) {}

  async list(actor: RequestActor): Promise<readonly (Workspace & { access: {
    membershipRole: WorkspaceRole | null; canAdminister: boolean; canAccessResources: boolean; independentConnectorsAllowed: boolean; effectivePublicationPolicy: PublicationPolicy; permissions: Permission[];
  } })[]> {
    const revision = await this.deps.access.current();
    const workspaces = await this.deps.workspaces.listByOrganisation(actor.organisationId);
    const organisation = await this.deps.organisations.findById(actor.organisationId);
    if (!organisation) throw new PlatformNotFoundError("Organisation not found");
    const result = await Promise.all(workspaces.map(async (workspace) => {
      const membership = await this.deps.memberships.findByWorkspaceAndUser(workspace.id, actor.principalId);
      const decisions = await Promise.all(Permissions.map((action) =>
        this.deps.authorisation.evaluate({ ...actor, workspaceId: workspace.id, action })));
      const permissions = Permissions.filter((_action, index) => decisions[index]?.allowed);
      if (!permissions.includes("workspace:read")) return null;
      const membershipRole = membership?.status === "active" ? membership.role : null;
      return { ...workspace, access: {
        membershipRole, canAdminister: permissions.includes("membership:read") || permissions.includes("workspace:update"),
        canAccessResources: membershipRole !== null, independentConnectorsAllowed: organisation.connectorPolicy.allowIndependentConnectors,
        effectivePublicationPolicy: organisation.publicationPolicy.requireIndependentReview ? "require-independent-reviewer" as const : workspace.publicationPolicy, permissions
      } };
    }));
    if (revision !== await this.deps.access.current()) throw new PlatformConflictError("Access changed; retry");
    return result.filter((workspace) => workspace !== null);
  }

  async get(actor: RequestActor, workspaceId: string): Promise<Workspace> {
    const workspace = await this.workspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "workspace:read" });
    return workspace;
  }

  async create(actor: RequestActor, input: { name: string; description: string; type: WorkspaceType; connectorAccessMode?: ConnectorAccessMode | undefined }): Promise<Workspace> {
    const revision = await this.deps.authorisation.require({ ...actor, action: "organisation:workspace:create",
      selectIndependentMode: input.connectorAccessMode === "independent" });
    this.validateName(input.name, input.description);
    if (!WorkspaceTypes.some((type) => type === input.type)) throw new PlatformInvalidInputError("Invalid workspace type");
    const connectorAccessMode = input.connectorAccessMode ?? "managed";
    if (!ConnectorAccessModes.some((mode) => mode === connectorAccessMode)) throw new PlatformInvalidInputError("Invalid connector access mode");
    const timestamp = this.deps.clock.now().toISOString();
    const workspace: Workspace = {
      id: this.deps.ids.next("workspace"), organisationId: actor.organisationId, name: input.name.trim(),
      description: input.description, type: input.type, connectorAccessMode,
      publicationPolicy: connectorAccessMode === "managed" ? "require-independent-reviewer" : "allow-owner-self-approval",
      status: "active", createdBy: actor.principalId,
      createdAt: timestamp, updatedAt: timestamp
    };
    const membership: WorkspaceMembership = {
      id: this.deps.ids.next("membership"), workspaceId: workspace.id, userId: actor.principalId, role: "owner",
      status: "active", createdBy: actor.principalId, createdAt: timestamp, updatedAt: timestamp
    };
    const audit = [
      this.event(actor, workspace.id, "workspace:create", "workspace", workspace.id, { workspaceType: workspace.type, connectorAccessMode }),
      this.event(actor, workspace.id, "membership:add", "membership", membership.id, { role: membership.role })
    ];
    this.checkWrite(await this.deps.transactions.createWorkspace(workspace, membership, audit, revision), "created");
    return workspace;
  }

  async update(actor: RequestActor, workspaceId: string, input: { name: string; description: string; connectorAccessMode?: ConnectorAccessMode | undefined }): Promise<Workspace> {
    const previous = await this.workspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "workspace:update",
      selectIndependentMode: previous.connectorAccessMode !== "independent" && input.connectorAccessMode === "independent" });
    this.validateName(input.name, input.description);
    const connectorAccessMode = input.connectorAccessMode ?? previous.connectorAccessMode;
    if (!ConnectorAccessModes.some((mode) => mode === connectorAccessMode)) throw new PlatformInvalidInputError("Invalid connector access mode");
    const updated = { ...previous, name: input.name.trim(), description: input.description, connectorAccessMode, updatedAt: this.deps.clock.now().toISOString() };
    this.checkWrite(await this.deps.transactions.updateWorkspace(updated, previous,
      this.event(actor, workspaceId, "workspace:update", "workspace", workspaceId,
        connectorAccessMode !== previous.connectorAccessMode
          ? { previousConnectorAccessMode: previous.connectorAccessMode, connectorAccessMode } : undefined), revision), "updated");
    return updated;
  }

  async archive(actor: RequestActor, workspaceId: string): Promise<Workspace> {
    const previous = await this.workspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "workspace:archive" });
    const updated: Workspace = { ...previous, status: "archived", updatedAt: this.deps.clock.now().toISOString() };
    this.checkWrite(await this.deps.transactions.updateWorkspace(updated, previous,
      this.event(actor, workspaceId, "workspace:archive", "workspace", workspaceId), revision), "updated");
    return updated;
  }

  async updatePublicationPolicy(actor: RequestActor, workspaceId: string,
    input: { policy: PublicationPolicy; expectedPolicy: PublicationPolicy }): Promise<{ configured: PublicationPolicy; effective: PublicationPolicy }> {
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "workspace:publication-policy:manage" });
    const workspace = await this.workspace(workspaceId);
    if (workspace.type !== "knowledge") throw new PlatformNotFoundError("Knowledge workspace not found");
    if (!PublicationPolicies.some((policy) => policy === input.policy)) throw new PlatformInvalidInputError("Invalid publication policy");
    const organisation = await this.deps.organisations.findById(workspace.organisationId);
    if (!organisation) throw new PlatformNotFoundError("Organisation not found");
    this.checkWrite(await this.deps.transactions.updateWorkspacePublicationPolicy(workspaceId, input.expectedPolicy, input.policy,
      this.event(actor, workspaceId, "workspace:publication-policy:update", "workspace", workspaceId,
        { previousPublicationPolicy: input.expectedPolicy, publicationPolicy: input.policy }), revision), "updated");
    return { configured: input.policy, effective: organisation.publicationPolicy.requireIndependentReview
      ? "require-independent-reviewer" : input.policy };
  }

  async listMembers(actor: RequestActor, workspaceId: string): Promise<readonly { membership: WorkspaceMembership; user: User }[]> {
    await this.workspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "membership:read" });
    const members = await this.deps.memberships.listByWorkspace(workspaceId);
    return Promise.all(members.map(async (membership) => {
      const account = await this.deps.accounts.findById(membership.userId);
      if (!account || account.user.organisationId !== actor.organisationId) throw new Error("Invalid membership account");
      return { membership, user: account.user };
    }));
  }

  async addMember(actor: RequestActor, workspaceId: string, emailInput: string, role: WorkspaceRole): Promise<{
    membership: WorkspaceMembership; user: User; temporaryPassword?: string;
  }> {
    await this.workspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "membership:invite" });
    const email = emailInput.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
        !WorkspaceRoles.some((value) => value === role)) throw new PlatformInvalidInputError("Invalid membership input");
    const existing = await this.deps.accounts.findByEmail(email);
    if (existing && existing.user.organisationId !== actor.organisationId) throw new PlatformConflictError("Unable to add this account");
    const timestamp = this.deps.clock.now().toISOString();
    let account: AccountRecord | null = null;
    let temporaryPassword: string | undefined;
    if (!existing) {
      temporaryPassword = (await this.deps.tokens.issue()).token;
      if (temporaryPassword.length < 12 || temporaryPassword.length > 128) {
        throw new Error("Token provider returned an invalid temporary password");
      }
      const user: User = {
        id: this.deps.ids.next("user"), organisationId: actor.organisationId, organisationRole: "organisation-member",
        email, displayName: email.slice(0, email.indexOf("@")).slice(0, 100), status: "invited",
        mustChangePassword: true, createdAt: timestamp, updatedAt: timestamp, lastLoginAt: null
      };
      account = {
        user, credential: {
          userId: user.id, passwordHash: await this.deps.hasher.hash(temporaryPassword),
          passwordChangedAt: timestamp, credentialVersion: 1
        }
      };
    }
    const user = (existing ?? account)?.user;
    if (!user) throw new Error("Membership account was not prepared");
    const previous = await this.deps.memberships.findByWorkspaceAndUser(workspaceId, user.id);
    const membership: WorkspaceMembership = previous ? {
      ...previous, role, status: "active", updatedAt: timestamp
    } : {
      id: this.deps.ids.next("membership"), workspaceId, userId: user.id, role, status: "active",
      createdBy: actor.principalId, createdAt: timestamp, updatedAt: timestamp
    };
    const events = [this.event(actor, workspaceId, "membership:add", "membership", membership.id, { role })];
    if (account) events.push(this.event(actor, workspaceId, "user:provision", "user", user.id));
    this.checkWrite(await this.deps.transactions.addMember(membership, account, events, revision), "created");
    return { membership, user, ...(temporaryPassword ? { temporaryPassword } : {}) };
  }

  async changeMemberRole(actor: RequestActor, workspaceId: string, membershipId: string, role: WorkspaceRole): Promise<void> {
    await this.workspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "membership:update" });
    if (!WorkspaceRoles.some((value) => value === role)) throw new PlatformInvalidInputError("Invalid workspace role");
    this.checkWrite(await this.deps.transactions.changeMemberRole(workspaceId, membershipId, role, this.deps.clock.now(),
      this.event(actor, workspaceId, "membership:update", "membership", membershipId, { role }), revision), "updated");
  }

  async removeMember(actor: RequestActor, workspaceId: string, membershipId: string): Promise<void> {
    await this.workspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "membership:remove" });
    this.checkWrite(await this.deps.transactions.removeMember(workspaceId, membershipId, this.deps.clock.now(),
      this.event(actor, workspaceId, "membership:remove", "membership", membershipId), revision), "updated");
  }

  private async workspace(id: string): Promise<Workspace> {
    const workspace = await this.deps.workspaces.findById(id);
    if (!workspace) throw new PlatformNotFoundError("Workspace not found");
    return workspace;
  }

  private validateName(name: string, description: string): void {
    if (!name.trim() || name.trim().length > 100 || description.length > 1000) {
      throw new PlatformInvalidInputError("Invalid workspace details");
    }
  }

  private checkWrite(result: PlatformWriteResult, success: "created" | "updated"): void {
    if (result === success) return;
    if (result === "not_found") throw new PlatformNotFoundError("Requested record not found");
    if (result === "last_owner") throw new PlatformConflictError("The final active workspace owner cannot be removed or demoted");
    if (result === "archived") throw new PlatformConflictError("Workspace is archived");
    if (result === "stale_authorisation") throw new PlatformConflictError("Access changed; retry the request");
    throw new PlatformConflictError("The requested change conflicts with existing state");
  }

  private event(
    actor: RequestActor, workspaceId: string, action: AuditInput["action"], resourceType: AuditInput["resourceType"],
    resourceId: string, metadata?: AuditInput["metadata"]
  ) {
    return this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId, actorId: actor.principalId, action, resourceType,
      resourceId, outcome: "success", requestId: actor.requestId, ...(metadata ? { metadata } : {})
    });
  }
}
