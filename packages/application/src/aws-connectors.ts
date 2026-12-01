import { permitsCredential, defaultConnectorRestrictions, awsAccessProfile, awsRoleArn, awsScopeIncluded, awsVisibleResources, matchesConnectorOwner,
  type AwsConfiguration, type AwsDiscovery, type AwsOperation, type AwsSettings, type AwsShare, type AwsShareChange } from "@agentcontext/domain";
import type { AuthorisationService, AuthorisationWriteProof, AwsConnectorRepository, AwsWriteFailure, ModelScheduler, OrganisationRepository, WorkspaceDirectory } from "@agentcontext/ports";
import { AuthorisationDeniedError } from "./authorisation";
import type { AuditAction, AuditService } from "./audit";
import { ModelDeadline, ModelInterrupted } from "./model-deadline";
import { verifyAws, type AwsVerificationDependencies } from "./aws-verification";
import type { ExecutionDecoder } from "./execution-service";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";

interface Dependencies extends AwsVerificationDependencies {
  governance: import("./connector-governance").ConnectorGovernance;
  repository: AwsConnectorRepository;
  iam: AuthorisationService;
  current(proof: AuthorisationWriteProof, commitTime: number): boolean;
  generationCurrent(): boolean;
  nextId(): string;
  externalId(): string;
  workspaces: WorkspaceDirectory;
  organisations: OrganisationRepository;
  scheduler: ModelScheduler;
  audit: AuditService;
  managedInput: ExecutionDecoder<AwsSettings>;
  independentInput: ExecutionDecoder<AwsSettings & { authentication: "temporary-session" | "workspace-role" }>;
  operationInput: ExecutionDecoder<AwsOperation>;
  shareInput: ExecutionDecoder<AwsShareChange>;
}
const verificationTimeoutMs = 5_000;
class ConnectorWriteConflict extends PlatformConflictError {
  constructor(readonly reason: AwsWriteFailure) { super(reason); }
}
const unavailable = () => new PlatformNotFoundError("Connector unavailable");
const conflict = (reason: string) => new PlatformConflictError(reason);
const parse = <T>(schema: ExecutionDecoder<T>, input: unknown): T => {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const invalid = parsed as { error?: { issues?: readonly { path: readonly (string | number)[] }[] } };
    const path = invalid.error?.issues?.[0]?.path ?? [];
    throw new PlatformInvalidInputError(path.includes("accountId") ? "INVALID_ACCOUNT" : path.includes("partition") ? "UNSUPPORTED_PARTITION" :
      path.includes("enabledRegions") ? "INVALID_REGION" : "INVALID_CONNECTOR_CONFIGURATION");
  }
  return parsed.data;
};

export class AwsConnectorService {
  constructor(private readonly deps: Dependencies) {}

