import type { z } from "zod";
import { CreateConnectorGrantInput } from "@agentcontext/contracts";
import { credentialBinding, credentialIdentity, internalId, interruptible, matchesResubmissionProof, resubmissionProof, SecretFailure, storageCommand,
  storeFor, type StorageProvider, validateMaterial, versionReference, type CredentialBinding, type SecretInspector, type SecretReference,
  type SecretRetirement, type SecretReader, type SecretMaterial, type SecretWriter, type StorageCommand } from "@agentcontext/credential-management";
import { defaultConnectorRestrictions, connectorAuthorityEvidence, credentialExpiry, credentialStatus, permitsCredential, sameConnectorTarget,
  taskVersionId, taskOccurrenceRunId, type ConnectorGrant, type ConnectorTarget, type ConnectorUse, type CredentialAuthority, type OrganisationConnectorPolicy, type TaskBackgroundConsent, type TriggerConsent, type TriggerState } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import { verifiedTargets } from "./credential-schema";
import { fail } from "./errors";
import { IamState } from "./iam-state";
import { actorOf, advanceWorkspaceRevision, appendAudit, tenantOf } from "./records";
import { decode, fingerprint, parse, type Attribution, type Row } from "./schema";
import type { TransactionBudget, TransactionContext } from "./transaction";
import { currentAwsEnrollment, includesAwsTargets } from "./aws-runtime-record";
import type { VaultAccess } from "./secret-vault";
import { githubSetupBinding, githubSetupSchemas, type GitHubSetup } from "./github-setup-schema";
import { assertGitHubConfiguration, fenceGitHubSetup } from "./github-setup-authority";
import { awsSetupBinding, awsSetupSchemas } from "./aws-setup-schema";
import { atlassianReservation, type AtlassianAttempt } from "./atlassian-setup-schema";
import type { MongoAtlassianGrantRegistry } from "./atlassian-grants";
import { MongoTriggers } from "./task-triggers";
import type { ExecutionRecord } from "@agentcontext/domain/execution";

type Credential = Row<"connector_credentials">;
type Operation = Row<"connector_credential_operations">;
type AwsSetup = Row<"aws_connector_setups">;
type StorageContext = { tx: TransactionContext; state: IamState; actor: Attribution; binding: CredentialBinding;
  key: { organisationId: string; credentialId: string }; credential: Credential | null; original?: Operation["original"] };
type SetupFence = (tx: TransactionContext) => Promise<number>;
type AtlassianPhysicalGuard = { beforePhysical(): void; budget: TransactionBudget };
type AtlassianPending = {
  atlassian: AtlassianAttempt;
  id: string;
  command: StorageCommand;
  ref: SecretReference;
  creatorSessionId: string;
  data: { createdBy: string; setupRevision: number };
  rotation?: { previous: SecretReference; proof: string; signal?: AbortSignal; guard?: AtlassianPhysicalGuard };
};
type PendingSetupAdmission = { setup: AwsSetup | GitHubSetup | AtlassianPending; fence: SetupFence; disabledRecovery?: true };
function pendingBinding(row: AwsSetup | GitHubSetup | AtlassianPending) {
  if ("atlassian" in row) return row.atlassian.binding;
  return "connection" in row ? githubSetupBinding(row) : awsSetupBinding(row);
}
type AwsSetupRecoveryAction = "inspect" | "reconcile" | "cleanup";
type Intent = "bind" | "manage" | "recover" | "use";
export interface CredentialPermission {
  canManageOrganisation?(user: import("@agentcontext/domain").User, organisation: import("@agentcontext/domain").Organisation): boolean;
  /** Check current management/use entitlement, membership, owner and session in the supplied transaction. */
  fence(tx: TransactionContext, actor: Attribution, binding: CredentialBinding, intent: Intent): Promise<number>;
  /** Called only after the lifecycle has loaded the current, persisted task consent. */
  fenceTask?(tx: TransactionContext, actor: Attribution, binding: CredentialBinding, consentDeadline: number): Promise<number>;
}
export interface CredentialVerifier {
  /** Isolated trusted verifier, returns the actual verified scope for this immutable challenge. */
  verify(challenge: VerificationChallenge, material: SecretMaterial, assertCurrent: () => Promise<void>): Promise<{ challenge: VerificationChallenge; scope: "installation" | "workspace"; targets: ConnectorTarget[] }>;
}
type GitHubPin = NonNullable<NonNullable<Operation["verifiedProjection"]>["github"]>;
type GitHubVerification = { pin: GitHubPin; targets: ConnectorTarget[]; expectedProof?: string };
export interface VerificationChallenge {
  binding: CredentialBinding; ref: SecretReference; operationId: string; revision: number; expiresAt: number | null;
  authorityRevision: number; dependencyRevision: number; verificationWorkspace: string; projection: string;
  workspaceAuthorityRevision?: number;
  github?: GitHubPin;
  aws?: ReturnType<typeof currentAwsEnrollment>;
}
function requireMatch(condition: unknown): asserts condition { if (!condition) fail("conflict"); }
function uncertainStorage(operation: Operation) {
  return ["admitted", "unknown", "failed"].includes(operation.state);
}
function attribution(actor: Attribution) {
  return { principalId: actor.principalId,sessionId: actor.sessionId,workspaceId: actor.workspaceId };
}
function assertLive(now: number, end: number | null) {
  if (!Number.isFinite(now) || (end !== null && now >= end)) fail("not_found");
}
function asAuthority(binding: CredentialBinding, version: number, issuedAt: number, expiresAt: number | null, targets: ConnectorTarget[]): CredentialAuthority {
  const { organisationId,workspaceId } = binding;
  return { ...binding, ownership: workspaceId === null ? { type: "organisation",organisationId } :
    { type: "workspace",organisationId,workspaceId },active: true,version,issuedAt,expiresAt,targets };
}
export class MongoCredentialLifecycle {
  private readonly receiptKey: Uint8Array | undefined;
  constructor(private readonly runtime: MongoInfrastructure, private readonly clock: Clock, private readonly ids: IdGenerator,
    private readonly permission: CredentialPermission, receiptKey?: Uint8Array, private readonly storageProvider: StorageProvider = "mongodb",
    private readonly loadVault?: () => Promise<VaultAccess>,private readonly approvedAwsEnrollment?: string,
    private readonly atlassianGrants?: MongoAtlassianGrantRegistry) {
    if (receiptKey && receiptKey.byteLength !== 32 ||
        approvedAwsEnrollment !== undefined && !/^[a-f0-9]{64}$/u.test(approvedAwsEnrollment)) fail("invalid_input");
    this.receiptKey = receiptKey && Uint8Array.from(receiptKey);
  }
  assertCanIssueAws() {
    if (!this.receiptKey) fail("not_found");
  }
  private async materialAuthority() {
    if (this.storageProvider !== "mongodb") return undefined;
    if (!this.loadVault) throw new SecretFailure("invalid-configuration");
    return this.loadVault();
  }
  private async transaction<T>(who: Attribution, input: CredentialBinding, intent: Intent, work: (ctx: {
    tx: TransactionContext; state: IamState; actor: Attribution; binding: CredentialBinding; key: { organisationId: string; credentialId: string };
    credential: Credential | null; policy: OrganisationConnectorPolicy; workspace: Row<"workspace_modes">; authorityRevision: number;
    targets: ConnectorTarget[]; shareTargets: ConnectorTarget[] | undefined; projection: string; validUntil: number;
    githubEnrollment: string | undefined;
  }) => Promise<T>, existing?: TransactionContext, budget?: TransactionBudget, taskDeadline?: number) {
    const actor = actorOf(who), binding = parse(credentialBinding,input);
    if (binding.organisationId !== actor.organisationId || (binding.workspaceId !== null && binding.workspaceId !== actor.workspaceId)) fail("not_found");
    const key = { organisationId: actor.organisationId, credentialId: credentialIdentity(binding) };
    const run = async (tx: TransactionContext) => {
      const state = new IamState(tx,actor.organisationId);
      const validUntil = taskDeadline === undefined ? await this.permission.fence(tx,actor,binding,intent) :
        await this.permission.fenceTask?.(tx,actor,binding,taskDeadline) ?? fail("not_found");
      const org = await state.orgRow(), workspace = await state.one("workspace_modes",tenantOf(actor));
      if (!org || !workspace || workspace.status !== "active" || !Number.isFinite(validUntil)) fail("not_found");
      const { connectorPolicy: policy } = org;
      const credential = await state.one("connector_credentials",key);
      if (credential && (credential.pendingAtlassian || credential.operationalAtlassian || fingerprint(credential.binding) !== fingerprint(binding))) fail("not_found");
      const connector = await state.one("connector_activations",{ ...tenantOf(actor),id: binding.connectorId,originId: binding.originId,
        mode: workspace.mode,status: "active" });
      const managed = binding.workspaceId === null;
      let targets: ConnectorTarget[] = [];
      const share = managed && intent !== "recover" ? await state.one("connector_shares",{ ...tenantOf(actor),connectorId: binding.connectorId,status: "active" }) : null;
      const shareTargets = share?.targets;
      const projection = fingerprint([workspace.mode,connector,share]);
      if (intent !== "recover") {
        if (!connector || (workspace.mode === "managed") !== managed ||
          !permitsCredential(policy,binding.provider,binding.authentication,!managed) ||
          (managed && !share)) fail("not_found");
        targets = connector.resources.filter(r => r.member.provider === binding.provider).flatMap(r =>
          r.capabilities.map(capability => ({ providerResourceId: r.member.providerResourceId,region: r.member.region,capability })));
        if (connector.githubEnrollment && managed) {
          const shared = share?.githubRepositoryIds;
          if (!shared) fail("not_found");
          targets = targets.filter(t => shared.some(id => String(id) === t.providerResourceId));
        }
        // A managed AWS target needs the same resource, region and capability in this snapshot’s share.
        if (binding.provider === "aws" && shareTargets) targets = targets.filter(t => includesAwsTargets(shareTargets,[t]));
        if (!targets.length || credentialStatus(asAuthority(binding,1,this.clock.now().getTime(),null,targets),policy,false,this.clock.now().getTime()) !== "active") fail("not_found");
      }
      assertLive(this.clock.now().getTime(),validUntil);
      const result = await work({ tx,state,actor,binding,key,credential,policy,workspace,authorityRevision: org.revision,
        targets,shareTargets,projection,validUntil,githubEnrollment: connector?.githubEnrollment });
      assertLive(this.clock.now().getTime(),validUntil);
      return result;
    };
    return existing ? run(existing) : this.runtime.transaction("credential-"+intent,run,"snapshot",budget);
  }
  private async audit(tx: TransactionContext, actor: Attribution, credentialId: string, action: string, operationId: string,organisationScoped = false) {
    await appendAudit(tx,{ id: this.ids.next("credential-audit"),...tenantOf(actor),workspaceId: organisationScoped ? null : actor.workspaceId,actorId: actor.principalId,resourceId: credentialId,
      resourceType: "connector-credential", action: "credential:"+action,requestId: operationId,
      outcome: "success",timestamp: this.clock.now().toISOString(),metadata: {} });
  }
  private async operation(state: IamState, binding: CredentialBinding, operationId: string) {
    const ref = versionReference(binding,parse(internalId,operationId),this.storageProvider);
    const op = await state.one("connector_credential_operations",{ credentialId: ref.credentialId,operationId });
    if (!op || fingerprint(op.ref) !== fingerprint(ref) || op.command.connectorId !== binding.connectorId) fail("not_found");
    return op;
  }
  private async update(tx: TransactionContext, op: Operation, fields: Partial<Operation>) {
    const next = decode("connector_credential_operations",{ ...op,...fields });
    const changed = await tx.collection("connector_credential_operations").replaceOne({ organisationId: op.organisationId,
      credentialId: op.credentialId,operationId: op.operationId,state: op.state,attempts: op.attempts },next);
    requireMatch(changed.matchedCount);
  }
  /** Only the pending AWS setup repository composes this path. Ordinary verification, activation and use keep their existing fences. */
  prepareAwsSetup(actor: Attribution, setup: AwsSetup, externalId: string, writer: SecretWriter, inspector: SecretInspector,
    fence: PendingSetupAdmission["fence"]) {
    const admitted = parse(awsSetupSchemas.aws_connector_setups,setup);
    return this.submitMaterial(actor, awsSetupBinding(admitted), admitted.command, { authentication: "managed-role", externalId },
      writer, inspector, { setup: admitted, fence });
  }
  async pendingAwsOperation(state: IamState, setup: AwsSetup) {
    const binding = awsSetupBinding(setup), ref = versionReference(binding,setup.command.operationId,this.storageProvider);
    const key = { credentialId: ref.credentialId };
    const credential = await state.one("connector_credentials",key);
    const op = await this.operation(state,binding,setup.command.operationId);
    const version = await state.one("connector_credential_versions",{ ...key,operationId: op.operationId });
    if (setup.data.status !== "pending_setup" || fingerprint(ref) !== fingerprint(setup.ref) ||
        credential?.revokedAt !== null || credential.activeVersion !== null || credential.revision !== 0 ||
        credential.initialOperation !== setup.command.operationId || credential.createdBy !== setup.data.createdBy ||
        credential.cleanup !== "none" || fingerprint(credential.binding) !== fingerprint(binding) ||
        op.original.principalId !== setup.data.createdBy || op.original.sessionId !== setup.creatorSessionId ||
        op.original.workspaceId !== setup.organisationId || op.verifiedProjection || op.verifiedAt !== null ||
        op.targets !== null || op.authorityRevision !== null || op.dependencyRevision !== null || op.awsEnrollment ||
        op.state !== "stored" || op.failure !== null || fingerprint(op.command) !== fingerprint(setup.command) ||
        !version || version.createdBy !== setup.data.createdBy || fingerprint(version.ref) !== fingerprint(ref) || version.expiresAt !== null) fail("not_found");
    return op;
  }

