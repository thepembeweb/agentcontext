import type { AuditEvent, WorkspaceRole, Permission } from "@agentcontext/domain";
import type { AccountRepository, AuditEventRepository, AuthorisationService, MembershipRepository, ResourceGrantRepository, WorkspaceDirectory } from "@agentcontext/ports";
import { rolePermissions } from "./permission-policy";
import { PlatformNotFoundError, type RequestActor } from "./workspaces";

export class GovernanceService {
  constructor(private readonly deps: {
    authorisation: AuthorisationService; accounts: AccountRepository; workspaces: WorkspaceDirectory;
    memberships: MembershipRepository; grants: ResourceGrantRepository; audit: AuditEventRepository;
  }) {}

  async permissions(actor: RequestActor, workspaceId: string): Promise<Readonly<Record<WorkspaceRole, readonly Permission[]>>> {
    if (!await this.deps.workspaces.findById(workspaceId)) throw new PlatformNotFoundError("Workspace not found");
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    return rolePermissions;
  }

  async events(actor: RequestActor, input: {
    offset: number; limit: number; workspaceId?: string; action?: string; resourceType?: string; resourceId?: string;
  }): Promise<{ items: readonly AuditEvent[]; total: number }> {
    await this.requireAuditScope(actor, input.workspaceId);
    const events = (await this.deps.audit.listByOrganisation(actor.organisationId))
      .filter((event) => (!input.workspaceId || event.workspaceId === input.workspaceId) &&
        (!input.action || event.action === input.action) && (!input.resourceType || event.resourceType === input.resourceType) &&
        (!input.resourceId || event.resourceId === input.resourceId))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));
    return { items: events.slice(input.offset, input.offset + input.limit), total: events.length };
  }

  async event(actor: RequestActor, id: string, workspaceId?: string): Promise<AuditEvent> {
    await this.requireAuditScope(actor, workspaceId);
    const event = (await this.deps.audit.listByOrganisation(actor.organisationId))
      .find((item) => item.id === id && (!workspaceId || item.workspaceId === workspaceId));
    if (!event) throw new PlatformNotFoundError("Audit event not found");
    return event;
  }

  private async requireAuditScope(actor: RequestActor, workspaceId?: string): Promise<void> {
    const organisationAccess = await this.deps.authorisation.evaluate({ ...actor, action: "organisation:audit:read" });
    if (organisationAccess.allowed) {
      await this.deps.authorisation.require({ ...actor, action: "organisation:audit:read" });
    } else if (workspaceId) {
      await this.deps.authorisation.require({ ...actor, workspaceId, action: "audit:read" });
    } else {
      await this.deps.authorisation.require({ ...actor, action: "organisation:audit:read" });
    }
  }

  async overview(actor: RequestActor) {
    await this.deps.authorisation.require({ ...actor, action: "organisation:audit:read" });
    const [users, workspaces, audit] = await Promise.all([
      this.deps.accounts.listUsersByOrganisation(actor.organisationId),
      this.deps.workspaces.listByOrganisation(actor.organisationId),
      this.deps.audit.listByOrganisation(actor.organisationId)
    ]);
    const [memberships, grants] = await Promise.all([
      Promise.all(workspaces.map((workspace) => this.deps.memberships.listByWorkspace(workspace.id))),
      Promise.all(workspaces.map((workspace) => this.deps.grants.listByWorkspace(workspace.id)))
    ]);
    return {
      activeUsers: users.filter((user) => user.status === "active").length, workspaceCount: workspaces.length,
      membershipCount: memberships.reduce((sum, items) => sum + items.length, 0),
      grantCount: grants.reduce((sum, items) => sum + items.length, 0),
      permissionDenials: audit.filter((event) => event.action === "permission:deny").length
    };
  }
}
