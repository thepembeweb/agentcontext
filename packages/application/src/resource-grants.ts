import {
  ResourcePermissionMap, WorkspaceRoles, type GrantablePermission, type GrantEffect, type GrantSubject,
  type ResourceGrant, type ResourceType
} from "@agentcontext/domain";
import type {
  AgentReader, AuthorisationDecision, AuthorisationService, Clock, IdGenerator, PlatformTransactions,
  ResourceGrantRepository, WorkspaceDirectory
} from "@agentcontext/ports";
import type { AuditService } from "./audit";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

export interface CreateGrant {
  resourceType: ResourceType;
  resourceId: string;
  subjectType: GrantSubject;
  subjectId: string;
  actions: GrantablePermission[];
  effect: GrantEffect;
  expiresAt: string | null;
}

export class ResourceGrantService {
  constructor(private readonly deps: {
    agents: AgentReader;
    workspaces: WorkspaceDirectory;
    grants: ResourceGrantRepository;
    transactions: PlatformTransactions;
    authorisation: AuthorisationService;
    clock: Clock;
    ids: IdGenerator;
    audit: AuditService;
  }) {}

  async list(actor: RequestActor, workspaceId: string): Promise<readonly ResourceGrant[]> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    return this.deps.grants.listByWorkspace(workspaceId);
  }

  async add(actor: RequestActor, workspaceId: string, input: CreateGrant): Promise<ResourceGrant> {
    await this.requireWorkspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    await this.requireResource(workspaceId, input.resourceType, input.resourceId);
    const now = this.deps.clock.now();
    if (!input.subjectId || !["user", "workspace-role"].includes(input.subjectType) ||
        (input.subjectType === "workspace-role" && !WorkspaceRoles.some((role) => role === input.subjectId)) ||
        !["allow", "deny"].includes(input.effect) || input.actions.length === 0 ||
        new Set(input.actions).size !== input.actions.length ||
        input.actions.some((action) => !ResourcePermissionMap[input.resourceType]?.includes(action)) ||
        (input.expiresAt !== null && (!Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= now.getTime()))) {
      throw new PlatformInvalidInputError("Invalid resource grant");
    }
    const grant: ResourceGrant = {
      id: this.deps.ids.next("grant"), workspaceId, resourceType: input.resourceType, resourceId: input.resourceId,
      subjectType: input.subjectType, subjectId: input.subjectId, actions: [...input.actions], effect: input.effect,
      createdBy: actor.principalId, createdAt: now.toISOString(), expiresAt: input.expiresAt
    };
    const result = await this.deps.transactions.addGrant(grant, this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId, actorId: actor.principalId, action: "resource-grant:add",
      resourceType: "resource-grant", resourceId: grant.id, outcome: "success", requestId: actor.requestId
    }), revision);
    if (result === "not_found") throw new PlatformNotFoundError("Grant subject not found");
    if (result !== "created") throw new PlatformConflictError("Unable to create the grant; state may have changed");
    return grant;
  }

  async remove(actor: RequestActor, workspaceId: string, grantId: string): Promise<void> {
    await this.requireWorkspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    const result = await this.deps.transactions.removeGrant(workspaceId, grantId, this.deps.audit.createEvent({
      organisationId: actor.organisationId, workspaceId, actorId: actor.principalId, action: "resource-grant:remove",
      resourceType: "resource-grant", resourceId: grantId, outcome: "success", requestId: actor.requestId
    }), revision);
    if (result === "not_found") throw new PlatformNotFoundError("Resource grant not found");
    if (result !== "updated") throw new PlatformConflictError("Unable to remove the grant; state may have changed");
  }

  async evaluate(actor: RequestActor, workspaceId: string, userId: string, resourceType: ResourceType, resourceId: string,
    action: GrantablePermission): Promise<AuthorisationDecision> {
    await this.requireWorkspace(workspaceId);
    await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    if (!ResourcePermissionMap[resourceType]?.includes(action)) throw new PlatformInvalidInputError("Invalid resource action");
    await this.requireResource(workspaceId, resourceType, resourceId);
    return this.deps.authorisation.evaluate({
      principalId: userId, organisationId: actor.organisationId, workspaceId, action, requestId: actor.requestId,
      resource: { id: resourceId, workspaceId, type: resourceType }
    });
  }

  private async requireWorkspace(id: string): Promise<void> {
    if (!await this.deps.workspaces.findById(id)) throw new PlatformNotFoundError("Workspace not found");
  }

  private async requireResource(workspaceId: string, type: ResourceType, id: string): Promise<void> {
    if (type !== "agent" || !(await this.deps.agents.listByWorkspace(workspaceId)).some((agent) => agent.id === id)) {
      throw new PlatformNotFoundError("Resource not found");
    }
  }
}
