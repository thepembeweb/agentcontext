import type {
  AccessRevision, AccountRepository, AuthorisationDecision, AuthorisationRequest, AuthorisationService, Clock,
  MembershipRepository, OrganisationRepository, ResourceGrantRepository, WorkspaceDirectory
} from "@agentcontext/ports";
import { GrantablePermissions } from "@agentcontext/domain";
import type { AuditService } from "./audit";
import { evaluateOrganisationPermission, evaluatePermission, evaluateWorkspacePrerequisites, permissionScopes } from "./permission-policy";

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
    access: AccessRevision;
    accounts: AccountRepository;
    organisations: OrganisationRepository;
    workspaces: WorkspaceDirectory;
    memberships: MembershipRepository;
    grants: ResourceGrantRepository;
    clock: Clock;
    audit: AuditService;
  }) {}

  async evaluate(request: AuthorisationRequest): Promise<AuthorisationDecision> {
    return this.decide(request, false);
  }

  private async decide(request: AuthorisationRequest, scopeOnly: boolean): Promise<AuthorisationDecision> {
    if (scopeOnly && (!request.workspaceId || request.resource || permissionScopes[request.action] !== "workspace-resource" ||
        !GrantablePermissions.some((action) => action === request.action))) {
      return { allowed: false, reasonCode: "WRONG_PERMISSION_SCOPE", policyVersion: "m1-v1" };
    }
    const [account, organisation] = await Promise.all([
      this.deps.accounts.findById(request.principalId),
      this.deps.organisations.findById(request.organisationId)
    ]);
    if (!account || !organisation) return { allowed: false, reasonCode: "IDENTITY_NOT_FOUND", policyVersion: "m1-v1" };
    if (!request.workspaceId) {
      if (request.resource) return { allowed: false, reasonCode: "WORKSPACE_REQUIRED", policyVersion: "m1-v1" };
      return evaluateOrganisationPermission(account.user, organisation, request.action);
    }
    const workspace = await this.deps.workspaces.findById(request.workspaceId);
    if (!workspace) return { allowed: false, reasonCode: "WORKSPACE_NOT_FOUND", policyVersion: "m1-v1" };
    const [membership, grants] = await Promise.all([
      this.deps.memberships.findByWorkspaceAndUser(workspace.id, account.user.id),
      this.deps.grants.listByWorkspace(workspace.id)
    ]);
    const context = {
      user: account.user, organisation, workspace, membership, grants,
      action: request.action, ...(request.resource ? { resource: request.resource } : {}), now: this.deps.clock.now()
    };
    return scopeOnly ? evaluateWorkspacePrerequisites(context) : evaluatePermission(context);
  }

  async require(request: AuthorisationRequest): Promise<number> {
    return this.requireDecision(request, false);
  }

  async requireResourceScope(request: AuthorisationRequest): Promise<number> {
    return this.requireDecision(request, true);
  }

  private async requireDecision(request: AuthorisationRequest, scopeOnly: boolean): Promise<number> {
    const revision = await this.deps.access.current();
    const decision = await this.decide(request, scopeOnly);
    if (revision !== await this.deps.access.current()) throw new AuthorisationStateChangedError();
    if (decision.allowed) return revision;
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