  async verifyPendingAwsMaterial<T>(setup: AwsSetup, reader: SecretReader, current: () => Promise<Operation>,
    observe: (externalId: string) => Promise<T>, signal: AbortSignal) {
    signal.throwIfAborted();
    const op = await current();
    signal.throwIfAborted();
    const material = await reader.readExact(op.ref,"managed-role",signal);
    signal.throwIfAborted();
    const latest = await current();
    signal.throwIfAborted();
    if (material.authentication !== "managed-role" || !this.receiptKey ||
        latest.proof !== op.proof || !matchesResubmissionProof(this.receiptKey,setup.ref,material,op.proof)) fail("not_found");
    return observe(material.externalId);
  }

  async recordAwsEligibility(state: IamState, setup: AwsSetup, attemptId: string, targets: NonNullable<Operation["setupVerification"]>["targets"]) {
    const op = await this.pendingAwsOperation(state,setup);
    const vault = await this.materialAuthority();
    await vault?.fence(state.tx,{ ref: op.ref,authentication: "managed-role" });
    await this.update(state.tx,op,{ setupVerification: { attemptId,targets,configurationRevision: setup.data.configurationRevision,
      accessRevision: setup.data.accessRevision } });
  }

  async confirmAwsEligibility(state: IamState, setup: AwsSetup, attemptId: string, acknowledgedAt: number,
    confirmationAdmittedAt: number, observationProof: string) {
    const result = await state.tx.collection("connector_credential_operations").updateOne({
      organisationId: setup.organisationId,credentialId: setup.ref.credentialId,operationId: setup.command.operationId,
      state: "stored","ref.versionId": setup.ref.versionId,"setupVerification.attemptId": attemptId,
      "setupVerification.configurationRevision": setup.data.configurationRevision,"setupVerification.accessRevision": setup.data.accessRevision,
      "setupVerification.acknowledgedAt": { $exists: false },"setupVerification.confirmationAdmittedAt": { $exists: false }
    },{ $set: { "setupVerification.acknowledgedAt": acknowledgedAt,
      "setupVerification.confirmationAdmittedAt": confirmationAdmittedAt,"setupVerification.observationProof": observationProof } });
    requireMatch(result.matchedCount);
  }

  private githubAdmission(actor: Attribution, raw: GitHubSetup, disabled = false): PendingSetupAdmission {
    const setup = parse(githubSetupSchemas.github_connector_setups, raw);
    return { setup, fence: async tx => (await fenceGitHubSetup(tx, actor, setup, this.permission, this.clock, disabled)).deadline,
      ...(disabled && { disabledRecovery: true }) };
  }
  prepareGitHubSetup(who: Attribution, raw: GitHubSetup, material: SecretMaterial, writer: SecretWriter, inspector: SecretInspector) {
    const actor = actorOf(who), pending = this.githubAdmission(actor, raw);
    return this.submitMaterial(actor, pendingBinding(pending.setup), pending.setup.command, material, writer, inspector, pending);
  }
  reconcileGitHubSetup(who: Attribution, raw: GitHubSetup, inspector: SecretInspector) {
    const actor = actorOf(who), pending = this.githubAdmission(actor, raw);
    return this.reconcileStorage(actor, pendingBinding(pending.setup), pending.setup.command.operationId, inspector, pending);
  }
  recoverDisabledGitHubSetup(who: Attribution, raw: GitHubSetup, action: AwsSetupRecoveryAction,
    inspector: SecretInspector, retirement: SecretRetirement) {
    const actor = actorOf(who);
    return this.recoverDisabledSetup(actor, this.githubAdmission(actor, raw, true), action, inspector, retirement);
  }
  private atlassianAdmission(attempt: AtlassianAttempt, setupRevision: number, fence: SetupFence,
    retiring = false): PendingSetupAdmission {
    if (!attempt.grant) fail("not_found");
    return { setup: {
      atlassian: attempt, id: attempt.binding.connectorId, command: attempt.grant.command, ref: attempt.grant.ref,
      creatorSessionId: attempt.sessionId, data: { createdBy: attempt.binding.ownerId, setupRevision }
    }, fence, ...(retiring && { disabledRecovery: true }) };
  }
  prepareAtlassianSetup(who: Attribution, attempt: AtlassianAttempt, setupRevision: number,
    material: SecretMaterial, writer: SecretWriter, inspector: SecretInspector, fence: SetupFence) {
    const pending = this.atlassianAdmission(attempt, setupRevision, fence);
    return this.submitMaterial(who, attempt.binding, pending.setup.command, material, writer, inspector, pending);
  }
  async reconcileAtlassianSetup(who: Attribution, attempt: AtlassianAttempt, setupRevision: number,
    inspector: SecretInspector, fence: SetupFence) {
    const pending = this.atlassianAdmission(attempt, setupRevision, fence);
    const { operationId } = pending.setup.command;
    const recorded = await this.storageTransaction(actorOf(who), attempt.binding, "recover", async ({ state, key, credential }) => {
      const operation = await state.one("connector_credential_operations", { ...key, operationId });
      requireMatch(!!credential === !!operation);
      return !!operation;
    }, pending);
    return recorded ? this.reconcileStorage(who, attempt.binding, operationId, inspector, pending) : "not-admitted";
  }
  async retireAtlassianSetup(who: Attribution, attempt: AtlassianAttempt, setupRevision: number,
    inspector: SecretInspector, retirement: SecretRetirement, fence: SetupFence) {
    const pending = this.atlassianAdmission(attempt, setupRevision, fence, true);
    const actor = actorOf(who);
    const operational = await this.retireOperationalAtlassian(actor, attempt, inspector, retirement, fence);
    if (operational) return operational;
    await this.recoverDisabledSetup(actor, pending, "reconcile", inspector, retirement);
    const result = await this.recoverDisabledSetup(actor, pending, "cleanup", inspector, retirement);
    return result.status;
  }
  private async retireOperationalAtlassian(actor: Attribution, attempt: AtlassianAttempt,
    inspector: SecretInspector, retirement: SecretRetirement, fence: SetupFence) {
    const { binding, grant } = attempt;
    if (!grant) fail("conflict");
    const key = { organisationId: actor.organisationId, credentialId: grant.ref.credentialId };
    const check = <T>(work: (ctx: StorageContext) => Promise<T>) =>
      this.runtime.transaction("atlassian-operational-retirement", async tx => {
        const deadline = await fence(tx);
        const state = new IamState(tx, actor.organisationId);
        const current = await state.one("atlassian_oauth_attempts", { id: attempt.id });
        requireMatch(current?.status === "retiring" && fingerprint(current) === fingerprint(attempt));
        const credential = await state.one("connector_credentials", key);
        if (credential?.operationalAtlassian) requireMatch(credential.revokedAt !== null &&
          credential.activeVersion === null && fingerprint(binding) === fingerprint(credential.binding));
        const result = await work({ tx, state, actor, binding, key, credential });
        assertLive(this.clock.now().getTime(), deadline);
        return result;
      });
    const updateCursor = async ({ tx, credential }: StorageContext, cursor: Credential["atlassianRetirement"]) => {
      requireMatch(credential?.operationalAtlassian && credential.cleanup === "due");
      const changed = await tx.collection("connector_credentials").updateOne({ ...key, revision: credential.revision, cleanup: "due" },
        cursor ? { $set: { atlassianRetirement: cursor } } : { $unset: { atlassianRetirement: "" } });
      requireMatch(changed.matchedCount);
    };
    const next = await check(async context => {
      const { tx, credential } = context;
      if (!credential?.operationalAtlassian) return null;
      if (credential.cleanup === "scheduled") return { kind: "done" as const };
      const progress = credential.atlassianRetirement;
      const aws = this.storageProvider === "aws-secrets-manager";
      const pageSize = 16;
      // Use the published operation index for a range scan. Filtering after the limit bounds work
      // even when the history consists entirely of already reconciled operations.
      const page = await tx.collection("connector_credential_operations").page({
        ...key, ...(progress && { operationId: { $gt: progress.cursor } })
      }, { operationId: 1 }, pageSize, "credential_operation");
      for (const raw of page) {
        const op = decode("connector_credential_operations", raw);
        if (uncertainStorage(op)) return { kind: "uncertain" as const, op, progress, aws };
        if (!aws && op.atlassianRetiredAt === undefined) return { kind: "version" as const, op, progress, aws };
      }
      if (page.length === pageSize) {
        const last = decode("connector_credential_operations", page[pageSize - 1]);
        await updateCursor(context, { cursor: last.operationId, revisit: progress?.revisit ?? false });
        return { kind: "due" as const };
      }
      if (progress?.revisit) {
        await updateCursor(context, undefined);
        return { kind: "due" as const };
      }
      if (aws) return { kind: "container" as const };
      await this.completeCleanup(context, credential.revision);
      return { kind: "done" as const };
    });
    if (!next) return null;
    if (next.kind === "done") return "retirement-scheduled";
    if (next.kind === "due") return "cleanup-due";
    if (next.kind === "container") {
      await retirement.scheduleDeletion(grant.ref);
      await check(async context => {
        requireMatch(context.credential?.operationalAtlassian);
        await this.completeCleanup(context, context.credential.revision);
      });
      return "retirement-scheduled";
    }
    let settled = false;
    try {
      if (next.kind === "uncertain") settled = await inspector.inspect(next.op.ref) === "present";
      else {
        await retirement.scheduleDeletion(next.op.ref);
        settled = true;
      }
    } catch (error) {
      if (!(error instanceof SecretFailure)) throw error;
    }
    await check(async context => {
      const { credential, state, tx } = context;
      requireMatch(credential?.operationalAtlassian);
      if (credential.cleanup === "scheduled" ||
        fingerprint(credential.atlassianRetirement ?? null) !== fingerprint(next.progress ?? null)) return;
      const op = await this.operation(state, binding, next.op.operationId);
      requireMatch(fingerprint(op.ref) === fingerprint(next.op.ref));
      if (settled && next.kind === "uncertain" && uncertainStorage(op)) await this.update(tx, op, { state: "orphan" });
      if (settled && next.kind === "version" && op.atlassianRetiredAt === undefined) {
        await this.update(tx, op, { atlassianRetiredAt: this.clock.now().getTime() });
      }
      await updateCursor(context, { cursor: op.operationId,
        revisit: !!next.progress?.revisit || !settled || (next.kind === "uncertain" && !next.aws) });
    });
    return "cleanup-due";
  }

