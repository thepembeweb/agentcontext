import { sameConnectorTarget, connectorValidity, defaultConnectorRestrictions, matchesConnectorOwner, type ConnectorGrant, type ConnectorUse,
  type CredentialAuthority, type ConnectorTarget, type OrganisationConnectorPolicy } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, ConnectorGovernanceDirectory, IdGenerator,
  OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { AuditService } from "./audit";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type GrantInput = Pick<ConnectorGrant, "authorisation" | "principalId" | "target" | "expiresAt"> & { expectedRevision: number };
const unavailable = () => new PlatformNotFoundError("Connector authority unavailable");
const stale = () => new PlatformConflictError("Connector authority changed");
interface Dependencies {
  directory: ConnectorGovernanceDirectory;
  iam: AuthorisationService;
  agents: import("@agentcontext/ports").AgentReader;
  organisations: OrganisationRepository;
  workspaces: WorkspaceDirectory;
  clock: Clock;
  current(proof: AuthorisationWriteProof, time: number): boolean;
  generationCurrent(): boolean;
  ids: IdGenerator;
  audit: AuditService;
}
export class ConnectorGovernance {
  constructor(private readonly d: Dependencies) {}
  private read(actor: RequestActor, workspaceId: string, id: string) {
    return this.d.iam.evaluateWithValidity({ principalId: actor.principalId, organisationId: actor.organisationId,
      requestId: actor.requestId, workspaceId, action: "connector:read", resource: { workspaceId, id, type: "connector" } });
  }
  async prepare(actor: RequestActor, ws: string, id: string) {
    const stamp = this.d.directory.stamp();
    const [credential, org, workspace, reader] = await Promise.all([this.d.directory.credential(ws, id),
      this.d.organisations.findById(actor.organisationId), this.d.workspaces.findById(ws), this.read(actor, ws, id)]);
    if (!credential || credential.connectorId !== id || !org || !workspace || workspace.organisationId !== org.id ||
        !matchesConnectorOwner(workspace, credential.ownership) || !reader.decision.allowed) return null;
    const owner = credential.ownerId && credential.ownerId !== actor.principalId
      ? await this.read({ ...actor, principalId: credential.ownerId }, ws, id) : reader;
    const now = () => this.d.clock.now().getTime();
    const current = () => this.d.generationCurrent() && this.d.directory.stamp() === stamp &&
      this.d.current(reader, now()) && owner.decision.allowed && this.d.current(owner, now());
    if (!current()) return null;
    const grants = this.d.directory.grants(id).filter(g => g.workspaceId === ws && g.organisationId === actor.organisationId);
    const retired = this.d.directory.revoked(id, credential.version);
    const validity = (use: ConnectorUse) => {
      if (retired || !current()) return null;
      const limit = connectorValidity(credential, org.connectorPolicy, ws, actor.principalId, use, grants, now());
      return limit === null ? null : Math.min(limit, reader.validUntil ?? Infinity, owner.validUntil ?? Infinity);
    };
    return { credential, policy: org.connectorPolicy, retired, grants, current, validity };
  }

