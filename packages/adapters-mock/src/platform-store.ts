import {
  OrganisationRoles, ResourcePermissionMap, UserStatuses, WorkspaceRoles, WorkspaceTypes,
  type Agent, type AuditEvent, type Organisation, type ResourceGrant, type User, type Workspace,
  type WorkspaceMembership, type WorkspaceRole
} from "@agentcontext/domain";
import type {
  AccessRevision, AccountRecord, AgentReader, AgentTransactions, MembershipRepository, OrganisationRepository, PlatformTransactions, PlatformWriteResult,
  DurableIdentityRepository, DurableIdentityState, ResourceGrantRepository, UserTransactions, WorkspaceDirectory
} from "@agentcontext/ports";
import { InMemoryIdentityStore } from "./identity-store";
import { validateAccount } from "./accounts";

function copyEvent(event: AuditEvent): AuditEvent {
  return { ...event, metadata: { ...event.metadata } };
}

export class InMemoryPlatformStore extends InMemoryIdentityStore implements PlatformTransactions, AgentTransactions, UserTransactions {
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
