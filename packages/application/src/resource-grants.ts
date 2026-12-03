import {
  ResourcePermissionMap, WorkspaceRoles, type GrantablePermission, type GrantEffect, type GrantSubject,
  type ResourceGrant, type ResourceType
} from "@agentcontext/domain";
import type {
  AgentReader, AuthorisationDecision, AuthorisationService, Clock, IdGenerator, KnowledgeDirectory, PlatformTransactions,
  ResourceGrantRepository, ResourceScope, SourceDirectory, WorkspaceDirectory
} from "@agentcontext/ports";
import type { AuditService } from "./audit";
import { AuthorisationStateChangedError } from "./authorisation";
import { sourceRelatedScopes } from "./sources";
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
    agents: { listByWorkspace(id: string): Promise<readonly Pick<Awaited<ReturnType<AgentReader["listByWorkspace"]>>[number], "id" | "workspaceId">[]> };
    hasArtifact?: (workspaceId: string, id: string, actor: RequestActor) => boolean;
    hasSkill?: (workspaceId: string, id: string, actor: RequestActor) => Promise<boolean>;
    hasTool?: (workspaceId: string, toolId: string) => Promise<boolean>;
    hasAgentConnector?: (workspaceId: string, connectorId: string) => Promise<boolean>;
    knowledge: KnowledgeDirectory;
    sources: SourceDirectory;
    workspaces: WorkspaceDirectory;
    grants: ResourceGrantRepository;
    transactions: Pick<PlatformTransactions,"addGrant" | "removeGrant">;
    documentProvenance?: (actor: RequestActor,workspaceId: string,document: NonNullable<Awaited<ReturnType<KnowledgeDirectory["findDocument"]>>>) =>
      Promise<{ accessible: boolean; accessRevision: number; validUntil: number | null }>;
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
    actor = structuredClone(actor);
    input = structuredClone(input);
    await this.requireWorkspace(workspaceId);
    const revision = await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    await this.requireResource(workspaceId, input.resourceType, input.resourceId, actor);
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
    action: GrantablePermission): Promise<AuthorisationDecision & { validForMs?: number }> {
    actor = structuredClone(actor);
    await this.requireWorkspace(workspaceId);
    const selfKnowledge = userId === actor.principalId &&
      (resourceType === "knowledge-collection" || resourceType === "knowledge-document" || resourceType === "quick-note" ||
        resourceType === "knowledge-source" || resourceType === "connector");
    if (selfKnowledge) {
      await this.deps.authorisation.requireResourceScope({ ...actor, workspaceId, action: "knowledge:read" });
    } else {
      await this.deps.authorisation.require({ ...actor, workspaceId, action: "permission:manage" });
    }
    if (!ResourcePermissionMap[resourceType]?.includes(action)) throw new PlatformInvalidInputError("Invalid resource action");
    const scope = await this.requireResource(workspaceId, resourceType, resourceId, actor);
    const document = resourceType === "knowledge-document" && this.deps.documentProvenance
      ? await this.deps.knowledge.findDocument(workspaceId,resourceId) : null;
    const provenance = document?.refinerySource && await this.deps.documentProvenance?.({ ...actor,principalId: userId },workspaceId,document);
    if (provenance && !provenance.accessible) {
      if (selfKnowledge) throw new PlatformNotFoundError("Resource not found");
      return { allowed: false,reasonCode: "ORIGINATING_SOURCE_UNAVAILABLE",policyVersion: "m1-v1" };
    }
    if (selfKnowledge) {
      const readRequest = { ...actor, workspaceId, action: resourceType === "connector" ? "connector:read" as const : "knowledge:read" as const };
      const before = await this.deps.authorisation.evaluateWithValidity({ ...readRequest, ...scope });
      if (!before.decision.allowed) throw new PlatformNotFoundError("Resource not found");
      const result = await this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId, action, ...scope });
      const after = await this.deps.authorisation.evaluateWithValidity({ ...readRequest, ...scope });
      const related = resourceType === "knowledge-source" ? await this.deps.sources.findSource(workspaceId, resourceId) : null;
      const relatedScopes = related ? await sourceRelatedScopes(this.deps.knowledge, this.deps.sources, workspaceId, related) : [];
      if (!relatedScopes) throw new PlatformNotFoundError("Resource not found");
      const relatedDecisions = await Promise.all(relatedScopes.map((relatedScope) =>
        this.deps.authorisation.evaluateWithValidity({ ...actor, workspaceId,
          action: relatedScope.resource.type === "connector" ? "connector:read" : "knowledge:read", ...relatedScope })));
      if (relatedDecisions.some((decision) => decision.revision !== after.revision)) throw new AuthorisationStateChangedError();
      if (relatedDecisions.some((decision) => !decision.decision.allowed)) throw new PlatformNotFoundError("Resource not found");
      if (before.revision !== result.revision || result.revision !== after.revision) throw new AuthorisationStateChangedError();
      if (provenance && provenance.accessRevision !== after.revision) throw new AuthorisationStateChangedError();
      if (!after.decision.allowed) throw new PlatformNotFoundError("Resource not found");
      const now = this.deps.clock.now().getTime();
      if (!Number.isFinite(now) || now < before.evaluatedAt || now < result.evaluatedAt || now < after.evaluatedAt ||
          relatedDecisions.some((decision) => now < decision.evaluatedAt)) {
        throw new AuthorisationStateChangedError();
      }
      if ((after.validUntil !== null && after.validUntil <= now) ||
          relatedDecisions.some((decision) => decision.validUntil !== null && decision.validUntil <= now)) {
        throw new PlatformNotFoundError("Resource not found");
      }
      const deadlines = [result.validUntil, after.validUntil, provenance?.validUntil ?? null, ...relatedDecisions.map((decision) => decision.validUntil)]
        .filter((deadline): deadline is number => deadline !== null);
      const validForMs = Math.max(0, Math.min(2000, ...deadlines.map((deadline) => deadline - now)));
      if (result.decision.allowed && validForMs === 0) {
        return { ...result.decision, allowed: false, reasonCode: "ACCESS_EXPIRED", validForMs: 0 };
      }
      return { ...result.decision, validForMs };
    }
    const request = {
      principalId: userId, organisationId: actor.organisationId, workspaceId, action, requestId: actor.requestId,
      ...scope
    };
    if (resourceType !== "knowledge-source") return this.deps.authorisation.evaluate(request);
    const source = await this.deps.sources.findSource(workspaceId, resourceId);
    const related = source && await sourceRelatedScopes(this.deps.knowledge, this.deps.sources, workspaceId, source);
    if (!related) throw new PlatformNotFoundError("Resource not found");
    const results = await Promise.all([
      this.deps.authorisation.evaluateWithValidity(request),
      this.deps.authorisation.evaluateWithValidity({ ...request, action: "knowledge:read" }),
      ...related.map((item) => this.deps.authorisation.evaluateWithValidity({
        ...request, ...item, action: item.resource.type === "connector" ? "connector:read" : "knowledge:read"
      }))
    ]);
    const first = results[0]!;
    if (results.some((result) => result.revision !== first.revision)) throw new AuthorisationStateChangedError();
    const now = this.deps.clock.now().getTime();
    if (!Number.isFinite(now) || results.some((result) => now < result.evaluatedAt ||
      (result.validUntil !== null && result.validUntil <= now))) throw new AuthorisationStateChangedError();
    return results.find((result) => !result.decision.allowed)?.decision ?? first.decision;
  }

  private async requireWorkspace(id: string): Promise<void> {
    if (!await this.deps.workspaces.findById(id)) throw new PlatformNotFoundError("Workspace not found");
  }

  private async requireResource(workspaceId: string, type: ResourceType, id: string, actor: RequestActor): Promise<ResourceScope> {
    if (type === "skill" && await this.deps.hasSkill?.(workspaceId,id,actor)) return { resource: { id, workspaceId, type } };
    if (type === "tool" && await this.deps.hasTool?.(workspaceId, id)) return { resource: { id, workspaceId, type } };
    if (type === "artifact" && this.deps.hasArtifact?.(workspaceId, id, actor)) return { resource: { id, workspaceId, type } };
    if (type === "agent") {
      const agent = (await this.deps.agents.listByWorkspace(workspaceId)).find((item) => item.id === id);
      if (agent) return { resource: { id: agent.id, workspaceId: agent.workspaceId, type } };
    } else if (type === "knowledge-collection") {
      const collection = await this.deps.knowledge.findCollection(workspaceId, id);
      if (collection) return { resource: { id: collection.id, workspaceId: collection.workspaceId, type } };
    } else if (type === "knowledge-document") {
      const document = await this.deps.knowledge.findDocument(workspaceId, id);
      const collection = document && await this.deps.knowledge.findCollection(workspaceId, document.collectionId);
      const source = document?.sourceNote && await this.deps.knowledge.findQuickNote(workspaceId, document.sourceNote.id);
      const refinery = document?.refinerySource && await this.deps.sources.findSource(workspaceId,document.refinerySource.sourceId);
      if (document && collection && document.organisationId === collection.organisationId &&
          document.workspaceId === collection.workspaceId && (!document.sourceNote || source?.workspaceId === workspaceId) &&
          (!document.refinerySource || refinery?.workspaceId === workspaceId)) {
        return {
          resource: { id: document.id, workspaceId: document.workspaceId, type },
          parentResource: { id: collection.id, workspaceId: collection.workspaceId, type: "knowledge-collection" },
          ...(source ? { sourceResource: { id: source.id, workspaceId: source.workspaceId, type: "quick-note" as const } } :
            refinery ? { sourceResource: { id: refinery.id, workspaceId: refinery.workspaceId, type: "knowledge-source" as const } } : {})
        };
      }
    } else if (type === "quick-note") {
      const note = await this.deps.knowledge.findQuickNote(workspaceId, id);
      if (note) return { resource: { id: note.id, workspaceId: note.workspaceId, type } };
    } else if (type === "connector") {
      const connector = await this.deps.sources.findConnector(workspaceId, id);
      if (connector || await this.deps.hasAgentConnector?.(workspaceId, id)) return { resource: { id, workspaceId, type } };
    } else if (type === "knowledge-source") {
      const source = await this.deps.sources.findSource(workspaceId, id);
      if (source) return { resource: { id: source.id, workspaceId: source.workspaceId, type } };
    }
    throw new PlatformNotFoundError("Resource not found");
  }
}
