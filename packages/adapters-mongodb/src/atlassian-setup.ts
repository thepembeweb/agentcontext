import type { z } from "zod";
import { atlassianManagedSetup } from "@agentcontext/contracts";
import {
  atlassianAuthorizationStart, atlassianProductForProfile, atlassianSelectSite, atlassianSetupCommand, atlassianSetupCreate,
  atlassianOperationalBinding, atlassianSetupStatus, jiraTaskCreationOAuthProfile, type atlassianSetupVersion
} from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSetupStatus } from "@agentcontext/contracts/atlassian-onboarding";
import type { AtlassianSelection, AtlassianVerificationResult } from "@agentcontext/contracts/atlassian-verification";
import { storeFor, versionReference } from "@agentcontext/credential-management";
import type { StorageProvider } from "@agentcontext/credential-management";
import { defaultConnectorRestrictions, permitsCredential, permitsIndependentJiraTaskCreation } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import type { CredentialPermission } from "./credential-lifecycle";
import { fail, PersistenceError } from "./errors";
import { IamState } from "./iam-state";
import { actorOf, appendAudit } from "./records";
import { decode, fingerprint, parse, type Attribution } from "./schema";
import { atlassianReservation, atlassianSetupBinding, type AtlassianAttempt, type AtlassianSetup,
  type AtlassianSiteCandidate } from "./atlassian-setup-schema";
import type { MongoAtlassianGrantRegistry } from "./atlassian-grants";
export { MongoAtlassianGrantRegistry } from "./atlassian-grants";
export { MongoAtlassianRefresh } from "./atlassian-refresh";
export type { AtlassianRefreshAttempt } from "./atlassian-setup-schema";
export { atlassianReservation } from "./atlassian-setup-schema";
import type { TransactionContext } from "./transaction";

type Command = z.infer<typeof atlassianSetupCommand>;
type Version = z.infer<typeof atlassianSetupVersion>;
type Profile = AtlassianSetupStatus["profile"];
type SetupAccess = "manage" | "authorize" | "cleanup";
export interface AtlassianSetupConfiguration {
  id: string;
  applicationId: string;
  clientId: string;
  registryDatabase: string;
  assertCurrent(): void;
  pin: string;
  revision: number;
  profiles: readonly Profile[];
}
export type AtlassianSetupSnapshot = {
  row: AtlassianSetup; attempt: AtlassianAttempt | null; authority: string; deadline: number;
};

const authorizationMs = 10 * 60 * 1000;
const exchangeMs = 30 * 1000;

function exact(row: AtlassianSetup, version: Version) {
  if (row.data.setupRevision !== version.setupRevision || row.data.accessRevision !== version.accessRevision) fail("conflict");
}

function matchesObservation(selection: AtlassianSelection, observation: AtlassianVerificationResult, profile: Profile) {
  if (observation.coverage !== "complete") return false;
  if (observation.product === "jira" && selection.product === "jira") {
    return fingerprint(observation.projects.map(project => project.id)) === fingerprint(selection.projectIds) &&
      (profile !== jiraTaskCreationOAuthProfile || (observation.projects.length === 1 && observation.projects[0]?.canCreateTask === true));
  }
  if (observation.product !== "confluence" || selection.product !== "confluence") return false;
  const scope = selection.selection;
  const ids = scope.kind === "spaces" ? scope.spaceIds : [scope.spaceId];
  return fingerprint(observation.spaces.map(space => space.id)) === fingerprint(ids) &&
    (scope.kind === "spaces" ? observation.page === null : observation.page?.id === scope.pageId &&
      observation.page.spaceId === scope.spaceId &&
      observation.page.observation === (scope.kind === "page" ? "page-metadata-visible" : "tree-root-metadata-visible"));
}

/** All writes use the protected session and a current transactional setup/authority fence. */
export class MongoAtlassianSetup {
  constructor(private readonly runtime: MongoInfrastructure, private readonly permission: CredentialPermission,
    private readonly clock: Clock, private readonly ids: IdGenerator, private readonly provider: StorageProvider,
    private readonly configuration: AtlassianSetupConfiguration, private readonly grants: MongoAtlassianGrantRegistry) {}

  private reservationOf(attempt: AtlassianAttempt) {
    const reservation = atlassianReservation(attempt);
    const accountId = attempt.reservation?.candidate.accountId;
    if (!reservation || reservation.grantKey !== fingerprint(["atlassian-grant-v1", this.configuration.clientId, accountId])) fail("conflict");
    return reservation;
  }