  private atlassianRotation(attempt: AtlassianAttempt, setupRevision: number, previous: SecretReference,
    command: StorageCommand, proof: string, fence: SetupFence, signal?: AbortSignal, guard?: AtlassianPhysicalGuard): PendingSetupAdmission {
    if (!attempt.grant || previous.credentialId !== attempt.grant.ref.credentialId) fail("conflict");
    return { fence, setup: { atlassian: attempt, id: attempt.binding.connectorId, creatorSessionId: attempt.sessionId,
      command, ref: versionReference(attempt.binding, command.operationId, this.storageProvider),
      data: { createdBy: attempt.binding.ownerId, setupRevision }, rotation: { previous, proof, ...(signal && { signal }), ...(guard && { guard }) } } };
  }

  storeAtlassianRotation(who: Attribution, attempt: AtlassianAttempt, setupRevision: number, previous: SecretReference,
    command: StorageCommand, proof: string, material: SecretMaterial, writer: SecretWriter, inspector: SecretInspector,
    fence: SetupFence, signal: AbortSignal, guard?: AtlassianPhysicalGuard) {
    const pending = this.atlassianRotation(attempt, setupRevision, previous, command, proof, fence, signal, guard);
    return this.submitMaterial(who, attempt.binding, command, material, writer, inspector, pending);
  }

  // The caller holds the exact refresh claim and the current grant/credential transaction fence.
  async atlassianRotationAdmitted(tx: TransactionContext, binding: CredentialBinding, command: StorageCommand,
    intent: { ref: SecretReference; proof: string }) {
    const ref = versionReference(binding, command.operationId, this.storageProvider);
    requireMatch(command.connectorId === binding.connectorId && fingerprint(intent.ref) === fingerprint(ref));
    const state = new IamState(tx, binding.organisationId);
    const op = await state.one("connector_credential_operations", { credentialId: ref.credentialId, operationId: command.operationId });
    if (!op) return false;
    requireMatch(op.proof === intent.proof && fingerprint(op.ref) === fingerprint(ref) &&
      fingerprint(op.command) === fingerprint(command) && op.original.workspaceId === binding.workspaceId &&
      op.original.principalId === binding.ownerId);
    return true;
  }

  reconcileAtlassianRotation(who: Attribution, attempt: AtlassianAttempt, setupRevision: number, previous: SecretReference,
    command: StorageCommand, proof: string, inspector: SecretInspector, fence: SetupFence, guard?: AtlassianPhysicalGuard) {
    const pending = this.atlassianRotation(attempt, setupRevision, previous, command, proof, fence, undefined, guard);
    return this.reconcileStorage(who, attempt.binding, command.operationId, inspector, pending, true);
  }

  async publishAtlassianVersion(tx: TransactionContext, actor: Attribution, binding: CredentialBinding, ref: SecretReference,
    operationId: string, proof: string, previous: SecretReference | null, vault: VaultAccess | undefined) {
    const state = new IamState(tx, actor.organisationId);
    const key = { organisationId: actor.organisationId, credentialId: credentialIdentity(binding) };
    const credential = await state.one("connector_credentials", key);
    const op = await this.operation(state, binding, operationId);
    const version = await state.one("connector_credential_versions", { ...key, operationId });
    requireMatch(credential && fingerprint(credential.binding) === fingerprint(binding) && credential.revokedAt === null &&
      credential.cleanup === "none" && credential.activeVersion === (previous?.versionId ?? null) &&
      (previous ? credential.operationalAtlassian === true : credential.pendingAtlassian === true) &&
      op.state === "stored" && op.proof === proof && op.command.expectedRevision === credential.revision &&
      version && fingerprint(op.ref) === fingerprint(ref) && fingerprint(version.ref) === fingerprint(ref));
    await vault?.fence(tx, { ref, authentication: binding.authentication });
    assertLive(this.clock.now().getTime(), version.expiresAt);
    const changed = await tx.collection("connector_credentials").updateOne({ ...key, revision: credential.revision, revokedAt: null },
      { $inc: { revision: 1 }, $set: { activeVersion: ref.versionId, operationalAtlassian: true }, $unset: { pendingAtlassian: "" } });
    requireMatch(changed.modifiedCount);
    await this.update(tx, op, { state: "activated", verifiedAt: this.clock.now().getTime() });
    await this.audit(tx, actor, key.credentialId, previous ? "rotated" : "activated", operationId);
  }

  private atlassianStorage<T>(actor: Attribution, binding: CredentialBinding, intent: "manage" | "recover",
    work: (ctx: StorageContext) => Promise<T>, pending: PendingSetupAdmission, setup: AtlassianPending) {
    return this.runtime.transaction("atlassian-pending-credential-" + intent, async tx => {
      const state = new IamState(tx, actor.organisationId), localDeadline = await pending.fence(tx);
      const current = await state.one("atlassian_connector_setups", { id: setup.id });
      const attempt = await state.one("atlassian_oauth_attempts", { id: setup.atlassian.id });
      if (!current || !attempt || (!pending.disabledRecovery && current.attemptId !== attempt.id) ||
        current.data.setupRevision !== setup.data.setupRevision ||
        current.data.ownerId !== actor.principalId || current.data.ownerId !== binding.ownerId ||
        current.data.ownership.workspaceId !== actor.workspaceId || binding.workspaceId !== actor.workspaceId ||
        (pending.disabledRecovery ? attempt.status !== "retiring" : attempt.status !== (setup.rotation ? "stored" : "admitting")) ||
        fingerprint(attempt) !== fingerprint(setup.atlassian) || fingerprint(attempt.binding) !== fingerprint(binding) ||
        fingerprint(setup.ref) !== fingerprint(versionReference(binding, setup.command.operationId, this.storageProvider))) fail("not_found");
      const reservation = atlassianReservation(attempt);
      if (!reservation || !this.atlassianGrants) fail("not_found");
      if (setup.rotation) {
        if (current.data.progress !== "operational" || current.configurationPin !== attempt.configurationPin) fail("conflict");
        const key = { organisationId: actor.organisationId, credentialId: credentialIdentity(binding) };
        const credential = await state.one("connector_credentials", key);
        const operation = await state.one("connector_credential_operations", { ...key, operationId: setup.command.operationId });
        requireMatch(credential?.operationalAtlassian && credential.activeVersion === setup.rotation.previous.versionId &&
          credential.revokedAt === null && credential.revision === setup.command.expectedRevision &&
          (!operation || (operation.proof === setup.rotation.proof && fingerprint(operation.ref) === fingerprint(setup.ref) &&
            fingerprint(operation.command) === fingerprint(setup.command))));
        assertLive(this.clock.now().getTime(), localDeadline);
        const result = await work({ tx, state, actor, binding, key, credential });
        assertLive(this.clock.now().getTime(), localDeadline);
        return result;
      }
      let deadline = localDeadline;
      if (!pending.disabledRecovery) {
        if (current.data.progress !== "material_recovery_required" || current.configurationPin !== attempt.configurationPin ||
          !attempt.grant || attempt.sessionId !== actor.sessionId) fail("not_found");
        deadline = Math.min(deadline, attempt.expiresAt, attempt.grant.accessExpiresAt);
        assertLive(this.clock.now().getTime(), deadline);
        await this.atlassianGrants.assertHeld(reservation);
      }
      const key = { organisationId: actor.organisationId, credentialId: credentialIdentity(binding) };
      const credential = await state.one("connector_credentials", key);
      const operation = await state.one("connector_credential_operations", { ...key, operationId: setup.command.operationId });
      requireMatch(!credential || (credential.pendingAtlassian && credential.activeVersion === null &&
        credential.initialOperation === setup.command.operationId && fingerprint(credential.binding) === fingerprint(binding)));
      requireMatch(!operation || (operation.proof === attempt.grant?.proof &&
        fingerprint(operation.ref) === fingerprint(setup.ref) && fingerprint(operation.command) === fingerprint(setup.command) &&
        operation.original.sessionId === attempt.sessionId && operation.original.principalId === attempt.binding.ownerId));
      assertLive(this.clock.now().getTime(), deadline);
      const value = await work({ tx, state, actor, binding, key, credential, original: {
        principalId: attempt.binding.ownerId, workspaceId: attempt.binding.workspaceId, sessionId: attempt.sessionId
      } });
      assertLive(this.clock.now().getTime(), deadline);
      return value;
    }, "snapshot", setup.rotation?.guard?.budget);
  }

