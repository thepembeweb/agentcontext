import { sameConnectorTarget, connectorAuthorityEvidence, connectorValidity, credentialExpiry, credentialStatus, defaultConnectorRestrictions, matchesConnectorOwner,
  projectConnectorGrant, type EffectiveConnectorGrant, type ConnectorGrant, type ConnectorUse, type ConnectorTarget } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, Clock, ConnectorGovernanceDirectory, IdGenerator,
  ConnectorGovernanceMutation, ManagementRepository, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import type { AuditService } from "./audit";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

type GrantInput = Pick<ConnectorGrant, "authorisation" | "principalId" | "target" | "expiresAt"> & { expectedRevision: number; expectedCredentialVersion?: number | undefined };
type Consent = Extract<ConnectorGrant["authorisation"], { kind: "background-consent" }>;
type ProfilePin = Pick<Consent, "agentProfileId" | "agentProfileVersionId" | "selectionRevision">;
type BackgroundPin = ProfilePin & { credentialVersion: number; consentId: string };
const unavailable = () => new PlatformNotFoundError("Connector authority unavailable");
const stale = () => new PlatformConflictError("Connector authority changed");
interface Dependencies {
  directory: ConnectorGovernanceDirectory;
  iam: AuthorisationService;
  profiles: Pick<ManagementRepository, "findProfile" | "findProfileVersion" | "profileRevision" | "selection">;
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
    const ctx = await this.context(actor, ws, id);
    return ctx && { ...ctx, current: () => ctx.current(), validity: (use: ConnectorUse) => ctx.validity(use) };
  }
  private async context(actor: RequestActor, ws: string, id: string) {
    const stamp = this.d.directory.stamp();
    const [credential, org, workspace, reader] = await Promise.all([this.d.directory.credential(ws, id),
      this.d.organisations.findById(actor.organisationId), this.d.workspaces.findById(ws), this.read(actor, ws, id)]);
    if (!credential || credential.connectorId !== id || !org || !workspace || workspace.organisationId !== org.id ||
        !matchesConnectorOwner(workspace, credential.ownership) || !reader.decision.allowed) return null;
    const owner = credential.ownerId && credential.ownerId !== actor.principalId
      ? await this.read({ ...actor, principalId: credential.ownerId }, ws, id) : reader;
    const now = () => this.d.clock.now().getTime();
    const validUntil = Math.min(reader.validUntil ?? Infinity, owner.validUntil ?? Infinity);
    const current = (at = now()) => this.d.generationCurrent() && this.d.directory.stamp() === stamp &&
      this.d.current(reader, at) && owner.decision.allowed && this.d.current(owner, at);
    if (!current()) return null;
    const grants = this.d.directory.grants(id).filter(g => g.workspaceId === ws && g.organisationId === actor.organisationId &&
      g.connectorId === id && g.provider === credential.provider && (credential.ownerId === null || g.ownerId === credential.ownerId));
    const retired = this.d.directory.revoked(id, credential.version);
    const evidence = (use: ConnectorUse, at = now()) => {
      if (use.purpose === "background" || retired || !current(at)) return null;
      return connectorAuthorityEvidence(credential, org.connectorPolicy, ws, actor.principalId, use, grants, at);
    };
    const validity = (use: ConnectorUse, at = now()) => {
      const grant = evidence(use, at);
      return grant === null ? null : Math.min(grant.deadline, validUntil);
    };
    return { credential, evidence, accessRevision: this.d.directory.revision(id), policy: org.connectorPolicy, retired, grants, current, validity, validUntil };
  }

  private async owner(actor: RequestActor, ws: string, id: string) {
    const context = await this.context(actor, ws, id);
    if (!context) throw unavailable();
    if (context.credential.ownerId !== null) {
      if (context.credential.ownerId !== actor.principalId) throw unavailable();
      return context;
    }
    const manager = context.credential.ownership.type === "organisation"
      ? await this.d.iam.evaluateWithValidity({ ...actor, action: "organisation:connector:manage" })
      : await this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "workspace:update" });
    if (!manager.decision.allowed || !context.current()) throw unavailable();
    return { ...context, validUntil: Math.min(context.validUntil, manager.validUntil ?? Infinity),
      current: (at = this.d.clock.now().getTime()) => context.current(at) && this.d.current(manager, at) };
  }
  private async profile(actor: RequestActor, ws: string, id: string, pin: ProfilePin, target: ConnectorTarget) {
    const revision = this.d.profiles.profileRevision(pin.agentProfileId);
    const selection = () => this.d.profiles.selection(pin.agentProfileId, actor.principalId).revision;
    const selected = selection();
    const [profile, version, execute] = await Promise.all([
      this.d.profiles.findProfile(ws, pin.agentProfileId), this.d.profiles.findProfileVersion(pin.agentProfileId, pin.agentProfileVersionId),
      this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "agent:execute", resource: { type: "agent", workspaceId: ws, id: pin.agentProfileId } })
    ]);
    const pinned = selected === pin.selectionRevision && profile?.organisationId === actor.organisationId && profile.status === "active" &&
      profile.currentVersionId === pin.agentProfileVersionId && version?.connectorBindings.some(b => b.connectorId === id &&
        b.resourceIds.includes(target.providerResourceId) && b.requiredCapabilities.includes(target.capability) &&
        (target.region === null ? !b.regions : b.regions?.includes(target.region)));
    const unchanged = () => this.d.profiles.profileRevision(pin.agentProfileId) === revision && selection() === selected;
    return { unchanged, validUntil: execute.validUntil ?? Infinity,
      eligible: (at: number) => !!pinned && unchanged() && execute.decision.allowed && this.d.current(execute, at) };
  }
  private profileRead(actor: RequestActor, ws: string, pin: Consent) {
    return this.d.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "agent:read",
      resource: { type: "agent", workspaceId: ws, id: pin.agentProfileId } });
  }
  async inspect(actor: RequestActor, ws: string, id: string, session: () => boolean) {
    const ctx = await this.owner(actor, ws, id);
    return this.projection(actor, ws, id, session, ctx);
  }
  private async projection(actor: RequestActor, ws: string, id: string, session: () => boolean, ctx: Awaited<ReturnType<ConnectorGovernance["owner"]>>) {
    const { credential: c, policy } = ctx;
    const expiresAt = credentialExpiry(c, policy);
    const rows = await Promise.all(ctx.grants.filter(g => ctx.validity({ ...g.target, purpose: "interactive" }) !== null).map(async grant => {
      const principal = { ...actor, principalId: grant.principalId };
      const auth = grant.authorisation;
      const [recipient, profile, visibility] = await Promise.all([this.read(principal, ws, id),
        auth.kind === "background-consent" ? this.profile(principal, ws, id, auth, grant.target) : null,
        auth.kind === "background-consent" ? this.profileRead(actor, ws, auth) : null]);
      return { grant, recipient, profile, visibility };
    }));
    const at = this.d.clock.now().getTime();
    const targets = c.targets.filter(t => ctx.validity({ ...t, purpose: "interactive" }, at) !== null);
    const grants: EffectiveConnectorGrant[] = [];
    let deadline = Math.min(ctx.validUntil, expiresAt > at ? expiresAt : Infinity);
    for (const { grant: g, recipient, profile, visibility } of rows) {
      if (!targets.some(t => sameConnectorTarget(t, g.target)) || !recipient.decision.allowed || !this.d.current(recipient, at) ||
        (visibility && (!visibility.decision.allowed || !this.d.current(visibility, at)))) continue;
      deadline = Math.min(deadline, recipient.validUntil ?? Infinity, visibility?.validUntil ?? Infinity);
      if (g.revokedAt === null && g.expiresAt > at) deadline = Math.min(deadline, g.expiresAt);
      const eligible = profile?.eligible(at) ?? false;
      if (eligible && profile) deadline = Math.min(deadline, profile.validUntil);
      grants.push(projectConnectorGrant(g, c, policy, ctx.grants, at, eligible));
    }
    const current = () => {
      const now = this.d.clock.now().getTime();
      return session() && ctx.current(now) && now < deadline && rows.every(row => !row.profile || row.profile.unchanged());
    };
    if (!current()) throw stale();
    return { current, data: { simulated: true as const, provider: c.provider, authentication: c.authentication, credentialVersion: c.version,
      revision: this.d.directory.revision(id), active: targets.length > 0, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, targets, grants,
      credentialStatus: credentialStatus(c, policy, ctx.retired, at), observedAt: at, validUntil: Number.isFinite(deadline) ? deadline : null } };
  }
  async create(actor: RequestActor, ws: string, id: string, request: GrantInput, session: () => boolean) {
    const input = structuredClone(request);
    const ctx = await this.owner(actor, ws, id);
    if (input.expectedCredentialVersion !== undefined && input.expectedCredentialVersion !== ctx.credential.version) throw stale();
    const recipient = await this.read({ ...actor, principalId: input.principalId }, ws, id);
    const now = this.d.clock.now().getTime(), rules = ctx.policy.restrictions ?? defaultConnectorRestrictions;
    const background = input.authorisation.kind === "background-consent" || input.authorisation.purposes.includes("background");
    const auth = input.authorisation;
    const profile = auth.kind === "background-consent" ? await this.profile({ ...actor, principalId: input.principalId }, ws, id, auth, input.target) : null;
    const visibility = auth.kind === "background-consent" ? await this.profileRead(actor, ws, auth) : null;
    if (!recipient.decision.allowed ||
        (input.authorisation.kind === "delegation" && (input.principalId === actor.principalId || ctx.credential.ownerId === null)) ||
        (background && !rules.allowBackground) || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now ||
        input.expiresAt > Math.min(now + rules.maxGrantLifetimeMs, credentialExpiry(ctx.credential, ctx.policy))) throw new PlatformInvalidInputError("Ineligible connector grant");
    const grant = { principalId: input.principalId, target: input.target, authorisation: auth,
      expiresAt: input.expiresAt, id: this.d.ids.next("connector-grant"), organisationId: actor.organisationId, workspaceId: ws, connectorId: id,
      provider: ctx.credential.provider, ownerId: actor.principalId, credentialVersion: ctx.credential.version };
    const eligible = (at: number) => session() && ctx.current(at) && at < grant.expiresAt && grant.expiresAt - at <= rules.maxGrantLifetimeMs &&
      ctx.validity({ ...grant.target, purpose: "interactive" }, at) !== null && this.d.current(recipient, at) &&
      (!visibility || (visibility.decision.allowed && this.d.current(visibility, at))) && (!profile || profile.eligible(at)) &&
      (auth.kind !== "background-consent" || (connectorValidity(ctx.credential, ctx.policy, ws, grant.principalId,
        { ...grant.target, ...auth, purpose: "background", consentId: grant.id, credentialVersion: grant.credentialVersion },
        [...ctx.grants, { ...grant, createdAt: at, revision: 1, revokedAt: null }], at) ?? -Infinity) >= grant.expiresAt);
    if (!eligible(this.d.clock.now().getTime())) throw unavailable();
    await this.save(actor, ws, id, input.expectedRevision, { kind: "create", grant }, auth.kind, eligible);
    return this.inspect(actor, ws, id, session);
  }
  async revoke(actor: RequestActor, ws: string, id: string, grantId: string | null, revision: number, session: () => boolean) {
    const ctx = await this.owner(actor, ws, id);
    if (grantId === null && !ctx.credential.ownerId) throw unavailable();
    const inspection = grantId === null ? null : await this.projection(actor, ws, id, session, ctx);
    const grant = inspection?.data.grants.find(g => g.id === grantId);
    if (grantId !== null && (!grant || grant.revokedAt !== null)) throw unavailable();
    const change: ConnectorGovernanceMutation = grant ? { kind: "revoke", grantId: grant.id } : { kind: "retire", version: ctx.credential.version };
    await this.save(actor, ws, id, revision, change, grant ? grant.authorisation.kind : null, at => session() && ctx.current(at) &&
      !ctx.retired && at < credentialExpiry(ctx.credential, ctx.policy) && (!inspection || inspection.current()) && (!grant ||
        (grant.credentialVersion === ctx.credential.version && at < grant.expiresAt && ctx.validity({ ...grant.target, purpose: "interactive" }, at) !== null)));
    return this.inspect(actor, ws, id, session);
  }
  private async save(actor: RequestActor, ws: string, id: string, expected: number, change: ConnectorGovernanceMutation,
    kind: ConnectorGrant["authorisation"]["kind"] | null, current: (at: number) => boolean) {
    const action = change.kind === "retire" ? "connector:credential:revoke" :
      `connector:${kind === "delegation" ? "delegation" : "consent"}:${change.kind}` as const;
    const grantId = change.kind === "create" ? change.grant.id : change.kind === "revoke" ? change.grantId : null;
    const event = this.d.audit.createEvent({ organisationId: actor.organisationId, workspaceId: ws, actorId: actor.principalId,
      action, resourceType: "connector", resourceId: id, requestId: actor.requestId, outcome: "success",
      metadata: { connectorAccessRevision: expected + 1, ...(grantId && { correlationId: grantId }) } });
    if (!await this.d.directory.commit(id, expected, change, event, this.d.clock, current)) throw stale();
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
  /** Trusted runtime only. The operation guard covers the confirmed task, registered tool, arguments, policy, approval and fence. */
  async background(executionPrincipal: RequestActor, ws: string, id: string, confirmed: BackgroundPin, operation: ConnectorTarget, operationCurrent: () => boolean) {
    const actor = { ...executionPrincipal };
    const pin = structuredClone(confirmed), target = structuredClone(operation);
    const ctx = await this.context(actor, ws, id);
    const profile = await this.profile(actor, ws, id, pin, target);
    return () => {
      if (!operationCurrent()) return false;
      const at = this.d.clock.now().getTime();
      return !!ctx && !ctx.retired && ctx.current(at) && profile.eligible(at) &&
        connectorValidity(ctx.credential, ctx.policy, ws, actor.principalId, { ...target, ...pin, purpose: "background" }, ctx.grants, at) !== null;
    };
  }
}