  async fence(tx: TransactionContext, actor: Attribution, row: AtlassianSetup, access: SetupAccess = "manage") {
    this.configuration.assertCurrent();
    const state = new IamState(tx, actor.organisationId);
    const binding = atlassianSetupBinding(row, row.attemptId ?? row.id);
    if (row.organisationId !== actor.organisationId || binding.workspaceId !== actor.workspaceId ||
      binding.ownerId !== actor.principalId || row.configurationId !== this.configuration.id ||
      row.registryDatabase !== this.configuration.registryDatabase ||
      (access === "manage" && row.configurationPin !== this.configuration.pin)) fail("not_found");
    const organisation = await state.orgRow();
    const workspace = await state.one("workspace_modes", { workspaceId: actor.workspaceId });
    if (!organisation || !workspace || workspace.status !== "active") fail("not_found");
    // Cleanup retains the exact owner, session and workspace fence after enrollment is disabled.
    const cleanup = access === "cleanup";
    if (!cleanup && (workspace.mode !== "independent" ||
      !permitsCredential(organisation.connectorPolicy, row.data.product, row.data.authentication, true) ||
      (row.data.profile === jiraTaskCreationOAuthProfile && !permitsIndependentJiraTaskCreation(organisation.connectorPolicy)))) fail("not_found");
    const deadline = await this.permission.fence(tx, actor, binding, cleanup ? "recover" : "bind");
    if (deadline <= this.clock.now().getTime()) fail("not_found");
    this.configuration.assertCurrent();
    const authority = fingerprint([actor, organisation.revision, workspace.authorityRevision, workspace.dependencyRevision, deadline]);
    return { authority, deadline };
  }

  private async current(state: IamState, actor: Attribution, id: string, access: SetupAccess = "manage"): Promise<AtlassianSetupSnapshot> {
    const row = await state.one("atlassian_connector_setups", { id });
    if (!row) fail("not_found");
    const authority = await this.fence(state.tx, actor, row, access);
    const attempt = row.attemptId ? await state.one("atlassian_oauth_attempts", { id: row.attemptId }) : null;
    if (row.attemptId && (!attempt || fingerprint(attempt.binding) !== fingerprint(atlassianSetupBinding(row, row.attemptId)) ||
      attempt.configurationPin !== row.configurationPin)) fail("invalid_record");
    return { row, attempt, ...authority };
  }

  private async audit(state: IamState, actor: Attribution, row: AtlassianSetup, event: string, auditId: string) {
    await appendAudit(state.tx, {
      id: auditId, organisationId: row.organisationId, workspaceId: actor.workspaceId, actorId: actor.principalId,
      resourceType: "atlassian-setup", resourceId: row.id, action: "atlassian-setup:" + event, outcome: "success",
      requestId: row.id, timestamp: this.clock.now().toISOString(), metadata: {
        setupRevision: row.data.setupRevision, configurationRevision: row.data.configurationRevision,
        connectorAccessRevision: row.data.accessRevision
      }
    });
  }

  private async change(state: IamState, actor: Attribution, row: AtlassianSetup, patch: Partial<AtlassianSetup>,
    body: Partial<AtlassianSetupStatus>, event: string, auditId: string) {
    const next = decode("atlassian_connector_setups", {
      ...row, ...patch, data: { ...row.data, ...body, setupRevision: row.data.setupRevision + 1,
        updatedAt: this.clock.now().toISOString() }
    });
    const result = await state.tx.collection("atlassian_connector_setups").replaceOne({
      organisationId: row.organisationId, id: row.id, "data.setupRevision": row.data.setupRevision
    }, next);
    if (!result.modifiedCount) fail("conflict");
    await this.audit(state, actor, next, event, auditId);
    this.configuration.assertCurrent();
    return next.data;
  }

  private async attemptChange(state: IamState, attempt: AtlassianAttempt, patch: Partial<AtlassianAttempt>) {
    const next = decode("atlassian_oauth_attempts", { ...attempt, ...patch });
    const result = await state.tx.collection("atlassian_oauth_attempts").replaceOne({
      organisationId: attempt.organisationId, id: attempt.id, status: attempt.status
    }, next);
    if (!result.modifiedCount) fail("conflict");
  }

  private async operation(state: IamState, actor: Attribution, operationId: string, commandDigest: string, setupId?: string) {
    const prior = await state.one("atlassian_setup_operations", { id: operationId });
    if (prior && (prior.ownerId !== actor.principalId || prior.workspaceId !== actor.workspaceId)) fail("not_found");
    if (prior && (prior.commandDigest !== commandDigest || (setupId && prior.setupId !== setupId))) fail("conflict");
    return prior;
  }

  private receipt(state: IamState, actor: Attribution, id: string, setupId: string, commandDigest: string) {
    return state.insert("atlassian_setup_operations", {
      schemaVersion: 1, organisationId: actor.organisationId, id, setupId, commandDigest,
      ownerId: actor.principalId, workspaceId: actor.workspaceId
    });
  }