  private storageTransaction<T>(actor: Attribution,binding: CredentialBinding,intent: "manage" | "recover",
    work: (ctx: StorageContext) => Promise<T>,pending?: PendingSetupAdmission) {
    if (!pending) return this.transaction(actor,binding,intent,work);
    const { setup, fence } = pending;
    if ("atlassian" in setup) return this.atlassianStorage(actor, binding, intent, work, pending, setup);
    const github = "connection" in setup;
    return this.runtime.transaction((github ? "github" : "aws")+"-pending-credential-"+intent,async tx => {
      const state = new IamState(tx,actor.organisationId);
      const deadline = github || intent === "manage" || pending.disabledRecovery ? await fence(tx) : Infinity;
      const current = github ? await state.one("github_connector_setups",{ id: setup.id }) :
        await state.one("aws_connector_setups",{ id: setup.id });
      const key = { organisationId: actor.organisationId, credentialId: credentialIdentity(binding) };
      if (!current || fingerprint(pendingBinding(current)) !== fingerprint(binding) ||
          fingerprint(current.command) !== fingerprint(setup.command) ||
          fingerprint(current.ref) !== fingerprint(versionReference(binding,setup.command.operationId,this.storageProvider))) fail("not_found");
      if ("connection" in current) {
        if (fingerprint(setup) !== fingerprint(current) ||
          (pending.disabledRecovery ? current.data.progress !== "disabled" : current.data.progress !== "awaiting_material")) fail("not_found");
      } else if ((intent === "manage" && (current.data.status !== "pending_setup" || current.data.setupRevision !== setup.data.setupRevision)) ||
          (pending.disabledRecovery && (current.data.status !== "disabled" || current.data.setupRevision !== setup.data.setupRevision))) fail("not_found");
      const credential = await state.one("connector_credentials",key);
      requireMatch(!credential || (credential.initialOperation === setup.command.operationId &&
        fingerprint(credential.binding) === fingerprint(binding) && credential.activeVersion === null));
      assertLive(this.clock.now().getTime(),deadline);
      const value = await work({ tx,state,actor,binding,key,credential,original: { principalId: current.data.createdBy,
        sessionId: current.creatorSessionId,workspaceId: binding.workspaceId ?? actor.organisationId } });
      assertLive(this.clock.now().getTime(),deadline);
      return value;
    });
  }
  /** Only the exact initial credential of a disabled setup can be recovered through this boundary. */
  async recoverDisabledAwsSetup(who: Attribution,id: string,expectedSetupRevision: number,action: AwsSetupRecoveryAction,
    inspector: SecretInspector,retirement: SecretRetirement,fence: PendingSetupAdmission["fence"]) {
    const actor = actorOf(who), connectorId = parse(internalId,id);
    const setup = await this.runtime.transaction("aws-setup-recovery-admission",async tx => {
      const deadline = await fence(tx);
      const row = await new IamState(tx,actor.organisationId).one("aws_connector_setups",{ id: connectorId });
      if (!row || row.data.status !== "disabled") fail("not_found");
      requireMatch(row.data.setupRevision === expectedSetupRevision);
      assertLive(this.clock.now().getTime(),deadline);
      return row;
    });
    const pending: PendingSetupAdmission = { setup,fence,disabledRecovery: true };
    return this.recoverDisabledSetup(actor, pending, action, inspector, retirement);
  }
  private async recoverDisabledSetup(actor: Attribution, pending: PendingSetupAdmission, action: AwsSetupRecoveryAction,
    inspector: SecretInspector, retirement: SecretRetirement) {
    const { setup } = pending, connectorId = setup.id, expectedSetupRevision = setup.data.setupRevision;
    const binding = pendingBinding(setup), operationId = setup.command.operationId;
    const check = <T>(work: (ctx: StorageContext) => Promise<T>) => this.storageTransaction(actor,binding,"recover",work,pending);
    const inspect = () => check(async ({ state,credential,key }) => {
      const op = await state.one("connector_credential_operations",{ ...key,operationId });
      const version = await state.one("connector_credential_versions",{ ...key,operationId });
      if (!credential && !op && !version) return { status: "not-admitted" as const,ref: null };
      requireMatch(credential?.revokedAt != null && credential.activeVersion === null && credential.revision === 1 &&
        op && fingerprint(op.ref) === fingerprint(setup.ref) && fingerprint(op.command) === fingerprint(setup.command) &&
        op.verifiedAt === null && op.targets === null);
      if (["admitted","unknown","failed"].includes(op.state)) {
        requireMatch(!version && credential.cleanup === "due");
        return { status: "unobserved" as const,ref: null };
      }
      requireMatch((op.state === "stored" || op.state === "orphan") && version && fingerprint(version.ref) === fingerprint(op.ref) &&
        (credential.cleanup === "due" || credential.cleanup === "scheduled"));
      return credential.cleanup === "scheduled" ? { status: "retirement-scheduled" as const,ref: null } :
        { status: "retirement-due" as const,ref: version.ref };
    });
    let result = await inspect();
    if (action === "reconcile" && result.status === "unobserved") {
      await this.reconcileStorage(actor,binding,operationId,inspector,pending);
      result = await inspect();
    }
    if (action === "cleanup" && result.ref) {
      await retirement.scheduleDeletion(result.ref);
      await check(ctx => this.completeCleanup(ctx,1,binding.workspaceId === null));
      result = await inspect();
    }
    return { connectorId,setupRevision: expectedSetupRevision,storageProvider: this.storageProvider,status: result.status };
  }
  submit(who: Attribution, input: CredentialBinding, request: StorageCommand, value: unknown, writer: SecretWriter, inspector: SecretInspector) {
    return this.submitMaterial(who,input,request,value,writer,inspector);
  }
  private async submitMaterial(who: Attribution, input: CredentialBinding, request: StorageCommand, value: unknown,
    writer: SecretWriter, inspector: SecretInspector,pending?: PendingSetupAdmission) {
    const actor = actorOf(who), binding = parse(credentialBinding,input), command = parse(storageCommand,request);
    const material = validateMaterial(value), ref = versionReference(binding,command.operationId,this.storageProvider);
    if (material.authentication !== binding.authentication || command.connectorId !== binding.connectorId ||
      (material.authentication === "temporary-session" && command.expiresAt !== material.expiresAt)) fail("invalid_input");
    if (!this.receiptKey) fail("invalid_input");
    const proof = resubmissionProof(this.receiptKey,ref,material);
    const atlassian = pending && "atlassian" in pending.setup ? pending.setup.atlassian : undefined;
    const protectedGrant = "grantVersion" in material;
    const expectedProof = pending && "atlassian" in pending.setup ? pending.setup.rotation?.proof ?? atlassian?.grant?.proof : undefined;
    if (protectedGrant !== !!atlassian || (atlassian && proof !== expectedProof)) fail("invalid_input");
    const vault = await this.materialAuthority();
    const admitted = await this.storageTransaction(actor,binding,"manage",async ({ state,tx,key,credential,original }) => {
      await vault?.fence(tx);
      // The first admitted write pins storage for all concurrently composed workloads.
      const settings = tx.collection<{ _id: string; store: string }>("schema_control");
      const pin = await settings.findOne({ _id: "credential-storage" });
      if (pin) requireMatch(pin.store === storeFor(this.storageProvider));
      else {
        for (const name of ["connector_credential_operations","connector_credential_versions"]) {
          requireMatch(!await tx.collection(name).findOne({ "ref.store": { $ne: ref.store } }));
        }
        await settings.insertOne({ _id: "credential-storage",store: ref.store });
      }
      const old = await state.one("connector_credential_operations",{ ...key,operationId: command.operationId });
      if (old) {
        requireMatch(fingerprint(old.ref) === fingerprint(ref) && old.proof === proof && fingerprint(old.command) === fingerprint(command) &&
          old.original.workspaceId === (original?.workspaceId ?? actor.workspaceId));
        if (!["admitted","unknown","failed"].includes(old.state)) return { state: old.state, retry: false };
      }
      assertLive(this.clock.now().getTime(),command.expiresAt);
      requireMatch((credential?.revision ?? 0) === command.expectedRevision && (credential?.revokedAt ?? null) === null &&
        (!credential || credential.activeVersion || credential.initialOperation === command.operationId));
      const now = this.clock.now().getTime();
      if (!old) requireMatch(await tx.collection("connector_credential_operations").count({ ...key,
        "command.expectedRevision": command.expectedRevision },16) < 16);
      if (!credential && !pending) assertLive(now,await this.permission.fence(tx,actor,binding,"bind"));
      if (!credential) await state.insert("connector_credentials",{ schemaVersion: 1,...key,binding,revision: 0,
        activeVersion: null,initialOperation: command.operationId,createdBy: original?.principalId ?? actor.principalId,
        createdAt: now,revokedAt: null,cleanup: "none", ...(atlassian && { pendingAtlassian: true }) });
      if (old) await this.update(tx,old,{ attempts: old.attempts+1,state: "admitted",failure: null,recoveredBy: attribution(actor) });
      else await state.insert("connector_credential_operations",{ schemaVersion: 1,...key,command,operationId: command.operationId,proof,
        original: original ?? attribution(actor),recoveredBy: original && original.principalId !== actor.principalId ? attribution(actor) : null,
        ref,createdAt: now,attempts: 1,state: "admitted",failure: null,verifiedAt: null,
        authorityRevision: null,dependencyRevision: null,targets: null });
      if (!atlassian || !old) await this.audit(tx,actor,key.credentialId,"admitted",command.operationId,!!pending && binding.workspaceId === null);
      return { state: "admitted" as const,retry: !!old };
    },pending);
    if (admitted.state !== "admitted") return admitted.state;
    const rotation = pending && "atlassian" in pending.setup ? pending.setup.rotation : undefined;
    try {
      rotation?.guard?.beforePhysical();
      if (!admitted.retry || await inspector.inspect(ref) !== "present") {
        await this.storageTransaction(actor,binding,"manage",async ({ state,credential }) => {
          const op = await this.operation(state,binding,command.operationId);
          requireMatch(op.state === "admitted" && credential?.revokedAt === null && credential.revision === command.expectedRevision);
          assertLive(this.clock.now().getTime(),command.expiresAt);
        },pending);
        rotation?.guard?.beforePhysical();
        rotation?.signal?.throwIfAborted();
        await writer.store(ref,material,command.expectedRevision === 0,rotation?.signal);
      }
    } catch (error) {
      const failure = error instanceof SecretFailure ? error.code : "unknown-outcome";
      await this.storageTransaction(actor,binding,"recover",async ({ tx,state }) => {
        const op = await this.operation(state,binding,command.operationId);
        if (["admitted","unknown","failed"].includes(op.state)) {
          await this.audit(tx,actor,op.credentialId,"storage-failure",op.operationId,!!pending && binding.workspaceId === null);
          await this.update(tx,op,{ failure,state: ["conflict","unknown-outcome","timeout","unavailable","unsupported-state"].includes(failure) ? "unknown" : "failed" });
        }
      },pending);
      throw new SecretFailure(failure);
    }
    return this.reconcileStorage(actor,binding,command.operationId,inspector,pending);
  }
  reconcile(who: Attribution, input: CredentialBinding, id: string, inspector: SecretInspector) {
    return this.reconcileStorage(who,input,id,inspector);
  }
  private async reconcileStorage(who: Attribution, input: CredentialBinding, id: string, inspector: SecretInspector,
    pending?: PendingSetupAdmission, confirmStored = false) {
    const actor = actorOf(who), binding = parse(credentialBinding,input), operationId = parse(internalId,id);
    const op = await this.storageTransaction(actor,binding,"recover",({ state }) => this.operation(state,binding,operationId),pending);
    if (!uncertainStorage(op) && !(confirmStored && op.state === "stored")) return op.state;
    if (pending && "atlassian" in pending.setup) pending.setup.rotation?.guard?.beforePhysical();
    const observation = await inspector.inspect(op.ref);
    return this.storageTransaction(actor,binding,"recover",async ({ tx,state,credential,key }) => {
      const current = await this.operation(state,binding,operationId);
      if (!uncertainStorage(current)) return confirmStored && current.state === "stored" && observation !== "present" ? "unknown" : current.state;
      requireMatch(credential);
      const recoveredBy = attribution(actor);
      if (observation !== "present") {
        await this.update(tx,current,{ state: "unknown",recoveredBy,failure: "unknown-outcome" });
        return "unknown" as const;
      }
      await state.insert("connector_credential_versions",{ schemaVersion: 1,...key,ref: op.ref,operationId,
        expiresAt: op.command.expiresAt,createdAt: op.createdAt,createdBy: op.original.principalId });
      const status = credential.revokedAt !== null || credential.revision !== op.command.expectedRevision ? "orphan" : "stored";
      await this.update(tx,current,{ state: status,recoveredBy,failure: null });
      await this.audit(tx,actor,key.credentialId,status,operationId,!!pending && binding.workspaceId === null);
      return status;
    },pending);
  }
  assertGitHubMaterial(ref: SecretReference, proof: string, material: SecretMaterial) {
    if (!this.receiptKey || ref.store !== storeFor(this.storageProvider) ||
      !matchesResubmissionProof(this.receiptKey,ref,material,proof)) fail("conflict");
  }

