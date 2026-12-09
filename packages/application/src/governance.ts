import type { AuditEvent, WorkspaceRole, Permission } from "@agentcontext/domain";
import type { AccountRepository, AuditEventRepository, AuthorisationService, MembershipRepository, OrganisationRepository, PlatformTransactions, ResourceGrantRepository, WorkspaceDirectory } from "@agentcontext/ports";
import { rolePermissions } from "./permission-policy";
import { PlatformConflictError, PlatformNotFoundError, type RequestActor } from "./workspaces";
import type { AuditService } from "./audit";

export class GovernanceService {
  constructor(private readonly deps: {
    current(proof: import("@agentcontext/ports").AuthorisationWriteProof): boolean;
    authorisation: AuthorisationService; accounts: AccountRepository; workspaces: WorkspaceDirectory;
    memberships: MembershipRepository; grants: ResourceGrantRepository; audit: AuditEventRepository;
    organisations: OrganisationRepository; transactions: PlatformTransactions; auditService: AuditService;
  }) {}

  async organisationDisclosure(actor: RequestActor, action: "organisation:connector-policy:manage" | "organisation:audit:read") {
    const proof = await this.deps.authorisation.evaluateWithValidity({ ...actor, action });
    return () => proof.decision.allowed && this.deps.current(proof);
  }

  async connectorPolicy(actor: RequestActor) {
    await this.deps.authorisation.require({ ...actor, action: "organisation:connector-policy:manage" });
    const organisation = await this.deps.organisations.findById(actor.organisationId);
    if (!organisation) throw new PlatformNotFoundError("Organisation not found");
    return { ...organisation.connectorPolicy };
  }

  async publicationPolicy(actor: RequestActor) {
    await this.deps.authorisation.require({ ...actor, action: "organisation:publication-policy:manage" });
    const organisation = await this.deps.organisations.findById(actor.organisationId);
    if (!organisation) throw new PlatformNotFoundError("Organisation not found");
    return { ...organisation.publicationPolicy };
  }

  async updatePublicationPolicy(actor: RequestActor, input: { requireIndependentReview: boolean; expectedRequireIndependentReview: boolean }) {
    const revision = await this.deps.authorisation.require({ ...actor, action: "organisation:publication-policy:manage" });
    const event = this.deps.auditService.createEvent({
      organisationId: actor.organisationId, workspaceId: null, actorId: actor.principalId,
      action: "organisation:publication-policy:update", resourceType: "organisation", resourceId: actor.organisationId,
      outcome: "success", requestId: actor.requestId, metadata: {
        previousRequireIndependentReview: input.expectedRequireIndependentReview,
        requireIndependentReview: input.requireIndependentReview
      }
    });
    const result = await this.deps.transactions.updateOrganisationPublicationPolicy(actor.organisationId, input.expectedRequireIndependentReview,
      input.requireIndependentReview, event, revision);
    if (result === "not_found") throw new PlatformNotFoundError("Organisation not found");
    if (result !== "updated") throw new PlatformConflictError("Publication policy or access changed; retry");
    return { requireIndependentReview: input.requireIndependentReview };
  }

  async updateConnectorPolicy(actor: RequestActor, input: { allowIndependentConnectors: boolean; expectedAllowIndependentConnectors: boolean;
    restrictions?: import("@agentcontext/domain").ConnectorRestrictions | undefined; allowIndependentJiraTaskCreation?: boolean | undefined;
    expectedRevision?: number | undefined }, current = () => true) {
    const revision = await this.deps.authorisation.require({ ...actor, action: "organisation:connector-policy:manage" });
    const { restrictions, allowIndependentJiraTaskCreation, expectedRevision } = input;
    const change = restrictions || allowIndependentJiraTaskCreation !== undefined
      ? { restrictions, allowIndependentJiraTaskCreation, expectedRevision: expectedRevision ?? -1 } : undefined;
    const event = this.deps.auditService.createEvent({
      organisationId: actor.organisationId, workspaceId: null, actorId: actor.principalId,
      action: "organisation:connector-policy:update", resourceType: "organisation", resourceId: actor.organisationId,
      outcome: "success", requestId: actor.requestId, metadata: {
        ...(change && expectedRevision !== undefined && { connectorAccessRevision: expectedRevision + 1 }),
        ...(allowIndependentJiraTaskCreation !== undefined && { allowIndependentJiraTaskCreation }),
        previousAllowIndependentConnectors: input.expectedAllowIndependentConnectors,
        allowIndependentConnectors: input.allowIndependentConnectors
      }
    });
    const result = await this.deps.transactions.updateConnectorPolicy(actor.organisationId, input.expectedAllowIndependentConnectors,
      input.allowIndependentConnectors, event, revision, change, current);
    if (result === "not_found") throw new PlatformNotFoundError("Organisation not found");
    if (result !== "updated") throw new PlatformConflictError("Connector policy or access changed; retry");
    return this.connectorPolicy(actor);
  }

  async permissions(actor: RequestActor, workspaceId: string): Promise<Readonly<Record<WorkspaceRole, readonly Permission[]>>> {
    if (!await this.deps.workspaces.findById(workspaceId)) throw new PlatformNotFoundError("Workspace not found");
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    return rolePermissions;
  }

  async events(actor: RequestActor, input: {
    offset: number; limit: number; workspaceId?: string; action?: string; outcome?: AuditEvent["outcome"]; resourceType?: string; resourceId?: string;
  }): Promise<{ items: readonly AuditEvent[]; total: number }> {
    await this.requireAuditScope(actor, input.workspaceId);
    const events = (await this.deps.audit.listByOrganisation(actor.organisationId))
      .filter((event) => (!input.workspaceId || event.workspaceId === input.workspaceId) &&
        (!input.outcome || event.outcome === input.outcome) && (!input.action || event.action === input.action) && (!input.resourceType || event.resourceType === input.resourceType) &&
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

  async auditDisclosure(actor: RequestActor, workspaceId?: string) {
    const org = await this.deps.authorisation.evaluateWithValidity({ ...actor, action: "organisation:audit:read" });
    const workspace = !org.decision.allowed && workspaceId ? await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action: "audit:read" }) : null;
    const proof = workspace ?? org;
    return () => proof.decision.allowed && this.deps.current(proof);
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