  private guard(proof: AuthorisationWriteProof) {
    if (!this.deps.generationCurrent()) throw conflict("PREVIOUS_GENERATION");
    if (!this.deps.current(proof, this.deps.clock.now().getTime())) throw conflict("STALE_AUTHORITY");
  }
  private summary(r: AwsConfiguration, policyBlocked = false) {
    return { id: r.id, name: r.name, ownership: r.ownership, status: r.status, accessRevision: r.accessRevision,
      eligibility: policyBlocked ? "policy-blocked" as const : r.status === "connected" ? "eligible" as const : "unavailable" as const };
  }
  private async management(actor: RequestActor, ws: string | null, connectorId?: string, allowBlocked = false) {
    if (ws === null) return this.deps.iam.requireForWrite({ ...actor, action: "organisation:connector:manage" });
    const proof = await this.deps.iam.requireForWrite({ ...actor, workspaceId: ws, action: "connector:update",
      ...(connectorId && { resource: { id: connectorId, workspaceId: ws, type: "connector" as const } }),
      independentConnectorUse: !allowBlocked });
    const workspace = await this.deps.workspaces.findById(ws);
    this.guard(proof);
    if (!workspace || workspace.organisationId !== actor.organisationId || workspace.type !== "agent" ||
        workspace.status !== "active" || workspace.connectorAccessMode !== "independent") throw unavailable();
    return proof;
  }
  private owned(org: string, ws: string | null, id: string) {
    const r = this.deps.repository.get(id);
    if (!r || r.ownership.organisationId !== org || (ws === null ? r.ownership.type !== "organisation" :
      r.ownership.type !== "workspace" || r.ownership.workspaceId !== ws)) throw unavailable();
    return r;
  }
  private async target(actor: RequestActor, ws: string | null, id: string, allowBlocked = false) {
    // Authenticate the administrative scope before resolving an untrusted identifier.
    if (ws === null) await this.management(actor, null);
    else await this.deps.iam.requireResourceScope({ ...actor, workspaceId: ws, action: "connector:update" });
    const r = this.owned(actor.organisationId, ws, id);
    if (r.authentication === "temporary-session" && r.createdBy !== actor.principalId) throw unavailable();
    let proof;
    try { proof = await this.management(actor, ws, r.id, allowBlocked); }
    catch (err) { if (err instanceof AuthorisationDeniedError) throw unavailable(); throw err; }
    this.guard(proof);
    return { r, proof };
  }
  private save(actor: RequestActor, record: AwsConfiguration, expected: number, proof: AuthorisationWriteProof,
    action: AuditAction, reasonCode: string, { share, deadlineMs }: { share?: AwsShare; deadlineMs?: number } = {}) {
    const event = this.deps.audit.createEvent({ ...actor, actorId: actor.principalId, resourceType: "connector", resourceId: record.id,
      workspaceId: share?.workspaceId ?? (record.ownership.type === "workspace" ? record.ownership.workspaceId : null),
      outcome: action === "connector:test" && record.status !== "verifying" && record.status !== "connected" ? "failure" : "success",
      action, metadata: { reasonCode, connectorAccessRevision: record.accessRevision,
        ...(share && { connectorShareStatus: share.status, connectorShareRevision: share.revision }) } });
    const error = this.deps.repository.save(record, expected, now => this.deps.current(proof, now), event, deadlineMs);
    if (error) throw new ConnectorWriteConflict(error);
    return this.deps.repository.get(record.id) ?? record;
  }
  private view(r: AwsConfiguration, policyBlocked = false) {
    const { externalId, stackName, stackRegion, expectedRoleArn, templateVersion, ...rest } = r;
    return { ...rest, eligibility: this.summary(r, policyBlocked).eligibility,
      setup: { simulated: true as const, expectedRoleArn, externalId, stackName, stackRegion, templateVersion } };
  }
  async create(actor: RequestActor, ws: string | null, input: unknown) {
    const proof = await this.management(actor, ws);
    const settings = ws === null ? { ...parse(this.deps.managedInput, input), authentication: "managed-role" as const } : parse(this.deps.independentInput, input);
    const { authentication } = settings;
    const org = await this.deps.organisations.findById(actor.organisationId);
    if (!org || !permitsCredential(org.connectorPolicy, "aws", authentication, ws !== null) ||
        (authentication === "temporary-session" && (org.connectorPolicy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs < 3600000)) {
      throw conflict("ORGANISATION_POLICY");
    }
    const id = this.deps.nextId(), now = this.deps.clock.now().toISOString();
    const record: AwsConfiguration = { ...settings, id, ownership: ws === null ? { type: "organisation", organisationId: actor.organisationId } :
      { type: "workspace", organisationId: actor.organisationId, workspaceId: ws }, authentication,
      expectedRoleArn: authentication === "temporary-session" ? null : awsRoleArn(settings.accountId, id),
      externalId: ws === null ? this.deps.externalId() : null, stackName: ws === null ? "AgentContext-" + id : null,
      stackRegion: ws === null ? settings.enabledRegions[0]! : null, templateVersion: ws === null ? "sim-v1" : null,
      accessProfile: awsAccessProfile, createdBy: actor.principalId, createdAt: now, updatedAt: now, status: "pending_setup",
      configurationRevision: 1, accessRevision: 1, lastVerifiedAt: null, verificationReason: null, probes: [], inventory: [], shares: [], sessionExpiresAt: null };
    return this.view(this.save(actor, record, 0, proof, "connector:create", "PENDING_SETUP"));
  }
  async inspect(actor: RequestActor, ws: string | null, id: string) {
    const { proof } = await this.target(actor, ws, id, true);
    const org = await this.deps.organisations.findById(actor.organisationId);
    this.guard(proof);
    const record = this.owned(actor.organisationId, ws, id);
    const blocked = !org || !permitsCredential(org.connectorPolicy, "aws", record.authentication, ws !== null);
    const personal = record.authentication === "temporary-session" && ws !== null;
    const ctx = personal ? await this.deps.governance.prepare(actor, ws, id) : null;
    this.guard(proof);
    if (personal && (!ctx || ctx.retired || !ctx.current())) throw unavailable();
    return this.view(blocked ? { ...record, inventory: [], probes: [], shares: [] } : record, blocked);
  }
  async listManaged(actor: RequestActor) {
    const proof = await this.management(actor, null);
    const org = await this.deps.organisations.findById(actor.organisationId);
    this.guard(proof);
    return this.deps.repository.list(actor.organisationId).filter(r => r.ownership.type === "organisation")
      .map(r => this.summary(r, !org || !permitsCredential(org.connectorPolicy, "aws", r.authentication, false)));
  }
  async listIndependent(actor: RequestActor, ws: string) {
    const proof = await this.management(actor, ws, undefined, true);
    const org = await this.deps.organisations.findById(actor.organisationId);
    const revision = this.deps.repository.revision();
    const records = this.deps.repository.list(actor.organisationId).filter(r => r.ownership.type === "workspace" && r.ownership.workspaceId === ws);
    const decisions = await Promise.all(records.map(r => this.deps.iam.evaluateWithValidity({ ...actor, workspaceId: ws,
      action: "connector:update", resource: { type: "connector", workspaceId: ws, id: r.id } })));
    this.guard(proof);
    for (const decision of decisions) this.guard(decision);
    if (this.deps.repository.revision() !== revision) throw conflict("STALE_ACCESS_REVISION");
    return records.filter((r, index) => decisions[index]?.decision.allowed && (r.authentication !== "temporary-session" || r.createdBy === actor.principalId))
      .map(r => this.summary(r, !org || !permitsCredential(org.connectorPolicy, "aws", r.authentication, true)));
  }
  async operate(actor: RequestActor, ws: string | null, id: string, input: unknown) {
    const command = parse(this.deps.operationInput, input);
    if (command.operation === "verify") {
      const expiresAt = this.deps.clock.now().getTime() + verificationTimeoutMs;
      if (!Number.isFinite(expiresAt)) throw conflict("INVALID_CLOCK");
      const deadline = new ModelDeadline(this.deps.clock, this.deps.scheduler, expiresAt, undefined);
      try {
        const { r, proof } = await deadline.run(() => this.target(actor, ws, id));
        if (r.accessRevision !== command.expectedRevision) throw conflict("STALE_ACCESS_REVISION");
        const org = await this.deps.organisations.findById(actor.organisationId);
        if (!org || !permitsCredential(org.connectorPolicy, "aws", r.authentication, ws !== null)) throw conflict("ORGANISATION_POLICY");
        if (ws && r.authentication === "temporary-session" && (await this.deps.governance.prepare(actor, ws, id))?.retired !== false) throw unavailable();
        this.guard(proof);
        return await this.verify(actor, r, proof, deadline);
      } catch (error) {
        if (error instanceof ModelInterrupted) throw conflict("VERIFICATION_TIMEOUT");
        throw error;
      } finally { deadline.dispose(); }
    }
    const { r, proof } = await this.target(actor, ws, id, command.operation === "disable");
    if (r.accessRevision !== command.expectedRevision) throw conflict("STALE_ACCESS_REVISION");
    const org = await this.deps.organisations.findById(actor.organisationId);
    const blocked = !org || !permitsCredential(org.connectorPolicy, "aws", r.authentication, ws !== null);
    this.guard(proof);
    if (blocked && command.operation !== "disable" && command.operation !== "disconnect") throw conflict("ORGANISATION_POLICY");
    const base = { ...r, updatedAt: this.deps.clock.now().toISOString(), accessRevision: r.accessRevision + 1 };
    if (command.operation === "reactivate" && r.status !== "disabled" || command.operation === "configure" && r.status === "disabled" ||
        command.operation === "disconnect" && r.status !== "connected" && r.status !== "verifying" || command.operation === "disable" && r.status === "disabled") {
      throw conflict("INVALID_TRANSITION");
    }
    const next: AwsConfiguration = command.operation === "configure" ? { ...base, ...command.settings,
      status: "pending_setup", sessionExpiresAt: null, verificationReason: null, configurationRevision: r.configurationRevision + 1 } :
      { ...base, status: command.operation === "disable" ? "disabled" : command.operation === "disconnect" ? "disconnected" : "pending_setup" };
    const saved = this.save(actor, next, r.accessRevision, proof, command.operation === "disable" ? "connector:disable" : "connector:update",
      command.operation.toUpperCase());
    return this.view(blocked ? { ...saved, probes: [], inventory: [], shares: [] } : saved, blocked);
  }
  private async verify(actor: RequestActor, r: AwsConfiguration, proof: AuthorisationWriteProof, deadline: ModelDeadline) {
    if (r.status === "disabled" || r.status === "verifying") throw conflict("INVALID_TRANSITION");
    if (r.authentication === "temporary-session" && r.verificationReason === "EXPIRED") throw conflict("EXPIRED_CONNECTION");
    deadline.check();
    const pending = this.save(actor, { ...r, status: "verifying", accessRevision: r.accessRevision + 1,
      updatedAt: this.deps.clock.now().toISOString() }, r.accessRevision, proof, "connector:test", "VERIFICATION_STARTED", { deadlineMs: deadline.expiresAt });
    try { return await this.completeVerification(actor, pending, proof, deadline); }
    catch (error) {
      if (!this.deps.generationCurrent()) throw conflict("PREVIOUS_GENERATION");
      if (this.deps.repository.get(r.id)?.accessRevision !== pending.accessRevision) throw conflict("STALE_VERIFICATION");
      const reason = error instanceof ModelInterrupted || (error instanceof ConnectorWriteConflict && error.reason === "VERIFICATION_TIMEOUT") ?
        "VERIFICATION_TIMEOUT" : error instanceof ConnectorWriteConflict && error.reason === "EXPIRED_CONNECTION" ? "EXPIRED" : "DISCONNECTED";
      const now = this.deps.clock.now().toISOString();
      const failed = { ...pending, status: "disconnected" as const, verificationReason: reason,
        inventory: [], probes: [], lastVerifiedAt: now, updatedAt: now, accessRevision: pending.accessRevision + 1 } satisfies AwsConfiguration;
      const event = this.deps.audit.createEvent({ ...actor, actorId: actor.principalId, resourceType: "connector", resourceId: r.id,
        workspaceId: r.ownership.type === "workspace" ? r.ownership.workspaceId : null, outcome: "failure",
        action: "connector:test", metadata: { reasonCode: reason === "DISCONNECTED" ? "VERIFICATION_INTERRUPTED" : reason,
          connectorAccessRevision: failed.accessRevision } });
      // An expired initiator may only release its own exact claim into an ineligible state.
      const failure = this.deps.repository.save(failed, pending.accessRevision, () => true, event);
      if (failure) throw new ConnectorWriteConflict(failure);
      if (reason === "DISCONNECTED") throw error;
      this.guard(proof);
      return this.view(failed);
    }
  }
  private async completeVerification(actor: RequestActor, pending: AwsConfiguration, proof: AuthorisationWriteProof,
    deadline: ModelDeadline) {
    const check = () => {
      if (!this.deps.generationCurrent()) throw conflict("PREVIOUS_GENERATION");
      if (this.deps.repository.get(pending.id)?.accessRevision !== pending.accessRevision) throw conflict("STALE_VERIFICATION");
      this.guard(proof);
      deadline.check();
    };
    let result: Awaited<ReturnType<typeof verifyAws>>;
    for (let attempt = 1; ; attempt++) {
      try { result = await verifyAws(pending, this.deps, check, deadline); }
      catch (err) {
        check();
        if (err instanceof PlatformConflictError || err instanceof ModelInterrupted) throw err;
        result = { reason: "INVALID_RESPONSE", probes: [], inventory: [], expiresAt: null };
      }
      check();
      if (result.reason !== "PROPAGATION_DELAY" || attempt >= 3) break;
      const delay = 25 * attempt;
      if (delay >= deadline.check()) throw new ModelInterrupted("timeout");
      await deadline.wait(delay);
    }
    const now = this.deps.clock.now();
    const reason = result.expiresAt !== null && now.getTime() >= result.expiresAt ? "EXPIRED" : result.reason;
    const status = reason === "VERIFIED" ? "connected" : ["INSUFFICIENT_PERMISSIONS", "UNVERIFIED", "UNSUPPORTED_CAPABILITY", "UNAVAILABLE"].includes(reason) ?
      "insufficient_permissions" : "disconnected";
    return this.view(this.save(actor, { ...pending, status, verificationReason: reason, updatedAt: now.toISOString(),
      lastVerifiedAt: now.toISOString(), probes: result.probes, inventory: status === "connected" ? result.inventory : [],
      sessionExpiresAt: result.expiresAt ?? (pending.authentication === "temporary-session" ? pending.sessionExpiresAt : null),
      accessRevision: pending.accessRevision + 1 }, pending.accessRevision, proof, "connector:test", reason, { deadlineMs: deadline.expiresAt }));
  }
  async share(actor: RequestActor, id: string, input: unknown) {
    const proof = await this.management(actor, null);
    const change = parse(this.deps.shareInput, input);
    const workspace = await this.deps.workspaces.findById(change.workspaceId);
    this.guard(proof);
    if (!workspace || workspace.organisationId !== actor.organisationId || (change.status === "active" &&
        (workspace.status !== "active" || workspace.connectorAccessMode !== "managed" || workspace.type !== "agent"))) throw unavailable();
    const r = this.owned(actor.organisationId, null, id);
    const prev = r.shares.find(s => s.workspaceId === workspace.id);
    if ((prev?.revision ?? 0) !== change.expectedRevision) throw conflict("STALE_SHARE_REVISION");
    if (change.status === "active" && (r.status !== "connected" || !change.resources.every(row => awsScopeIncluded(row, r.inventory)))) {
      throw new PlatformInvalidInputError("RESOURCE_OUTSIDE_SCOPE");
    }
    if (change.status === "revoked" && prev?.status !== "active") throw conflict("INVALID_TRANSITION");
    const now = this.deps.clock.now().toISOString();
    const share: AwsShare = { id: prev?.id ?? this.deps.nextId(), workspaceId: workspace.id, organisationId: actor.organisationId,
      connectorId: id, grantedBy: actor.principalId, resources: change.status === "active" ? change.resources : prev!.resources,
      status: change.status, createdAt: prev?.createdAt ?? now, updatedAt: now, revision: change.expectedRevision + 1 };
    if (!Number.isSafeInteger(share.revision)) throw conflict("REVISION_EXHAUSTED");
    this.save(actor, { ...r, updatedAt: now, accessRevision: r.accessRevision + 1, shares: [...r.shares.filter(s => s.id !== share.id), share] },
      r.accessRevision, proof, "connector:share:update", change.status === "revoked" ? "SHARE_REVOKED" : prev ? "SHARE_UPDATED" : "SHARE_CREATED", { share });
    return share;
  }
  /** Verify a detached simulated destination. The migration transaction controls activation. */
  async verifyMigration(record: AwsConfiguration, provider: AwsVerificationDependencies["provider"], current: () => boolean) {
    const deadline = new ModelDeadline(this.deps.clock, this.deps.scheduler, this.deps.clock.now().getTime() + verificationTimeoutMs, undefined);
    try {
      return await verifyAws(record, { ...this.deps, provider }, () => { if (!current()) throw conflict("STALE_AUTHORITY"); }, deadline);
    } finally { deadline.dispose(); }
  }
  async discover(actor: RequestActor, ws: string): Promise<AwsDiscovery[]> {
    await this.deps.iam.requireResourceScope({ ...actor, workspaceId: ws, action: "connector:read" });
    const scopeProof = await this.deps.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "workspace:read" });
    if (!scopeProof.decision.allowed) throw unavailable();
    const workspace = await this.deps.workspaces.findById(ws);
    if (!workspace || workspace.organisationId !== actor.organisationId || workspace.status !== "active" || workspace.type !== "agent") throw unavailable();
    const version = this.deps.repository.revision(), eligible: AwsDiscovery[] = [], proofs = [scopeProof];
    for (const r of this.deps.repository.list(actor.organisationId)) {
      if (!matchesConnectorOwner(workspace, r.ownership)) continue;
      const resources = awsVisibleResources(r, ws);
      if (!resources.length) continue;
      const access = await this.deps.iam.evaluateWithValidity({ ...actor, workspaceId: ws, action: "connector:read",
        resource: { id: r.id, workspaceId: ws, type: "connector" }, independentConnectorUse: r.ownership.type === "workspace" });
      proofs.push(access);
      if (version !== this.deps.repository.revision()) throw conflict("STALE_ACCESS_REVISION");
      if (!access.decision.allowed) continue;
      const ctx = await this.deps.governance.prepare(actor, ws, r.id);
      if (!ctx) continue;
      const allowed = resources.flatMap(row => {
        const capabilities = row.capabilities.filter(capability => {
          const limit = ctx.validity({ ...row, capability, purpose: "interactive" });
          if (limit === null) return false;
          proofs.push({ ...access, validUntil: Number.isFinite(limit) ? limit : null });
          return true;
        });
        return capabilities.length ? [{ ...row, capabilities }] : [];
      });
      if (allowed.length) eligible.push({ id: r.id, name: r.name, mode: workspace.connectorAccessMode, resources: allowed });
    }
    for (const proof of proofs) this.guard(proof);
    if (version !== this.deps.repository.revision()) throw conflict("STALE_ACCESS_REVISION");
    return eligible;
  }
}