  private async awsAuthority(state: IamState,binding: CredentialBinding,op: Operation,shareTargets: ConnectorTarget[] | undefined) {
    if (binding.provider !== "aws" || binding.workspaceId !== null) return null;
    const setup = await state.one("aws_connector_setups",{ id: binding.connectorId,originId: binding.originId });
    if (!setup) {
      requireMatch(!op.awsEnrollment);
      return null;
    }
    requireMatch(shareTargets?.length && fingerprint(awsSetupBinding(setup)) === fingerprint(binding));
    const storagePin = await state.tx.collection<{ _id: string; store: string }>("schema_control").findOne({ _id: "credential-storage" });
    requireMatch(!storagePin || storagePin.store === op.ref.store);
    return currentAwsEnrollment(this.receiptKey,setup,op,this.approvedAwsEnrollment);
  }

  async verify(who: Attribution, input: CredentialBinding, id: string, reader: SecretReader, verifier: CredentialVerifier,
    { budget,github: protection }: { budget?: TransactionBudget; github?: GitHubVerification } = {}) {
    const actor = actorOf(who), binding = parse(credentialBinding,input), operationId = parse(internalId,id);
    const github = protection && { pin: structuredClone(protection.pin), targets: parse(verifiedTargets,protection.targets),
      expectedProof: protection.expectedProof };
    const checkEnrollment = (enrollment: string | undefined) => {
      budget?.signal.throwIfAborted();
      requireMatch(enrollment === github?.pin.enrollment && (!github || binding.provider === "github"));
    };
    const current = () => this.transaction(actor,binding,"manage",async ({ state,credential,authorityRevision,workspace,policy,targets,shareTargets,validUntil,projection,githubEnrollment }) => {
      checkEnrollment(githubEnrollment);
      const op = await this.operation(state,binding,operationId);
      const aws = await this.awsAuthority(state,binding,op,shareTargets);
      if (aws) requireMatch(aws.workspaceId === actor.workspaceId);
      const staleVerification = aws && op.state === "verified" &&
        (op.authorityRevision !== authorityRevision || op.dependencyRevision !== workspace.dependencyRevision ||
          op.verifiedProjection?.digest !== projection);
      requireMatch((op.state === "stored" || staleVerification || (github && op.state === "verified")) && credential?.revokedAt === null &&
        credential.revision === op.command.expectedRevision);
      if (github) {
        await assertGitHubConfiguration(state,op.credentialId,credential.activeVersion,github.pin.configurationPin);
        requireMatch(github.expectedProof === undefined || github.expectedProof === op.proof);
        const version = await state.one("connector_credential_versions",{ credentialId: op.credentialId,operationId,"ref.versionId": op.ref.versionId });
        requireMatch(version && fingerprint(version.ref) === fingerprint(op.ref) && version.expiresAt === op.command.expiresAt &&
          version.createdAt === op.createdAt && version.createdBy === op.original.principalId && (!binding.ownerId || version.createdBy === binding.ownerId));
      }
      requireMatch(credentialStatus(asAuthority(binding,credential.revision+1,op.createdAt,op.command.expiresAt,targets),policy,false,this.clock.now().getTime()) === "active");
      const candidate = asAuthority(binding,credential.revision+1,op.createdAt,op.command.expiresAt,targets);
      return { challenge: { binding,ref: op.ref,operationId,revision: credential.revision,expiresAt: op.command.expiresAt,
        authorityRevision,dependencyRevision: workspace.dependencyRevision,verificationWorkspace: actor.workspaceId,projection,
        ...(aws && { aws }),...(github && { workspaceAuthorityRevision: workspace.authorityRevision, github: github.pin }) },
        proof: op.proof,state: op.state,observedAt: op.verifiedAt,
        until: Math.min(validUntil,credentialExpiry(candidate,policy)) };
    },undefined,budget);
    const admitted = await current(), { challenge } = admitted;
    budget?.signal.throwIfAborted();
    const pending = reader.readExact(challenge.ref,binding.authentication,budget?.signal);
    const material = await (budget ? interruptible(pending,budget.signal) : pending);
    const recheck = async () => {
      const latest = await current();
      requireMatch(fingerprint(latest.challenge) === fingerprint(challenge) &&
        latest.state === admitted.state && latest.observedAt === admitted.observedAt && latest.proof === admitted.proof);
      return latest;
    };
    const final = await recheck();
    requireMatch(material.authentication === binding.authentication && (!challenge.aws || this.receiptKey &&
      matchesResubmissionProof(this.receiptKey,challenge.ref,material,admitted.proof)));
    if (github) this.assertGitHubMaterial(challenge.ref,admitted.proof,material);
    const until = Math.min(final.until,material.authentication === "temporary-session" ? material.expiresAt : Infinity);
    requireMatch(Number.isFinite(until));
    assertLive(this.clock.now().getTime(),until);
    const observation = verifier.verify(structuredClone(challenge),material,async () => {
      const current = await recheck();
      if (github) assertLive(this.clock.now().getTime(),Math.min(until,current.until));
    });
    const evidence = await (github ? observation : observation.catch(() => fail("unavailable")));
    requireMatch(fingerprint(evidence.challenge) === fingerprint(challenge) && evidence.scope === (binding.workspaceId === null ? "installation" : "workspace"));
    const verified = parse(verifiedTargets,evidence.targets);
    requireMatch(new Set(verified.map(t => fingerprint(t))).size === verified.length);
    if (github) requireMatch(verified.length === github.targets.length && verified.every(t => github.targets.some(r => sameConnectorTarget(t,r))));
    await this.transaction(actor,binding,"manage",async ({ tx,state,credential,targets,shareTargets,authorityRevision,workspace,projection,githubEnrollment }) => {
      checkEnrollment(githubEnrollment);
      const op = await this.operation(state,binding,operationId);
      const aws = await this.awsAuthority(state,binding,op,shareTargets);
      requireMatch((!aws || challenge.aws && fingerprint(aws) === fingerprint(challenge.aws) &&
          includesAwsTargets(verified,aws.targets) && includesAwsTargets(aws.targets,verified)) &&
        op.state === admitted.state && op.verifiedAt === admitted.observedAt && op.proof === admitted.proof &&
        credential?.revokedAt === null && credential.revision === challenge.revision &&
        (!github || workspace.authorityRevision === challenge.workspaceAuthorityRevision) &&
        authorityRevision === challenge.authorityRevision && workspace.dependencyRevision === challenge.dependencyRevision &&
        challenge.projection === projection && (binding.workspaceId === null || verified.every(t => targets.some(r => sameConnectorTarget(t,r)))));
      if (github) await assertGitHubConfiguration(state,op.credentialId,credential.activeVersion,github.pin.configurationPin);
      assertLive(this.clock.now().getTime(),until);
      assertLive(this.clock.now().getTime(),op.command.expiresAt);
      await this.update(tx,op,{ state: "verified",targets: verified,
        verifiedProjection: { workspaceId: actor.workspaceId,digest: projection,scope: binding.workspaceId === null ? "installation" : "workspace",
          ...(github && { github: github.pin, workspaceAuthorityRevision: workspace.authorityRevision }) },
        verifiedAt: this.clock.now().getTime(),authorityRevision,dependencyRevision: workspace.dependencyRevision });
      await this.audit(tx,actor,op.credentialId,"verified",operationId);
      assertLive(this.clock.now().getTime(),until);
    },undefined,budget);
  }
  async activate(who: Attribution,input: CredentialBinding,operationId: string,
    { budget,githubPin }: { budget?: TransactionBudget; githubPin?: GitHubPin } = {}) {
    const actorSnapshot = actorOf(who), bindingSnapshot = parse(credentialBinding,input);
    budget?.signal.throwIfAborted();
    const pending = this.materialAuthority();
    const vault = await (budget ? interruptible(pending,budget.signal) : pending);
    return this.transaction(actorSnapshot,bindingSnapshot,"manage",async ({ tx,state,actor,binding,key,credential,policy,workspace,authorityRevision,targets,shareTargets,projection,githubEnrollment }) => {
      const op = await this.operation(state,binding,operationId);
      requireMatch(githubEnrollment === githubPin?.enrollment &&
        fingerprint(op.verifiedProjection?.github ?? null) === fingerprint(githubPin ?? null));
      await vault?.fence(tx,{ ref: op.ref,authentication: binding.authentication });
      await this.awsAuthority(state,binding,op,shareTargets);
      requireMatch(credential?.revokedAt === null);
      if (githubPin) await assertGitHubConfiguration(state,op.credentialId,credential.activeVersion,githubPin.configurationPin);
      if (op.state === "activated" && credential.activeVersion === op.ref.versionId) {
        requireMatch((binding.workspaceId !== null || op.verifiedProjection?.scope === "installation") &&
          op.targets && credentialStatus(asAuthority(binding,credential.revision,op.createdAt,op.command.expiresAt,op.targets),
          policy,false,this.clock.now().getTime()) === "active");
        return;
      }
      requireMatch(op.state === "verified" && op.targets && op.verifiedProjection?.workspaceId === actor.workspaceId &&
        op.verifiedProjection.digest === projection && (binding.workspaceId === null ?
          op.verifiedProjection.scope === "installation" : op.targets.every(t => targets.some(r => sameConnectorTarget(t,r)))) &&
        (!githubPin || op.verifiedProjection.workspaceAuthorityRevision === workspace.authorityRevision) &&
        op.authorityRevision === authorityRevision && op.dependencyRevision === workspace.dependencyRevision &&
        op.command.expectedRevision === credential.revision);
      if (binding.workspaceId === null && credential.activeVersion) {
        const active = await state.one("connector_credential_versions",{ ...key,"ref.versionId": credential.activeVersion });
        const previous = active && await this.operation(state,binding,active.operationId);
        requireMatch(previous?.state === "activated" && previous.targets && previous.targets.every(t => op.targets!.some(r => sameConnectorTarget(t,r))));
      }
      const version = await state.one("connector_credential_versions",{ ...key,"ref.versionId": op.ref.versionId,operationId });
      requireMatch(version && fingerprint(version.ref) === fingerprint(op.ref));
      const now = this.clock.now().getTime();
      requireMatch(credentialStatus(asAuthority(binding,credential.revision+1,version.createdAt,version.expiresAt,op.targets),policy,false,now) === "active");
      const result = await tx.collection("connector_credentials").updateOne({ ...key,revision: credential.revision,revokedAt: null },
        { $inc: { revision: 1 },$set: { activeVersion: op.ref.versionId } });
      requireMatch(result.modifiedCount);
      await this.update(tx,op,{ state: "activated" });
      await advanceWorkspaceRevision(tx,workspace,"dependencyRevision",workspace.dependencyRevision);
      await this.audit(tx,actor,key.credentialId,credential.activeVersion ? "rotated" : "activated",operationId);
      requireMatch(credentialStatus(asAuthority(binding,credential.revision+1,version.createdAt,version.expiresAt,op.targets),policy,false,
        this.clock.now().getTime()) === "active");
    },undefined,budget);
  }
  revoke(who: Attribution,input: CredentialBinding,expectedRevision: number,requestId: string,existing?: TransactionContext) {
    parse(internalId,requestId);
    return this.transaction(who,input,"recover",async ({ tx,actor,key,credential,workspace }) => {
      requireMatch(credential && credential.revision === expectedRevision && credential.revokedAt === null);
      requireMatch((await tx.collection("connector_credentials").updateOne({ ...key,revision: expectedRevision,revokedAt: null },
        { $inc: { revision: 1 },$set: { activeVersion: null,revokedAt: this.clock.now().getTime(),cleanup: "due" } })).modifiedCount);
      await advanceWorkspaceRevision(tx,workspace,"dependencyRevision",workspace.dependencyRevision);
      await this.audit(tx,actor,key.credentialId,"revoked",requestId);
    },existing);
  }
  async delegate(who: Attribution,input: CredentialBinding,grantInput: z.input<typeof CreateConnectorGrantInput>) {
    const grant = parse(CreateConnectorGrantInput,grantInput);
    return this.transaction(who,input,"manage",async ({ tx,state,actor,binding,credential,key,policy,targets,workspace }) => {
      requireMatch(binding.ownerId === actor.principalId && grant.principalId !== actor.principalId &&
        grant.authorisation.kind === "delegation" && !grant.authorisation.purposes.includes("background") &&
        credential?.activeVersion && credential.revokedAt === null && grant.expectedCredentialVersion === credential.revision &&
        grant.expectedRevision === workspace.dependencyRevision);
      const now = this.clock.now().getTime();
      const member = await state.one("iam_memberships",{ workspaceId: actor.workspaceId,userId: grant.principalId,status: "active" });
      const user = await state.one("iam_accounts",{ id: grant.principalId,status: "active",mustChangePassword: false });
      const version = await state.one("connector_credential_versions",{ ...key,"ref.versionId": credential.activeVersion });
      requireMatch(user && member && version && grant.expiresAt > now &&
        grant.expiresAt - now <= (policy.restrictions ?? defaultConnectorRestrictions).maxGrantLifetimeMs &&
        grant.expiresAt <= Math.min(version.expiresAt ?? Infinity,version.createdAt+(policy.restrictions ?? defaultConnectorRestrictions).maxPersonalLifetimeMs));
      const op = await this.operation(state,binding,version.operationId);
      requireMatch(targets.some(t => sameConnectorTarget(t,grant.target)) && op.targets?.some(t => sameConnectorTarget(t,grant.target)));
      const id = this.ids.next("credential-grant");
      await state.insert("connector_credential_grants",{ ...key,id,schemaVersion: 1,workspaceId: actor.workspaceId,
        connectorId: binding.connectorId,provider: binding.provider,ownerId: binding.ownerId,credentialVersion: credential.revision,
        principalId: grant.principalId,target: grant.target,authorisation: grant.authorisation,expiresAt: grant.expiresAt,
        createdAt: now,revision: 1,revokedAt: null });
      await advanceWorkspaceRevision(tx,workspace,"dependencyRevision",workspace.dependencyRevision);
      await this.audit(tx,actor,key.credentialId,"delegated",id);
      return id;
    });
  }
  revokeDelegation(who: Attribution,input: CredentialBinding,id: string) {
    parse(internalId,id);
    return this.transaction(who,input,"recover",async ({ tx,actor,key,workspace }) => {
      requireMatch((await tx.collection("connector_credential_grants").updateOne({ ...key,workspaceId: actor.workspaceId,id,revokedAt: null },
        { $inc: { revision: 1 },$set: { revokedAt: this.clock.now().getTime() } })).modifiedCount);
      await advanceWorkspaceRevision(tx,workspace,"dependencyRevision",workspace.dependencyRevision);
      await this.audit(tx,actor,key.credentialId,"delegation-revoked",id);
    });
  }
  private async status(state: IamState,credential: Credential,policy: OrganisationConnectorPolicy) {
      const selected = credential.activeVersion === null ? null : await state.one("connector_credential_versions",{
        credentialId: credential.credentialId,"ref.versionId": credential.activeVersion });
      const activated = selected && await this.operation(state,credential.binding,selected.operationId);
      return credential.revokedAt !== null ? "revoked" : selected && activated?.targets ?
        credentialStatus(asAuthority(credential.binding,credential.revision,selected.createdAt,selected.expiresAt,activated.targets),
          policy,false,this.clock.now().getTime()) : "pending";
  }
  /** Readiness must be available before the first credential has been submitted. */
  authorizeAdministration(who: Attribution,input: CredentialBinding) {
    return this.transaction(who,input,"manage",async () => undefined);
  }
  metrics(who: Attribution,input: CredentialBinding) {
    return this.transaction(who,input,"recover",async ({ state,key,credential,policy }) => {
      if (!credential) fail("not_found");
      const rows = await state.bounded("connector_credential_operations",key,256);
      const status = await this.status(state,credential,policy);
      const pending = rows.filter(op => ["admitted","unknown","stored","verified"].includes(op.state) &&
        credential.revokedAt === null && op.command.expectedRevision === credential.revision);
      const storage = rows.filter(op => op.state === "admitted" || op.state === "unknown");
      return { active: Number(status === "active"),expired: Number(status === "expired"),revoked: Number(status === "revoked"),
        pendingStorage: storage.length,pendingVerification: pending.filter(op => op.state === "stored").length,
        pendingRotations: pending.filter(op => op.command.expectedRevision > 0).length,
        recoveryBacklog: storage.length,failedOperations: rows.filter(op => op.state === "failed").length,
        oldestPendingAgeMs: pending.length ? Math.max(0,this.clock.now().getTime()-Math.min(...pending.map(op => op.createdAt))) : null };
    });
  }
  inspect(who: Attribution,input: CredentialBinding,id: string) {
    return this.transaction(who,input,"recover",async ({ state,binding,credential,policy }) => {
      const op = await this.operation(state,binding,id);
      requireMatch(credential);
      const installed = await state.one("connector_credential_versions",{ credentialId: credential.credentialId,"ref.versionId": op.ref.versionId });
      const relationship = op.ref.versionId === credential.activeVersion ? "active" : op.state === "activated" ? "historical" :
        installed && (op.state === "orphan" || credential.revokedAt !== null || credential.revision !== op.command.expectedRevision) ? "confirmed-orphan" :
        ["unknown","failed"].includes(op.state) ? "unknown" : "pending";
      const status = await this.status(state,credential,policy);
      return { credentialId: credential.credentialId,revision: credential.revision,provider: binding.provider,storageProvider: this.storageProvider,relationship,status,
        authentication: binding.authentication,active: status === "active",revokedAt: credential.revokedAt,
        cleanup: credential.cleanup,state: op.state,operationId: op.operationId,expiresAt: op.command.expiresAt,
        originalActor: op.original.principalId,recoveryActor: op.recoveredBy?.principalId ?? null,failure: op.failure };
    });
  }
  async retireOrphan(who: Attribution,input: CredentialBinding,id: string,expectedRevision: number,retirement: SecretRetirement) {
    const actor = actorOf(who),binding = parse(credentialBinding,input),operationId = parse(internalId,id);
    const inspect = () => this.transaction(actor,binding,"recover",async ({ state,credential,key }) => {
      const op = await this.operation(state,binding,operationId);
      requireMatch(credential && credential.revision === expectedRevision && credential.activeVersion !== op.ref.versionId &&
        credential.initialOperation !== operationId && op.state !== "activated" &&
        (credential.revokedAt !== null || credential.revision !== op.command.expectedRevision) &&
        await state.one("connector_credential_versions",{ ...key,operationId,"ref.versionId": op.ref.versionId }));
      return op;
    });
    const op = await inspect();
    if (op.state === "retired-orphan") return;
    await retirement.retire(op.ref);
    await this.transaction(actor,binding,"recover",async ({ tx,state,credential,key }) => {
      const current = await this.operation(state,binding,operationId);
      requireMatch(credential && credential.activeVersion !== op.ref.versionId && current.state !== "activated" &&
        (credential.revokedAt !== null || credential.revision !== op.command.expectedRevision));
      if (current.state === "retired-orphan") return;
      await this.update(tx,current,{ state: "retired-orphan" });
      await this.audit(tx,actor,key.credentialId,"orphan-retired",operationId);
    });
  }
  /** Superseded GitHub versions keep their activation receipt for audit. */
  async retireGitHubVersion(who: Attribution,input: CredentialBinding,id: string,expectedRevision: number,retirement: SecretRetirement) {
    const actor = actorOf(who), binding = parse(credentialBinding,input), operationId = parse(internalId,id);
    const eligible = async ({ state,credential,key,githubEnrollment }: StorageContext & { githubEnrollment: string | undefined }) => {
      const op = await this.operation(state,binding,operationId);
      requireMatch(binding.provider === "github" && githubEnrollment && op.verifiedProjection?.github?.enrollment === githubEnrollment &&
        credential && credential.revision === expectedRevision && credential.activeVersion !== op.ref.versionId &&
        op.state === "activated" && await state.one("connector_credential_versions",{ ...key,operationId,"ref.versionId": op.ref.versionId }));
      return { op, initial: credential.initialOperation === operationId };
    };
    const { op,initial } = await this.transaction(actor,binding,"recover",eligible);
    if (op.ref.store === "secrets-manager" && initial) return "retained-until-cleanup" as const;
    if (op.githubRetiredAt !== undefined) return "retired" as const;
    await retirement.retire(op.ref);
    return this.transaction(actor,binding,"recover",async ctx => {
      const { op: current } = await eligible(ctx);
      if (current.githubRetiredAt === undefined) {
        await this.update(ctx.tx,current,{ githubRetiredAt: this.clock.now().getTime() });
        await this.audit(ctx.tx,ctx.actor,current.credentialId,"historical-version-retired",operationId);
      }
      return "retired" as const;
    });
  }
  async cleanup(who: Attribution,input: CredentialBinding,expectedRevision: number,retirement: SecretRetirement) {
    const actor = actorOf(who), binding = parse(credentialBinding,input);
    const ref = await this.transaction(actor,binding,"recover",async ({ state,key,credential }) => {
      requireMatch(credential && credential.revision === expectedRevision && credential.revokedAt !== null && !credential.activeVersion);
      if (credential.cleanup === "scheduled") return null;
      const pending = await state.tx.collection("connector_credential_operations").findOne({ ...key,state: { $in: ["admitted","unknown"] } });
      requireMatch(!pending);
      const first = await this.operation(state,binding,credential.initialOperation);
      requireMatch(await state.one("connector_credential_versions",{ ...key,"ref.versionId": first.ref.versionId }));
      return first.ref;
    });
    if (!ref) return;
    if (ref.store === "mongodb") {
      // Revocation is terminal. Enumerate stable installed versions in bounded exact-version order.
      let after = "";
      for (;;) {
        const next = await this.transaction(actor,binding,"recover",async ({ tx,credential,key,state }) => {
          requireMatch(credential && credential.revokedAt !== null && !credential.activeVersion && credential.revision === expectedRevision);
          requireMatch(!await tx.collection("connector_credential_operations").findOne({ ...key,state: { $in: ["admitted","unknown"] } }));
          const [doc] = await tx.collection("connector_credential_versions").page({ ...key,"ref.versionId": { $gt: after } },
            { "ref.versionId": 1 },1,"exact_version");
          if (!doc) return null;
          const row = decode("connector_credential_versions",doc), op = await this.operation(state,binding,row.operationId);
          requireMatch(fingerprint(op.ref) === fingerprint(row.ref));
          return row.ref;
        });
        if (!next) break;
        await retirement.scheduleDeletion(next);
        after = next.versionId;
      }
    } else await retirement.scheduleDeletion(ref);
    await this.transaction(actor,binding,"recover",ctx => this.completeCleanup(ctx,expectedRevision));
  }
  private async completeCleanup({ tx,key,credential,actor }: StorageContext,expectedRevision: number,organisationScoped = false) {
    requireMatch(credential && credential.revokedAt !== null && credential.revision === expectedRevision);
    if (credential.cleanup === "scheduled") return;
    requireMatch((await tx.collection("connector_credentials").updateOne({ ...key,revision: expectedRevision,cleanup: "due" },
      { $set: { cleanup: "scheduled" }, ...(credential.atlassianRetirement && { $unset: { atlassianRetirement: "" } }) })).modifiedCount);
    await this.audit(tx,actor,key.credentialId,"cleanup-scheduled",credential.initialOperation,organisationScoped);
  }
  /** The trusted action/ingestion adapter derives the binding, use and verified grants from its issue context. */
  async activeGitHub(who: Attribution,connectorId: string,repositoryId: number,configurationPin: string,tx: TransactionContext) {
    const actor = actorOf(who),state = new IamState(tx,actor.organisationId);
    const mode = await state.one("workspace_modes",{ workspaceId: actor.workspaceId,status: "active" });
    const connector = mode && await state.one("connector_activations",{ workspaceId: actor.workspaceId,id: connectorId,mode: mode.mode,status: "active" });
    const row = connector && await state.one("connector_credentials",{ "binding.workspaceId": mode!.mode === "managed" ? null : actor.workspaceId,
      "binding.connectorId": connectorId,"binding.originId": connector.originId,"binding.provider": "github",revokedAt: null });
    if (!row) fail("not_found");
    const active = await this.active(actor,row.binding,{ providerResourceId: String(repositoryId),region: null,capability: "read",
      credentialVersion: row.revision,purpose: "interactive" },tx);
    if (!active.github || active.github.configurationPin !== configurationPin) fail("not_found");
    return { ...active,github: active.github };
  }