  async create(who: Attribution, raw: z.input<typeof atlassianSetupCreate>) {
    const actor = actorOf(who), input = parse(atlassianSetupCreate, raw);
    if (!this.configuration.profiles.includes(input.profile)) fail("not_found");
    const id = this.ids.next("atlassian-setup"), auditId = this.ids.next("atlassian-audit");
    const now = this.clock.now().toISOString();
    const digest = fingerprint(["create", input, this.configuration.pin]);
    const row = decode("atlassian_connector_setups", {
      schemaVersion: 1, id, organisationId: actor.organisationId, configurationId: this.configuration.id,
      registryDatabase: this.configuration.registryDatabase,
      configurationPin: this.configuration.pin, attemptId: null, grantKey: null, retirementCursor: null, evidence: null,
      data: { id, ownership: { type: "workspace", organisationId: actor.organisationId, workspaceId: actor.workspaceId },
        ownerId: actor.principalId, authentication: "atlassian-delegated-oauth", product: atlassianProductForProfile(input.profile),
        profile: input.profile, configurationRevision: this.configuration.revision,
        setupRevision: 1, accessRevision: 1, progress: "pending", accountId: null, cloudId: null, selection: null,
        accessExpiresAt: null, verifiedAt: null, retirement: "none", createdAt: now, updatedAt: now }
    });
    const run = () => this.runtime.transaction("atlassian-setup-create", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const prior = await this.operation(state, actor, input.operationId, digest);
      if (prior) return (await this.current(state, actor, prior.setupId)).row.data;
      await this.fence(tx, actor, row);
      await state.insert("atlassian_connector_setups", row);
      await this.receipt(state, actor, input.operationId, id, digest);
      await this.audit(state, actor, row, "created", auditId);
      this.configuration.assertCurrent();
      return row.data;
    });
    return run().catch((error: unknown) => {
      if (error instanceof PersistenceError && error.code === "duplicate") return run();
      throw error;
    });
  }

  load(who: Attribution, id: string, version?: Version, access: SetupAccess = "manage") {
    const actor = actorOf(who);
    return this.runtime.transaction("atlassian-setup-current", async tx => {
      const current = await this.current(new IamState(tx, actor.organisationId), actor, id, access);
      if (version) exact(current.row, version);
      return current;
    });
  }

  async begin(who: Attribution, raw: Command, stateDigest: string, authorizationUrl: string, profile?: Profile) {
    const actor = actorOf(who), input = parse(atlassianSetupCommand, raw);
    const id = this.ids.next("atlassian-oauth-attempt"), auditId = this.ids.next("atlassian-audit");
    const commandDigest = fingerprint(["authorize", input, profile]);
    return this.runtime.transaction("atlassian-oauth-begin", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const { row, attempt, deadline } = await this.current(state, actor, input.id, "authorize");
      const prior = await this.operation(state, actor, input.operationId, commandDigest, row.id);
      if (prior) return parse(atlassianAuthorizationStart, { setup: row.data, authorizationUrl: null, expiresAt: null });
      exact(row, input);
      const now = this.clock.now().getTime(), desired = profile ?? row.data.profile;
      if (row.data.progress === "abandoned" || !this.configuration.profiles.includes(desired) ||
        atlassianProductForProfile(desired) !== row.data.product ||
        ((desired === jiraTaskCreationOAuthProfile || row.data.profile === jiraTaskCreationOAuthProfile) && desired !== row.data.profile) ||
        (attempt?.status === "claimed" && now < Math.min(attempt.expiresAt, (attempt.claimedAt ?? 0) + exchangeMs))) fail("conflict");
      if (attempt?.reservation && !["retiring", "retired"].includes(attempt.status)) fail("conflict");
      if (row.configurationPin !== this.configuration.pin && row.data.configurationRevision >= this.configuration.revision) fail("conflict");
      if (attempt && !attempt.reservation && attempt.status !== "superseded") await this.attemptChange(state, attempt, { status: "superseded" });
      const expiresAt = Math.min(now + authorizationMs, deadline);
      if (expiresAt <= now) fail("not_found");
      await state.insert("atlassian_oauth_attempts", {
        schemaVersion: 1, organisationId: actor.organisationId, id, binding: atlassianSetupBinding(row, id),
        configurationPin: this.configuration.pin, sessionId: actor.sessionId, createdRevision: row.data.setupRevision + 1,
        stateDigest, issuedAt: now, expiresAt, status: "awaiting", claimedAt: null, grant: null, exchangeExpiresAt: null, reservation: null
      });
      const setup = await this.change(state, actor, row, { attemptId: id, configurationPin: this.configuration.pin, evidence: null },
        { profile: desired, configurationRevision: this.configuration.revision, progress: "awaiting_authorization",
          accessRevision: row.data.accessRevision + 1, cloudId: null, selection: null, verifiedAt: null,
          accessExpiresAt: null, retirement: row.data.retirement === "due" ? "due" : "none" }, "authorization-issued", auditId);
      await this.receipt(state, actor, input.operationId, row.id, commandDigest);
      return parse(atlassianAuthorizationStart, { setup, authorizationUrl, expiresAt });
    });
  }

  /** Read-only callback ingress check. Claim always repeats the test with the initiating session. */
  checkCallback(organisationId: string, stateDigest: string) {
    this.configuration.assertCurrent();
    return this.runtime.transaction("atlassian-callback-ingress", async tx => {
      const attempt = await new IamState(tx, organisationId).one("atlassian_oauth_attempts", { stateDigest });
      if (!attempt || attempt.status !== "awaiting" || attempt.configurationPin !== this.configuration.pin ||
        this.clock.now().getTime() >= attempt.expiresAt) fail("not_found");
      return { setupId: attempt.binding.connectorId, workspaceId: attempt.binding.workspaceId };
    });
  }

  claim(who: Attribution, setupId: string, stateDigest: string, denied: boolean) {
    const actor = actorOf(who), auditId = this.ids.next("atlassian-audit");
    return this.runtime.transaction("atlassian-oauth-claim", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const current = await this.current(state, actor, setupId);
      const { row, attempt } = current, now = this.clock.now().getTime();
      if (!attempt || attempt.stateDigest !== stateDigest || attempt.sessionId !== actor.sessionId ||
        now >= attempt.expiresAt || attempt.status !== "awaiting" || row.data.progress !== "awaiting_authorization" ||
        attempt.createdRevision !== row.data.setupRevision) fail("not_found");
      await this.attemptChange(state, attempt, { claimedAt: now, status: denied ? "denied" : "claimed" });
      const data = await this.change(state, actor, row, {},
        { progress: denied ? "authorization_denied" : "exchanging" }, denied ? "authorization-denied" : "callback-claimed", auditId);
      return { ...current, row: { ...row, data }, attempt: {
        ...attempt, claimedAt: now, status: denied ? "denied" as const : "claimed" as const
      }, deadline: Math.min(current.deadline, attempt.expiresAt, now + exchangeMs) };
    });
  }

  async requireCurrent(who: Attribution, initial: AtlassianSetupSnapshot) {
    const latest = await this.load(who, initial.row.id, initial.row.data);
    if (latest.authority !== initial.authority || fingerprint(latest.attempt) !== fingerprint(initial.attempt) ||
      this.clock.now().getTime() >= initial.deadline) fail("not_found");
    return latest;
  }

  private assertSnapshot(latest: AtlassianSetupSnapshot, initial: AtlassianSetupSnapshot) {
    exact(latest.row, initial.row.data);
    if (latest.authority !== initial.authority || fingerprint(latest.attempt) !== fingerprint(initial.attempt) ||
      this.clock.now().getTime() >= initial.deadline) fail("not_found");
  }

  recordExchange(who: Attribution, initial: AtlassianSetupSnapshot,
    result: { kind: "exchanged"; accessExpiresAt: number } | { kind: "denied" | "unknown" }) {
    const actor = actorOf(who), auditId = this.ids.next("atlassian-audit");
    return this.runtime.transaction("atlassian-oauth-outcome", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const current = await this.current(state, actor, initial.row.id);
      this.assertSnapshot(current, initial);
      const { row, attempt } = current;
      if (attempt?.status !== "claimed" || row.data.progress !== "exchanging") fail("conflict");
      const exchangeExpiresAt = result.kind === "exchanged" ? result.accessExpiresAt : null;
      await this.attemptChange(state, attempt, { status: result.kind, exchangeExpiresAt });
      return this.change(state, actor, row, {}, {
        progress: result.kind === "exchanged" ? "site_selection" :
          result.kind === "denied" ? "authorization_denied" : "exchange_unknown",
        accessExpiresAt: exchangeExpiresAt
      }, "exchange-" + result.kind, auditId);
    });
  }

  markInterrupted(who: Attribution, raw: Command) {
    return this.mutate(who, raw, "recover-exchange", async (state, actor, { row, attempt }, auditId) => {
      const now = this.clock.now().getTime();
      if (attempt?.status !== "claimed" || attempt.claimedAt === null ||
        now < Math.min(attempt.expiresAt, attempt.claimedAt + exchangeMs)) fail("conflict");
      await this.attemptChange(state, attempt, { status: "unknown" });
      return this.change(state, actor, row, {}, { progress: "exchange_unknown" }, "exchange-unknown", auditId);
    });
  }

  async assertStored(state: IamState, attempt: AtlassianAttempt | null) {
    if (!attempt?.grant || attempt.grant.ref.store !== storeFor(this.provider)) fail("not_found");
    await this.grants.assertHeld(this.reservationOf(attempt));
    const { ref, command, proof } = attempt.grant, identity = { credentialId: ref.credentialId };
    const credential = await state.one("connector_credentials", identity);
    const op = await state.one("connector_credential_operations", { ...identity, operationId: command.operationId });
    const version = await state.one("connector_credential_versions", { ...identity, operationId: command.operationId });
    if (!credential || credential.activeVersion !== null || credential.revision !== 0 || credential.revokedAt !== null ||
      !credential.pendingAtlassian || credential.cleanup !== "none" ||
      credential.initialOperation !== command.operationId || fingerprint(credential.binding) !== fingerprint(attempt.binding) ||
      op?.state !== "stored" || op.proof !== proof || fingerprint(op.ref) !== fingerprint(ref) ||
      fingerprint(op.command) !== fingerprint(command) || op.original.sessionId !== attempt.sessionId ||
      op.original.principalId !== attempt.binding.ownerId || op.original.workspaceId !== attempt.binding.workspaceId ||
      !version || fingerprint(version.ref) !== fingerprint(ref) || version.createdBy !== attempt.binding.ownerId ||
      version.expiresAt !== command.expiresAt) fail("not_found");
    return attempt.grant;
  }

  /** Establish an exact local storage intent only after the registry accepts this generation. */
  startAdmission(who: Attribution, initial: AtlassianSetupSnapshot, proof: string) {
    const actor = actorOf(who), auditId = this.ids.next("atlassian-audit");
    return this.runtime.transaction("atlassian-material-intent", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const snapshot = await this.current(state, actor, initial.row.id);
      this.assertSnapshot(snapshot, initial);
      const { row, attempt } = snapshot;
      if (!attempt || attempt.status !== "exchanged" || attempt.exchangeExpiresAt === null ||
        attempt.sessionId !== actor.sessionId || row.data.progress !== "site_selection" ||
        this.clock.now().getTime() >= Math.min(attempt.expiresAt, attempt.exchangeExpiresAt)) fail("conflict");
      await this.grants.assertHeld(this.reservationOf(attempt));
      const command = { connectorId: row.id, operationId: attempt.id, expectedRevision: 0, expiresAt: null };
      const grant = { command, ref: versionReference(attempt.binding, attempt.id, this.provider),
        proof, accessExpiresAt: attempt.exchangeExpiresAt };
      await this.attemptChange(state, attempt, { status: "admitting", grant });
      return this.change(state, actor, row, {}, { progress: "material_recovery_required" }, "material-intent", auditId);
    });
  }

  confirmAdmission(who: Attribution, id: string, attemptId: string, hasAccess: boolean) {
    const actor = actorOf(who), auditId = this.ids.next("atlassian-audit");
    return this.runtime.transaction("atlassian-material-confirm", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const { row, attempt } = await this.current(state, actor, id);
      if (attempt?.id !== attemptId || !attempt.reservation || !["admitting", "stored"].includes(attempt.status)) fail("conflict");
      const { accessExpiresAt } = await this.assertStored(state, attempt);
      if (attempt.status === "stored") return row.data;
      const { candidate, command } = attempt.reservation;
      const { cloudId, ...key } = command;
      const commandDigest = fingerprint(["site-selected", key, cloudId]);
      if (await this.operation(state, actor, key.operationId, commandDigest, id)) fail("conflict");
      await this.attemptChange(state, attempt, { status: "stored" });
      await this.receipt(state, actor, key.operationId, row.id, commandDigest);
      return this.change(state, actor, row, { grantKey: candidate.grantKey }, {
        accountId: candidate.accountId, cloudId: candidate.cloudId, accessRevision: row.data.accessRevision + 1,
        progress: hasAccess && this.clock.now().getTime() < accessExpiresAt ? "resource_selection" : "reauthorization_required"
      }, "material-stored", auditId);
    });
  }

  requireReauthorization(who: Attribution, command: Command) {
    return this.mutate(who, command, "reauthorization-required", async (state, actor, { row, attempt }, auditId) => {
      if (attempt?.status !== "stored" || !["site_selection", "resource_selection"].includes(row.data.progress)) fail("conflict");
      await this.assertStored(state, attempt);
      return this.change(state, actor, row, { evidence: null }, {
        progress: "reauthorization_required", selection: null, verifiedAt: null
      }, "reauthorization-required", auditId);
    });
  }

  resume(who: Attribution, raw: Command, event: string, payload?: unknown, access: SetupAccess = "manage") {
    const actor = actorOf(who), input = parse(atlassianSetupCommand, raw);
    return this.runtime.transaction("atlassian-receipt-inspection", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const snapshot = await this.current(state, actor, input.id, access);
      const completed = !!await this.operation(state, actor, input.operationId, fingerprint([event, input, payload]), input.id);
      const intent = snapshot.attempt?.reservation?.command;
      const retry = event === "site-selected" && snapshot.attempt?.status === "admitting" &&
        intent && fingerprint(intent) === fingerprint({ ...input, cloudId: payload });
      if (!completed && !retry) exact(snapshot.row, input);
      return { snapshot, completed };
    });
  }

  private mutate(who: Attribution, raw: Command, event: string,
    change: (state: IamState, actor: Attribution, current: AtlassianSetupSnapshot, auditId: string) => Promise<AtlassianSetupStatus>,
    evidence?: AtlassianSetupSnapshot, payload?: unknown, receiptAs?: Command) {
    const actor = actorOf(who), input = parse(atlassianSetupCommand, raw);
    const auditId = this.ids.next("atlassian-audit"), commandDigest = fingerprint([event, receiptAs ?? input, payload]);
    const access = ["abandoned", "retirement-requested", "retirement-finished"].includes(event) ? "cleanup" : "manage";
    return this.runtime.transaction("atlassian-" + event, async tx => {
      const state = new IamState(tx, actor.organisationId);
      const current = await this.current(state, actor, input.id, access);
      if (await this.operation(state, actor, input.operationId, commandDigest, input.id)) return current.row.data;
      exact(current.row, input);
      if (evidence) this.assertSnapshot(current, evidence);
      const result = await change(state, actor, current, auditId);
      await this.receipt(state, actor, input.operationId, input.id, commandDigest);
      return result;
    });
  }

  reserveSiteIntent(who: Attribution, raw: Command, snapshot: AtlassianSetupSnapshot, observed: AtlassianSiteCandidate) {
    const actor = actorOf(who), command = parse(atlassianSelectSite, { ...raw, cloudId: observed.cloudId });
    return this.runtime.transaction("atlassian-site-binding-intent", async tx => {
      const state = new IamState(tx, actor.organisationId), current = await this.current(state, actor, snapshot.row.id);
      const { row, attempt } = current;
      if (!attempt || attempt.id !== snapshot.attempt?.id || attempt.status !== "exchanged" ||
        attempt.sessionId !== actor.sessionId || (row.data.accountId && row.data.accountId !== observed.accountId) ||
        (row.grantKey && row.grantKey !== observed.grantKey) ||
        observed.grantKey !== fingerprint(["atlassian-grant-v1", this.configuration.clientId, observed.accountId])) fail("conflict");
      const reservation = { candidate: observed, command };
      if (attempt.reservation) {
        exact(row, command);
        if (current.authority !== snapshot.authority || fingerprint(attempt.reservation) !== fingerprint(reservation) ||
          this.clock.now().getTime() >= snapshot.deadline) fail("conflict");
      } else {
        this.assertSnapshot(current, snapshot);
        await this.attemptChange(state, attempt, { reservation });
      }
      return { ...current, attempt: { ...attempt, reservation }, deadline: snapshot.deadline };
    });
  }

  grantConflict(who: Attribution, snapshot: AtlassianSetupSnapshot) {
    const actor = actorOf(who), auditId = this.ids.next("atlassian-audit");
    return this.runtime.transaction("atlassian-grant-conflict", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const current = await this.current(state, actor, snapshot.row.id);
      this.assertSnapshot(current, snapshot);
      const { row, attempt } = current;
      if (attempt?.status !== "exchanged" || !attempt.reservation) fail("conflict");
      await this.attemptChange(state, attempt, { status: "retiring" });
      return this.change(state, actor, row, {}, {
        progress: "grant_conflict", retirement: "due", accessExpiresAt: null
      }, "grant-conflict", auditId);
    });
  }

  selectSite(who: Attribution, command: Command, snapshot: AtlassianSetupSnapshot, observed: AtlassianSiteCandidate) {
    return this.mutate(who, command, "site-selected", async (state, actor, { row, attempt }, auditId) => {
      if (attempt?.status !== "stored" || row.data.accountId !== observed.accountId || row.grantKey !== observed.grantKey ||
        this.reservationOf(attempt).grantKey !== observed.grantKey) fail("conflict");
      await this.assertStored(state, attempt);
      return this.change(state, actor, row, { evidence: null }, {
        cloudId: observed.cloudId, progress: "resource_selection",
        selection: null, verifiedAt: null, accessRevision: row.data.accessRevision + 1
      }, "site-selected", auditId);
    }, snapshot, observed.cloudId);
  }

  selectResources(who: Attribution, command: Command, snapshot: AtlassianSetupSnapshot, selection: AtlassianSelection) {
    return this.mutate(who, command, "resources-selected", async (state, actor, { row, attempt }, auditId) => {
      if (!row.data.cloudId || attempt?.status !== "stored" || selection.product !== row.data.product) fail("conflict");
      await this.assertStored(state, attempt);
      return this.change(state, actor, row, { evidence: null }, {
        selection, verifiedAt: null, progress: "resource_selection", accessRevision: row.data.accessRevision + 1
      }, "resources-selected", auditId);
    }, snapshot, selection);
  }

  verify(who: Attribution, command: Command, snapshot: AtlassianSetupSnapshot, observation: AtlassianVerificationResult) {
    return this.mutate(who, command, "verified", async (state, actor, { row, attempt }, auditId) => {
      if (attempt?.status !== "stored" || !row.data.selection || observation.coverage !== "complete" ||
        this.clock.now().getTime() >= observation.expiresAt) fail("conflict");
      const { ref, accessExpiresAt } = await this.assertStored(state, attempt);
      const { identity, scope } = observation;
      if (identity.applicationId !== this.configuration.applicationId || identity.authentication !== row.data.authentication ||
        identity.accountId !== row.data.accountId || identity.cloudId !== row.data.cloudId ||
        observation.site.cloudId !== row.data.cloudId || observation.product !== row.data.product ||
        observation.expiresAt !== accessExpiresAt || scope.organisationId !== row.organisationId ||
        scope.workspaceId !== row.data.ownership.workspaceId || scope.ownerId !== row.data.ownerId ||
        scope.connectorId !== row.id || scope.configurationRevision !== row.data.configurationRevision) fail("conflict");
      if (!matchesObservation(row.data.selection, observation, row.data.profile)) fail("conflict");
      return this.change(state, actor, row, { evidence: {
        attemptId: attempt.id, setupRevision: row.data.setupRevision + 1, accessRevision: row.data.accessRevision,
        credential: ref, observation
      } }, { progress: "verified_inactive", verifiedAt: observation.observedAt }, "verified-inactive", auditId);
    }, snapshot);
  }

  activate(who: Attribution, command: Command, snapshot: AtlassianSetupSnapshot,
    publish: (tx: TransactionContext, attempt: AtlassianAttempt, reservation: ReturnType<MongoAtlassianSetup["reservationOf"]>) => Promise<void>) {
    return this.mutate(who, command, "operational", async (state, actor, { row, attempt }, auditId) => {
      const { evidence, data } = row;
      const now = this.clock.now().getTime();
      if (data.progress !== "verified_inactive" || attempt?.status !== "stored" || !evidence || !data.selection ||
        now >= evidence.observation.expiresAt || evidence.observation.observedAt > now ||
        !matchesObservation(data.selection, evidence.observation, data.profile)) fail("conflict");
      const { ref } = await this.assertStored(state, attempt);
      if (fingerprint(evidence.credential) !== fingerprint(ref)) fail("conflict");
      await publish(state.tx, attempt, this.reservationOf(attempt));
      const setupRevision = data.setupRevision + 1, accessRevision = data.accessRevision + 1;
      return this.change(state, actor, row, { evidence: { ...evidence, setupRevision, accessRevision } },
        { progress: "operational", accessRevision }, "operational", auditId);
    }, snapshot);
  }

  async operational(tx: TransactionContext, who: Attribution, id: string) {
    const actor = actorOf(who), state = new IamState(tx, actor.organisationId);
    const snapshot = await this.current(state, actor, id);
    const { row, attempt } = snapshot;
    const { data, evidence } = row;
    if (data.progress !== "operational" || attempt?.status !== "stored" || !attempt.grant || !evidence ||
      !data.selection || !data.cloudId || !data.accountId || data.configurationRevision !== this.configuration.revision ||
      !matchesObservation(data.selection, evidence.observation, data.profile) ||
      fingerprint(attempt.grant.ref) !== fingerprint(evidence.credential)) fail("not_found");
    const reservation = this.reservationOf(attempt);
    if (reservation.grantKey !== row.grantKey || attempt.reservation?.candidate.accountId !== data.accountId) fail("conflict");
    const key = { credentialId: attempt.grant.ref.credentialId };
    const credential = await state.one("connector_credentials", key);
    if (!credential?.operationalAtlassian || !credential.activeVersion || credential.revokedAt !== null || credential.cleanup !== "none" ||
      credential.initialOperation !== attempt.grant.command.operationId ||
      fingerprint(credential.binding) !== fingerprint(attempt.binding)) fail("not_found");
    const version = await state.one("connector_credential_versions", { ...key, "ref.versionId": credential.activeVersion });
    if (!version || version.ref.store !== storeFor(this.provider) ||
      fingerprint(version.ref) !== fingerprint(versionReference(attempt.binding, version.operationId, this.provider))) fail("not_found");
    const operation = await state.one("connector_credential_operations", { ...key, operationId: version.operationId });
    if (!operation || operation.state !== "activated" || fingerprint(operation.ref) !== fingerprint(version.ref) ||
      operation.command.expectedRevision + 1 !== credential.revision || operation.command.expiresAt !== version.expiresAt) fail("conflict");
    const org = await state.orgRow();
    if (!org) fail("not_found");
    const rules = org.connectorPolicy.restrictions ?? defaultConnectorRestrictions;
    const deadline = Math.min(snapshot.deadline, version.expiresAt ?? Infinity, credential.createdAt + rules.maxPersonalLifetimeMs);
    if (this.clock.now().getTime() >= deadline) fail("not_found");
    const pin = parse(atlassianOperationalBinding, {
      id, setupRevision: data.setupRevision, accessRevision: data.accessRevision, enrollmentId: attempt.id,
      configurationRevision: data.configurationRevision, grantGeneration: reservation.generation,
      credentialId: version.credentialId, credentialVersion: version.ref.versionId,
      accountId: data.accountId, cloudId: data.cloudId, product: data.product
    });
    return { ...snapshot, attempt, deadline, reservation, pin, version, operation, credential, selection: data.selection };
  }

  async prepareRetirement(who: Attribution, command: Command, abandon: boolean) {
    const event = abandon ? "abandoned" : "retirement-requested";
    return this.mutate(who, command, event, async (state, actor, { row, attempt }, auditId) => {
      if (abandon && row.data.progress === "abandoned") return row.data;
      if (!abandon && row.data.progress === "abandoned") fail("conflict");
      if (attempt?.reservation && attempt.status !== "retired" && attempt.status !== "retiring") {
        if (attempt.grant) {
          const { ref } = attempt.grant;
          const identity = { organisationId: actor.organisationId, credentialId: ref.credentialId };
          const credential = await state.one("connector_credentials", identity);
          if (credential && (fingerprint(credential.binding) !== fingerprint(attempt.binding) ||
            (credential.activeVersion && !credential.operationalAtlassian))) fail("conflict");
          if (credential && credential.revokedAt === null) {
            const changed = await state.tx.collection("connector_credentials").updateOne({
              ...identity, revision: credential.revision, activeVersion: credential.activeVersion, revokedAt: null
            }, { $inc: { revision: 1 }, $set: { activeVersion: null, revokedAt: this.clock.now().getTime(), cleanup: "due" } });
            if (!changed.modifiedCount) fail("conflict");
          }
        }
        await this.attemptChange(state, attempt, { status: "retiring" });
      } else if (attempt && !attempt.reservation && attempt.status !== "superseded") {
        await this.attemptChange(state, attempt, { status: "superseded" });
      }
      return this.change(state, actor, row, { evidence: null }, {
        progress: abandon ? "abandoned" : "reauthorization_required",
        retirement: attempt?.reservation && attempt.status !== "retired" ? "due" : row.data.retirement,
        accessRevision: row.data.accessRevision + 1, accessExpiresAt: null, cloudId: null, selection: null, verifiedAt: null
      }, event, auditId);
    });
  }

  pendingRetirement(who: Attribution, command: Command) {
    const actor = actorOf(who);
    return this.runtime.transaction("atlassian-pending-retirement", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const snapshot = await this.current(state, actor, command.id, "cleanup");
      const completed = !!await this.operation(state, actor, command.operationId,
        fingerprint(["retirement-finished", command, undefined]), command.id);
      if (completed) return { snapshot, attempt: null, completed };
      const filter = { organisationId: actor.organisationId, "binding.connectorId": command.id, status: "retiring" };
      const cursor = snapshot.row.retirementCursor;
      const collection = tx.collection("atlassian_oauth_attempts"), index = "atlassian_attempt_setup";
      const after = cursor ? (await collection.page({ ...filter, id: { $gt: cursor } }, { id: 1 }, 1, index))[0] : undefined;
      const document = after ?? (await collection.page(filter, { id: 1 }, 1, index))[0];
      const attempt = document ? decode("atlassian_oauth_attempts", document) : null;
      if (attempt && (attempt.binding.ownerId !== actor.principalId || attempt.binding.workspaceId !== actor.workspaceId)) fail("not_found");
      return { snapshot, attempt, completed };
    });
  }

  visitRetirement(who: Attribution, command: Command, attempt: AtlassianAttempt, previousCursor: string | null) {
    const actor = actorOf(who);
    return this.runtime.transaction("atlassian-retirement-visit", async tx => {
      const state = new IamState(tx, actor.organisationId);
      const { row } = await this.current(state, actor, command.id, "cleanup");
      exact(row, command);
      const latest = await state.one("atlassian_oauth_attempts", { id: attempt.id, "binding.connectorId": row.id });
      if (!latest || latest.status !== "retiring" || latest.binding.ownerId !== actor.principalId ||
        latest.binding.workspaceId !== actor.workspaceId || fingerprint(latest) !== fingerprint(attempt)) fail("conflict");
      // An older recovery must not overwrite the cursor selected by a concurrent visit.
      if (row.retirementCursor !== previousCursor) return;
      const result = await tx.collection("atlassian_connector_setups").updateOne({
        organisationId: row.organisationId, id: row.id, "data.setupRevision": row.data.setupRevision
      }, { $set: { retirementCursor: latest.id } });
      if (!result.matchedCount) fail("conflict");
      this.configuration.assertCurrent();
    });
  }

  finishRetirement(who: Attribution, command: Command, attemptId: string, receiptAs = command) {
    return this.mutate(who, command, "retirement-finished", async (state, actor, { row }, auditId) => {
      const attempt = await state.one("atlassian_oauth_attempts", { id: attemptId, "binding.connectorId": row.id });
      if (!attempt || attempt.status === "retired") return row.data;
      const reservation = atlassianReservation(attempt);
      if (attempt.status !== "retiring" || !reservation || attempt.binding.ownerId !== actor.principalId ||
        attempt.binding.workspaceId !== actor.workspaceId) fail("conflict");
      if (attempt.grant) {
        const credential = await state.one("connector_credentials", { credentialId: attempt.grant.ref.credentialId });
        if (credential && (credential.activeVersion !== null || credential.revokedAt === null || credential.cleanup !== "scheduled")) fail("conflict");
      }
      await this.grants.assertReleased(reservation);
      await this.attemptChange(state, attempt, { status: "retired" });
      const other = await state.one("atlassian_oauth_attempts", { "binding.connectorId": row.id, status: "retiring" });
      const data = parse(atlassianSetupStatus, { ...row.data, retirement: other ? "due" : "scheduled" });
      // Historical cleanup is independent of the current selection and verification revision.
      const result = await state.tx.collection("atlassian_connector_setups").updateOne({
        organisationId: row.organisationId, id: row.id, "data.setupRevision": row.data.setupRevision
      }, { $set: { "data.retirement": data.retirement } });
      if (!result.matchedCount) fail("conflict");
      await this.audit(state, actor, row, "retirement-reconciled", auditId);
      this.configuration.assertCurrent();
      return data;
    }, undefined, undefined, receiptAs);
  }

  list(who: Attribution, after: string | undefined, limit: number) {
    const actor = actorOf(who);
    return this.runtime.transaction("atlassian-setup-list", async tx => {
      this.configuration.assertCurrent();
      const state = new IamState(tx, actor.organisationId);
      const workspace = await state.one("workspace_modes", { workspaceId: actor.workspaceId, status: "active" });
      const membership = await state.one("iam_memberships", { workspaceId: actor.workspaceId, userId: actor.principalId, status: "active" });
      if (!workspace || !membership) fail("not_found");
      const rows = await tx.collection("atlassian_connector_setups").page({
        organisationId: actor.organisationId, "data.ownerId": actor.principalId,
        "data.ownership.workspaceId": actor.workspaceId, "data.ownership.type": "workspace",
        ...(after !== undefined && { id: { $gt: after } })
      }, { id: 1 }, limit + 1);
      const setups = [];
      for (const raw of rows.slice(0, limit)) {
        const row = decode("atlassian_connector_setups", raw);
        try {
          await this.fence(tx, actor, row);
          setups.push(parse(atlassianManagedSetup, { ...row.data, management: "available" }));
        } catch (error) {
          if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error;
          try {
            await this.fence(tx, actor, row, "cleanup");
            setups.push(parse(atlassianManagedSetup, { ...row.data, management: "restricted" }));
          } catch (cleanupError) {
            if (!(cleanupError instanceof PersistenceError) || cleanupError.code !== "not_found") throw cleanupError;
          }
        }
      }
      this.configuration.assertCurrent();
      return { setups, next: rows.length > limit ? decode("atlassian_connector_setups", rows[limit - 1]).id : null };
    });
  }

  status(who: Attribution, id: string) {
    return this.load(who, id, undefined, "cleanup").then(value => parse(atlassianSetupStatus, value.row.data));
  }
}