  private async owner(actor: RequestActor, ws: string, id: string) {
    const context = await this.prepare(actor, ws, id);
    if (!context) throw unavailable();
    if (context.credential.ownerId !== null) {
      if (context.credential.ownerId !== actor.principalId) throw unavailable();
      return context;
    }
    const manager = context.credential.ownership.type === "organisation"
      ? await this.d.iam.evaluateWithValidity({ ...actor, action: "organisation:connector:manage" })
      : await this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "workspace:update" });
    if (!manager.decision.allowed || !context.current()) throw unavailable();
    return { ...context, current: () => context.current() && this.d.current(manager, this.d.clock.now().getTime()) };
  }
  private expiry(credential: CredentialAuthority, policy: OrganisationConnectorPolicy) {
    if (credential.ownerId === null) return credential.expiresAt ?? Infinity;
    return Math.min(credential.expiresAt ?? Infinity, credential.issuedAt + (policy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs);
  }
  async inspect(actor: RequestActor, ws: string, id: string, session: () => boolean) {
    const ctx = await this.owner(actor, ws, id);
    const { credential: c, policy } = ctx;
    const expiresAt = this.expiry(c, policy);
    const at = this.d.clock.now().getTime();
    const current = () => session() && ctx.current() && (at >= expiresAt || this.d.clock.now().getTime() < expiresAt);
    if (!current()) throw stale();
    const targets = c.targets.filter(t => ctx.validity({ ...t, purpose: "interactive" }) !== null);
    return { current, data: { simulated: true as const, provider: c.provider, authentication: c.authentication, credentialVersion: c.version,
      revision: this.d.directory.revision(id), active: targets.length > 0, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, targets, grants: ctx.grants.filter(g => targets.some(t => sameConnectorTarget(t, g.target))) } };
  }
  async create(actor: RequestActor, ws: string, id: string, input: GrantInput, session: () => boolean) {
    const ctx = await this.owner(actor, ws, id);
    const recipient = await this.read({ ...actor, principalId: input.principalId }, ws, id);
    const now = this.d.clock.now().getTime(), rules = ctx.policy.restrictions ?? defaultConnectorRestrictions;
    const background = input.authorisation.kind === "background-consent" || input.authorisation.purposes.includes("background");
    const profile = input.authorisation.kind === "background-consent" && input.authorisation.agentProfileId;
    if (profile && !(await this.d.agents.listByWorkspace(ws)).some(a => a.id === profile && a.status === "active")) throw unavailable();
    const agent = profile ? await this.d.iam.evaluateWithValidity({ ...actor, principalId: input.principalId, workspaceId: ws,
      action: "agent:execute", resource: { type: "agent", workspaceId: ws, id: profile } }) : null;
    if (!recipient.decision.allowed || (agent && !agent.decision.allowed) ||
        (input.authorisation.kind === "delegation" && (input.principalId === actor.principalId || ctx.credential.ownerId === null)) ||
        (background && !rules.allowBackground) || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now ||
        input.expiresAt > Math.min(now + rules.maxGrantLifetimeMs, this.expiry(ctx.credential, ctx.policy))) throw new PlatformInvalidInputError("Ineligible connector grant");
    const grant: ConnectorGrant = { principalId: input.principalId, target: structuredClone(input.target), authorisation: structuredClone(input.authorisation),
      expiresAt: input.expiresAt, id: this.d.ids.next("connector-grant"), organisationId: actor.organisationId, workspaceId: ws, connectorId: id,
      provider: ctx.credential.provider, ownerId: actor.principalId, credentialVersion: ctx.credential.version, createdAt: now, revision: 1, revokedAt: null };
    const consentCovered = () => grant.authorisation.kind !== "background-consent" ||
      (connectorValidity(ctx.credential, ctx.policy, ws, grant.principalId, { ...grant.target, purpose: "background",
        agentProfileId: grant.authorisation.agentProfileId }, [...ctx.grants, grant], this.d.clock.now().getTime()) ?? -Infinity) >= grant.expiresAt;
    const eligible = () => ctx.current() && consentCovered() && ctx.validity({ ...input.target, purpose: "interactive" }) !== null &&
      this.d.current(recipient, this.d.clock.now().getTime()) && (!agent || this.d.current(agent, this.d.clock.now().getTime())) &&
      this.d.clock.now().getTime() < input.expiresAt;
    if (!eligible()) throw unavailable();
    await this.save(actor, ws, id, input.expectedRevision, grant, () => session() && eligible());
    return this.inspect(actor, ws, id, session);
  }
  async revoke(actor: RequestActor, ws: string, id: string, grantId: string | null, revision: number, session: () => boolean) {
    const ctx = await this.owner(actor, ws, id);
    if (!grantId && !ctx.credential.ownerId) throw unavailable();
    const grant = grantId && ctx.grants.find(g => g.id === grantId && g.workspaceId === ws);
    if (grantId && (!grant || grant.revokedAt !== null)) throw unavailable();
    const change = grant ? { ...grant, revokedAt: this.d.clock.now().getTime(), revision: grant.revision + 1 } : { revokeVersion: ctx.credential.version };
    await this.save(actor, ws, id, revision, change, () => session() && ctx.current());
    return this.inspect(actor, ws, id, session);
  }
  private async save(actor: RequestActor, ws: string, id: string, expected: number, change: ConnectorGrant | { revokeVersion: number }, current: () => boolean) {
    const action = "revokeVersion" in change ? "connector:credential:revoke" :
      change.authorisation.kind === "delegation" ? (change.revokedAt === null ? "connector:delegation:create" : "connector:delegation:revoke") :
      (change.revokedAt === null ? "connector:consent:create" : "connector:consent:revoke");
    const event = this.d.audit.createEvent({ organisationId: actor.organisationId, workspaceId: ws, actorId: actor.principalId,
      action, resourceType: "connector", resourceId: id, requestId: actor.requestId, outcome: "success",
      metadata: { connectorAccessRevision: expected + 1, ...("id" in change && { correlationId: change.id }) } });
    if (!await this.d.directory.commit(id, expected, change, event, current)) throw stale();
  }
  async bindings(actor: RequestActor, ws: string, bindings: readonly import("@agentcontext/domain").ConnectorBinding[]) {
    const guards = await Promise.all(bindings.map(async binding => {
      const ctx = await this.prepare(actor, ws, binding.connectorId);
      return () => {
        if (!ctx || !ctx.current()) return false;
        const eligible = ctx.credential.targets.filter(t => binding.resourceIds.includes(t.providerResourceId) &&
          (t.region === null ? !binding.regions : binding.regions?.includes(t.region)) &&
          binding.requiredCapabilities.every(capability => ctx.validity({ ...t, capability, purpose: "interactive" }) !== null));
        return binding.resourceIds.every(id => eligible.some(row => row.providerResourceId === id)) &&
          (binding.regions ?? []).every(region => eligible.some(row => row.region === region));
      };
    }));
    return () => guards.every(check => check());
  }
  /** Server-only. The caller authenticates the execution, pins the profile and supplies its current tool/policy/approval fence. */
  async background(actor: RequestActor, ws: string, id: string, profile: string, target: ConnectorTarget, operationCurrent: () => boolean) {
    const ctx = await this.prepare(actor, ws, id);
    const [profiles, agent] = await Promise.all([this.d.agents.listByWorkspace(ws),
      this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "agent:execute",
        resource: { workspaceId: ws, type: "agent", id: profile } })]);
    const active = profiles.some(row => row.id === profile && row.status === "active");
    return () => active && !!ctx && agent.decision.allowed && this.d.current(agent, this.d.clock.now().getTime()) &&
      ctx.validity({ ...target, agentProfileId: profile, purpose: "background" }) !== null && operationCurrent();
  }
}