  active(who: Attribution,input: CredentialBinding,requested: ConnectorUse,existing?: TransactionContext,
    related: readonly ConnectorUse[] = []) {
    return this.selectActive(who,input,requested,existing,related);
  }

  /** Review and admission receive only an authority digest and an expiry, never a secret reference. */
  async inspectTaskCredential(tx: TransactionContext, who: Attribution, triggerId: string, requestedExpiry?: number) {
    const actor = actorOf(who);
    const { row, credential, bindings, consent } = await this.taskCredential(tx,actor,triggerId,requestedExpiry,true);
    const selected = await this.taskSelection(tx,actor,row,credential,bindings,consent,requestedExpiry);
    const digest = this.taskCredentialDigest(selected,bindings);
    if (requestedExpiry === undefined && digest !== consent?.connectorAuthority) fail("not_found");
    return { digest, validUntil: selected.validUntil };
  }

  /** Only the fenced invocation store calls this. Scope is derived again from the persisted execution and task. */
  async activeTask(tx: TransactionContext, who: Attribution, execution: ExecutionRecord, connectorId: string,
    targets: readonly ConnectorTarget[], revision: number, disclosure = false) {
    const actor = actorOf(who), origin = execution.trigger, background = execution.background;
    if (!origin || !background || execution.principalId !== actor.principalId || !targets.length ||
        actor.sessionId !== background.principalId && !disclosure) fail("not_found");
    const owner = { ...actor,sessionId: background.principalId };
    const { row, credential, bindings, consent } = await this.taskCredential(tx,owner,origin.triggerId,undefined,disclosure);
    const stored = await new IamState(tx,actor.organisationId).one("exec_records",{ workspaceId: actor.workspaceId,
      executionId: execution.id,simulationGeneration: execution.simulationGeneration,principalId: actor.principalId,sessionId: owner.sessionId });
    if (!stored || fingerprint(stored.value.background) !== fingerprint(background) ||
      (!disclosure && (stored.value.status !== "running" || stored.value.cancellationRequestedAt))) fail("not_found");
    const d = row.definition;
    const occurrence = row.occurrences.find(item => item.id === origin.occurrenceId);
    if (!consent || d.generation !== execution.simulationGeneration || d.version !== origin.version ||
      row.task?.id !== background.taskId || background.principalId !== consent.principalId || background.consentRevision !== consent.revision ||
      background.taskVersionId !== consent.taskVersionId || background.taskRunId !== taskOccurrenceRunId(origin.occurrenceId) ||
      occurrence?.status !== "dispatched" || occurrence.executionId !== execution.id || occurrence.version !== d.version ||
      row.task.cancelling.includes(execution.id) || credential.revision !== revision || credential.binding.connectorId !== connectorId) fail("not_found");
    const version = row.versions[d.version - 1]!;
    if (fingerprint(version.composition) !== fingerprint(execution.compositionSnapshot)) fail("not_found");
    const selected = await this.taskSelection(tx,owner,row,credential,bindings,consent);
    if (this.taskCredentialDigest(selected,bindings) !== consent.connectorAuthority) fail("not_found");
    const requested = targets.map(target => bindings.find(pin => sameConnectorTarget(target,pin)));
    const [first,...related] = requested;
    if (!first || related.some(pin => !pin)) fail("not_found");
    // Keep the existing invocation pin bound to its first target and all preflight targets.
    return this.taskSelection(tx,owner,row,credential,[first,...related.filter((pin): pin is TriggerConsent => !!pin)],consent);
  }

