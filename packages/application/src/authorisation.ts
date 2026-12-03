import type {
  AccessRevision, AccountRepository, AuthorisationDecision, AuthorisationRequest, AuthorisationService, Clock,
  AuthorisationWriteProof, MembershipRepository, OrganisationRepository, ResourceGrantRepository, ResourceScope, SourceDirectory, WorkspaceDirectory
} from "@agentcontext/ports";
import { GrantablePermissions } from "@agentcontext/domain";
import type { AuditService } from "./audit";
import { evaluateOrganisationPermission, evaluateScopedPermission, evaluateWorkspacePrerequisites, permissionScopes } from "./permission-policy";

export class AuthorisationDeniedError extends Error {
  constructor(readonly decision: AuthorisationDecision) {
    super("Permission denied");
  }
}

export class AuthorisationStateChangedError extends Error {
  constructor() { super("Access state changed; retry the request"); }
}

export class PolicyAuthorisationService implements AuthorisationService {
  constructor(private readonly deps: {
    governance?: () => import("./sources").SourceConnectorAuthority;
    access: AccessRevision;
    accounts: AccountRepository;
    organisations: OrganisationRepository;
    workspaces: WorkspaceDirectory;
    memberships: MembershipRepository;
    grants: ResourceGrantRepository;
    sources: SourceDirectory;
    clock: Clock;
    audit: AuditService;
  }) {}

  async evaluate(request: AuthorisationRequest): Promise<AuthorisationDecision> {
    return (await this.decide(structuredClone(request), false)).decision;
  }

  async evaluateWithValidity(request: AuthorisationRequest) {
    request = structuredClone(request);
    const revision = await this.deps.access.current();
    const result = await this.decide(request, false);
    if (revision !== await this.deps.access.current()) throw new AuthorisationStateChangedError();
    return { ...result, revision };
  }

  async evaluateResources(request: Omit<AuthorisationRequest, "resource" | "parentResource" | "sourceResource"> & { workspaceId: string },
    resources: readonly ResourceScope[]): Promise<{ revision: number; decisions: readonly AuthorisationDecision[] }> {
    request = structuredClone(request);
    resources = structuredClone(resources);
    const revision = await this.deps.access.current();
    if (resources.some(scope => scope.connectorUse)) {
      const decisions = await Promise.all(resources.map(scope => this.evaluate({ ...request, ...scope })));
      if (revision !== await this.deps.access.current()) throw new AuthorisationStateChangedError();
      return { revision, decisions };
    }
    const [account, organisation, workspace] = await Promise.all([
      this.deps.accounts.findById(request.principalId),
      this.deps.organisations.findById(request.organisationId),
      this.deps.workspaces.findById(request.workspaceId)
    ]);
    let decisions: AuthorisationDecision[];
    if (!account || !organisation || !workspace) {
      const reasonCode = !account || !organisation ? "IDENTITY_NOT_FOUND" : "WORKSPACE_NOT_FOUND";
      decisions = resources.map(() => ({ allowed: false, reasonCode, policyVersion: "m1-v1" }));
    } else {
      const [membership, grants] = await Promise.all([
        this.deps.memberships.findByWorkspaceAndUser(workspace.id, account.user.id),
        this.deps.grants.listByWorkspace(workspace.id)
      ]);
      const now = this.deps.clock.now();
      const evaluated = resources.map((scope) => evaluateScopedPermission({
        user: account.user, organisation, workspace, membership, grants, now, action: request.action,
        resource: scope.resource, ...(scope.parentResource ? { parentResource: scope.parentResource } : {}),
        ...(scope.sourceResource ? { sourceResource: scope.sourceResource } : {})
      }).decision).map((decision, index) => this.applyConnectorPolicy(decision, organisation.connectorPolicy.allowIndependentConnectors,
        resources[index]?.independentConnectorUse === true));
      decisions = await Promise.all(evaluated.map((decision, index) =>
        this.connectorAvailability(decision, request.workspaceId, resources[index])));
    }
    if (revision !== await this.deps.access.current()) throw new AuthorisationStateChangedError();
    return { revision, decisions };
  }