  private async taskCredential(tx: TransactionContext, actor: Attribution, triggerId: string, requestedExpiry?: number,
    allowSettled = false) {
    if (this.runtime.environment === "production") fail("not_found");
    const row = await MongoTriggers.read(tx,actor,triggerId,true);
    if (!row?.task || row.definition.ownerId !== actor.principalId) fail("not_found");
    const d = row.definition, consent = row.task.backgroundConsent;
    const version = row.versions[d.version - 1]!, composition = version.composition, binding = composition.connectorBindings[0];
    const state = new IamState(tx,actor.organisationId), org = await state.organisation();
    const policy = org?.connectorPolicy.restrictions ?? defaultConnectorRestrictions;
    const now = this.clock.now().getTime(), expiry = requestedExpiry ?? (consent && Date.parse(consent.expiresAt));
    if (!org || !policy.allowBackground || !expiry || !Number.isSafeInteger(expiry) || expiry <= now ||
      expiry - (requestedExpiry === undefined ? Date.parse(consent!.issuedAt) : now) > policy.maxGrantLifetimeMs ||
      requestedExpiry === undefined && (!consent || consent.revokedAt || Date.parse(consent.issuedAt) > now ||
        consent.taskVersionId !== taskVersionId(row.task.id,d.version) || d.status !== "active" && !(allowSettled && d.status === "completed"))) fail("not_found");
    if (requestedExpiry === undefined && (actor.sessionId !== consent!.principalId ||
      consent!.principalId !== "task-principal-" + fingerprint([consent!.reviewedDigest,consent!.revision]))) fail("not_found");
    if (binding?.mode !== "managed" || composition.connectorBindings.length !== 1 || !version.bindings.length ||
      version.bindings.some(pin => pin.connectorId !== binding.connectorId || pin.delegationId !== null ||
        !binding.resourceIds.includes(pin.providerResourceId) || !binding.requiredCapabilities.includes(pin.capability) ||
        !pin.region || !binding.regions?.some(region => region === pin.region))) fail("not_found");
    const activated = await state.one("connector_activations",{ workspaceId: d.workspaceId,id: binding.connectorId,status: "active",mode: "managed" });
    const credential = activated && await state.one("connector_credentials",{ "binding.connectorId": binding.connectorId,
      "binding.originId": activated.originId,"binding.workspaceId": null,"binding.ownerId": null,"binding.provider": "aws",
      "binding.authentication": "managed-role",revokedAt: null });
    if (!credential || !credential.activeVersion || version.bindings.some(pin => pin.credentialVersion !== credential.revision)) fail("not_found");
    return { row,credential,bindings: version.bindings,consent };
  }

  private taskSelection(tx: TransactionContext, actor: Attribution, row: TriggerState, credential: Credential,
    bindings: readonly TriggerConsent[], consent: TaskBackgroundConsent | undefined,
    requestedExpiry?: number) {
    const d = row.definition, version = row.versions[d.version - 1]!;
    const current = requestedExpiry === undefined ? consent : undefined;
    const expiry = requestedExpiry ?? Date.parse(current!.expiresAt);
    // The confirmed task is the managed credential's delegation. Project it into the canonical grant evaluator.
    const offers = bindings.map(pin => {
      const id = "task-credential-" + fingerprint([current?.principalId ?? d.id,pin]);
      const profile = { agentProfileId: version.input.agentProfileId,agentProfileVersionId: version.input.agentProfileVersionId,
        selectionRevision: version.input.selectionRevision };
      const target = { providerResourceId: pin.providerResourceId,region: pin.region,capability: pin.capability };
      const use: ConnectorUse = { ...target,...profile,consentId: id,purpose: "background",credentialVersion: pin.credentialVersion };
      const grant: ConnectorGrant = { organisationId: d.organisationId,workspaceId: d.workspaceId,principalId: d.ownerId,
        ownerId: d.ownerId,id,connectorId: pin.connectorId,provider: "aws",target,
        credentialVersion: pin.credentialVersion,authorisation: { ...profile,kind: "background-consent",delegationId: null },
        createdAt: current ? Date.parse(current.issuedAt) : this.clock.now().getTime(),expiresAt: expiry,revision: current?.revision ?? 1,revokedAt: null };
      return { use,grant };
    });
    const [first,...related] = offers;
    if (!first) fail("not_found");
    return this.selectActive(actor,credential.binding,first.use,tx,related.map(offer => offer.use),
      { grants: offers.map(offer => offer.grant),deadline: expiry,sessionBound: !current });
  }

  private taskCredentialDigest(selected: Awaited<ReturnType<MongoCredentialLifecycle["selectActive"]>>, bindings: readonly TriggerConsent[]) {
    const { reference,credential,aws,policy } = selected;
    if (!aws || reference.store !== storeFor(this.storageProvider)) fail("not_found");
    // Exclude the organisation revision itself. The execution host verifies scoped IAM continuity.
    const { authorityRevision: _authorityRevision,...providerPin } = aws;
    return fingerprint(["managed-task-credential-v1",reference,credential,providerPin,policy,bindings]);
  }

  private selectActive(who: Attribution,input: CredentialBinding,requested: ConnectorUse,existing?: TransactionContext,
    related: readonly ConnectorUse[] = [], task?: { grants: ConnectorGrant[]; deadline: number; sessionBound: boolean }) {
    const use = structuredClone(requested), additional = structuredClone(related);
    return this.transaction(who,input,"use",async ({ state,actor,binding,key,credential,targets,shareTargets,policy,validUntil,authorityRevision,workspace,projection,githubEnrollment }) => {
      if (!credential?.activeVersion || credential.revokedAt !== null || [use,...additional].some(target =>
        (target.purpose === "background") !== !!task || target.credentialVersion !== credential.revision)) fail("not_found");
      const version = await state.one("connector_credential_versions",{ ...key,"ref.versionId": credential.activeVersion });
      if (!version) fail("not_found");
      const op = await this.operation(state,binding,version.operationId);
      const github = op.verifiedProjection?.github;
      requireMatch(githubEnrollment === github?.enrollment);
      requireMatch(op.state === "activated" && op.githubRetiredAt === undefined && op.targets && fingerprint(op.ref) === fingerprint(version.ref) &&
        (!github || (op.command.expiresAt === version.expiresAt && op.createdAt === version.createdAt && op.original.principalId === version.createdBy)) &&
        (binding.workspaceId !== null || op.verifiedProjection?.scope === "installation"));
      const aws = await this.awsAuthority(state,binding,op,shareTargets);
      const eligible = op.targets.filter(t => targets.some(r => sameConnectorTarget(t,r)) && (!aws || includesAwsTargets(aws.targets,[t])));
      const authority = asAuthority(binding,credential.revision,version.createdAt,version.expiresAt,eligible);
      const matches = task ? [] : await state.tx.collection("connector_credential_grants").list({ ...key,workspaceId: actor.workspaceId,
        principalId: actor.principalId,credentialVersion: credential.revision,revokedAt: null },65);
      if (matches.length > 64) fail("not_found");
      const delegated = task?.grants ?? matches.map(row => decode("connector_credential_grants",row));
      let authorityUntil = Math.min(validUntil,task?.deadline ?? Infinity);
      for (const target of [use,...additional]) {
        const evidence = connectorAuthorityEvidence(authority,policy,actor.workspaceId,actor.principalId,target,delegated,this.clock.now().getTime());
        if (!evidence) fail("not_found");
        authorityUntil = Math.min(authorityUntil,evidence.deadline);
      }
      return { credential: authority,reference: version.ref,revision: credential.revision,use,grants: delegated,policy,originId: binding.originId,
        createdBy: version.createdBy,
        github: github && { ...github,proof: op.proof,authority: fingerprint([authorityRevision,workspace.authorityRevision,workspace.dependencyRevision,projection]) },
        validUntil: authorityUntil,
        ...(aws && { aws: { ...aws,originId: binding.originId,proof: op.proof,operationId: op.operationId,
           authorityRevision,workspaceAuthorityRevision: workspace.authorityRevision,dependencyRevision: workspace.dependencyRevision,projection } }) };
    },existing,undefined,task?.sessionBound === false ? task.deadline : undefined);
  }
}