  private async decide(request: AuthorisationRequest, scopeOnly: boolean): Promise<{
    decision: AuthorisationDecision; evaluatedAt: number; validUntil: number | null;
  }> {
    const now = this.deps.clock.now();
    const evaluatedAt = now.getTime();
    const wrap = (decision: AuthorisationDecision) => ({ decision, evaluatedAt, validUntil: null });
    if (!Number.isFinite(evaluatedAt)) return wrap({ allowed: false, reasonCode: "INVALID_CLOCK", policyVersion: "m1-v1" });
    if (scopeOnly && (!request.workspaceId || request.resource || request.parentResource || request.sourceResource || permissionScopes[request.action] !== "workspace-resource" ||
        !GrantablePermissions.some((action) => action === request.action))) {
      return wrap({ allowed: false, reasonCode: "WRONG_PERMISSION_SCOPE", policyVersion: "m1-v1" });
    }
    const [account, organisation] = await Promise.all([
      this.deps.accounts.findById(request.principalId),
      this.deps.organisations.findById(request.organisationId)
    ]);
    if (!account || !organisation) return wrap({ allowed: false, reasonCode: "IDENTITY_NOT_FOUND", policyVersion: "m1-v1" });
    if (!request.workspaceId) {
      if (request.resource || request.parentResource || request.sourceResource) return wrap({ allowed: false, reasonCode: "WORKSPACE_REQUIRED", policyVersion: "m1-v1" });
      const decision = evaluateOrganisationPermission(account.user, organisation, request.action);
      return wrap(this.applyConnectorPolicy(decision, organisation.connectorPolicy.allowIndependentConnectors,
        request.selectIndependentMode === true));
    }
    const workspace = await this.deps.workspaces.findById(request.workspaceId);
    if (!workspace) return wrap({ allowed: false, reasonCode: "WORKSPACE_NOT_FOUND", policyVersion: "m1-v1" });
    const [membership, grants] = await Promise.all([
      this.deps.memberships.findByWorkspaceAndUser(workspace.id, account.user.id),
      this.deps.grants.listByWorkspace(workspace.id)
    ]);
    const context = {
      user: account.user, organisation, workspace, membership, grants,
      action: request.action, ...(request.resource ? { resource: request.resource } : {}),
      ...(request.parentResource ? { parentResource: request.parentResource } : {}),
      ...(request.sourceResource ? { sourceResource: request.sourceResource } : {}), now
    };
    if (scopeOnly) return wrap(evaluateWorkspacePrerequisites(context));
    const result = evaluateScopedPermission(context);
    const policy = this.applyConnectorPolicy(result.decision, organisation.connectorPolicy.allowIndependentConnectors,
      request.independentConnectorUse === true || request.selectIndependentMode === true);
    if (policy.allowed && request.connectorUse) {
      const ctx = request.resource?.type === "connector" && request.action === "connector:read" &&
        await this.deps.governance?.().prepare(request, workspace.id, request.resource.id);
      const end = ctx ? ctx.validity(request.connectorUse) : null;
      if (end === null) return wrap({ ...policy, allowed: false, reasonCode: "CONNECTOR_UNAVAILABLE" });
      if (request.connectorResourceId && request.resource) {
        const rows = await this.deps.sources.listSharedResources(workspace.id, request.resource.id);
        if (!rows.some(row => row.id === request.connectorResourceId &&
          row.providerResourceId === request.connectorUse!.providerResourceId)) {
          return wrap({ ...policy, allowed: false, reasonCode: "CONNECTOR_UNAVAILABLE" });
        }
      }
      const deadline = Math.min(end, result.validUntil ?? Infinity);
      return { decision: policy, evaluatedAt, validUntil: Number.isFinite(deadline) ? deadline : null };
    }
    return { ...result, decision: await this.connectorAvailability(policy, request.workspaceId,
      request.resource ? { resource: request.resource, connectorMustBeActive: request.connectorMustBeActive ?? false,
        ...(request.connectorResourceId ? { connectorResourceId: request.connectorResourceId } : {}) } : undefined), evaluatedAt };
  }

  private async connectorAvailability(decision: AuthorisationDecision, workspaceId: string, scope?: ResourceScope): Promise<AuthorisationDecision> {
    if (!decision.allowed || (!scope?.connectorMustBeActive && !scope?.connectorResourceId)) return decision;
    if (scope.resource.type !== "connector") {
      return { allowed: false, reasonCode: "CONNECTOR_UNAVAILABLE", policyVersion: decision.policyVersion };
    }
    const [connector, restricted] = await Promise.all([
      this.deps.sources.findConnector(workspaceId, scope.resource.id),
      this.deps.sources.requiresActiveConnectorForDerivedContent(workspaceId, scope.resource.id)
    ]);
    if (scope.connectorResourceId) {
      const resources = await this.deps.sources.listSharedResources(workspaceId, scope.resource.id);
      return connector?.ownership.type === "organisation" && connector.status === "active" &&
        resources.some((item) => item.id === scope.connectorResourceId) ? decision
        : { allowed: false, reasonCode: "CONNECTOR_UNAVAILABLE", policyVersion: decision.policyVersion };
    }
    return connector && (!restricted || connector.status === "active") ? decision
      : { allowed: false, reasonCode: "CONNECTOR_UNAVAILABLE", policyVersion: decision.policyVersion };
  }

  private applyConnectorPolicy(decision: AuthorisationDecision, allowed: boolean, requiresIndependent: boolean): AuthorisationDecision {
    return decision.allowed && requiresIndependent && !allowed
      ? { allowed: false, reasonCode: "INDEPENDENT_CONNECTORS_DISABLED", policyVersion: decision.policyVersion }
      : decision;
  }

  async require(request: AuthorisationRequest): Promise<number> {
    return (await this.requireDecision(request, false)).revision;
  }

  async requireForWrite(request: AuthorisationRequest): Promise<AuthorisationWriteProof> {
    return this.requireDecision(request, false);
  }

  async requireResourceScope(request: AuthorisationRequest): Promise<number> {
    return (await this.requireDecision(request, true)).revision;
  }

  private async requireDecision(request: AuthorisationRequest, scopeOnly: boolean): Promise<AuthorisationWriteProof> {
    request = structuredClone(request);
    const revision = await this.deps.access.current();
    const { decision, evaluatedAt, validUntil } = await this.decide(request, scopeOnly);
    if (revision !== await this.deps.access.current()) throw new AuthorisationStateChangedError();
    if (decision.allowed) return { revision, evaluatedAt, validUntil };
    const [account, organisation, workspace] = await Promise.all([
      this.deps.accounts.findById(request.principalId),
      this.deps.organisations.findById(request.organisationId),
      request.workspaceId ? this.deps.workspaces.findById(request.workspaceId) : Promise.resolve(null)
    ]);
    if (account && organisation && account.user.organisationId === organisation.id) {
      await this.deps.audit.record({
        organisationId: organisation.id, workspaceId: workspace?.organisationId === organisation.id ? workspace.id : null, actorId: account.user.id,
        action: "permission:deny", resourceType: "permission", resourceId: request.resource?.id ?? null,
        outcome: "denied", requestId: request.requestId,
        metadata: { permission: request.action, reasonCode: decision.reasonCode }
      });
    }
    throw new AuthorisationDeniedError(decision);
  }
}
