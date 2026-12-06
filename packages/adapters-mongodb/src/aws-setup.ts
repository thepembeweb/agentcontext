import { createHash, createHmac } from "node:crypto";
import { AwsVerificationEvidence, type AwsOnboardingEvidence, type AwsOnboardingAttempt, type AwsFinding, AwsSetupChange, AwsSetupCreate, AwsSetupListQuery, AwsSetupParameters, AwsSetupPrincipal, AwsSetupStatus, AwsWorkspaceEnrollment, AwsWorkspaceRestriction } from "@agentcontext/contracts";
import { resubmissionProof, SecretFailure, versionReference, type SecretInspector, type SecretReader, type SecretRetirement, type SecretWriter, type StorageProvider } from "@agentcontext/credential-management";
import { awsRoleArn, awsSetupConsoleUrl, awsSetupIdentity, awsSetupName, awsSetupPageSize, awsSetupRolePath, awsSetupScopeChanged, awsSetupTemplateVersion,
  normalizeAwsSetupSettings, permitsCredential, renderAwsSetupTemplate, type Organisation, type User } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import { AwsVerificationBudget, verificationWindowMS } from "./aws-verification-budget";
import { observationDigest, reconciledAwsEligibility, verifiedSetupTargets } from "./aws-setup-evidence";
import { awsSetupBinding } from "./aws-setup-schema";
import type { MongoInfrastructure } from "./connection";
import type { MongoCredentialLifecycle } from "./credential-lifecycle";
import { fail, PersistenceError } from "./errors";
import { IamState } from "./iam-state";
import { actorOf, advanceWorkspaceRevision, appendAudit } from "./records";
import { decode, fingerprint, parse, type Attribution, type Row } from "./schema";
import type { TransactionBudget,TransactionContext } from "./transaction";
import { awsEnrollmentApproval, awsEnrollmentDigest, currentAwsEnrollment, includesAwsTargets, projectedAwsTargets } from "./aws-runtime-record";

type Setup = Row<"aws_connector_setups">;
type Status = z.infer<typeof AwsSetupStatus>;
type Closable<T> = T & { close(): void };
interface Storage {
  provider: StorageProvider;
  writer(): Promise<Closable<SecretWriter>>;
  reader(): Promise<Closable<SecretReader>>;
  inspector(): Closable<SecretInspector>;
  retirement?(): Closable<SecretRetirement>;
}
export interface AwsOnboardingProvider {
  readonly workloadRoleId: string;
  verify(setup: Status, externalId: string, attemptId: string, current: () => Promise<void>, signal: AbortSignal): Promise<AwsOnboardingEvidence>;
}
interface Configuration {
  verifier?: AwsOnboardingProvider;
  trustedPrincipal: string;
  receiptKey: Uint8Array;
  randomNonce(): string;
  canManage(user: User, organisation: Organisation): boolean;
}

const ready = (data: Status) => data.progress === "template_ready" || data.progress === "awaiting_verification";

export async function fenceAwsSetupAuthority(tx: TransactionContext, actor: Attribution,clock: Clock,
  canManage: Configuration["canManage"], allowBlocked = false) {
  const state = new IamState(tx,actor.organisationId), now = clock.now();
  const session = await state.session({ id: actor.sessionId,userId: actor.principalId },now);
  const account = await state.account({ id: actor.principalId }), org = await state.organisation();
  if (!session || !account || !org || session.credentialVersion !== account.credential.credentialVersion ||
      !canManage(account.user,org) || (!allowBlocked && !permitsCredential(org.connectorPolicy,"aws","managed-role",false))) fail("not_found");
  const deadline = Date.parse(session.expiresAt);
  await state.fence(await state.revision());
  if (!(clock.now().getTime() < deadline)) fail("not_found");
  return deadline;
}

export class MongoAwsSetup {
  private readonly key: Uint8Array;
  private readonly principal: string;
  constructor(private readonly runtime: MongoInfrastructure, private readonly clock: Clock, private readonly ids: IdGenerator,
    private readonly lifecycle: MongoCredentialLifecycle, private readonly storage: Storage, private readonly config: Configuration) {
    if (config.receiptKey.byteLength !== 32) throw new SecretFailure("invalid-configuration");
    this.key = Uint8Array.from(config.receiptKey);
    this.principal = parse(AwsSetupPrincipal,config.trustedPrincipal);
  }

  private async run<T>(actor: Attribution, work: (state: IamState) => Promise<T>,allowBlocked = false,
    budget?: TransactionBudget, operation = "aws-setup") {
    let sessionExpiry = Infinity;
    const guard = budget && { signal: budget.signal,
      remainingMS: () => Math.min(budget.remainingMS(),sessionExpiry-this.clock.now().getTime()),
      onCommitDispatch: (operation: string) => budget.onCommitDispatch?.(operation) };
    const result = await this.runtime.transaction(operation,async tx => {
      const deadline = await fenceAwsSetupAuthority(tx,actor,this.clock,this.config.canManage,allowBlocked);
      sessionExpiry = deadline;
      const value = await work(new IamState(tx,actor.organisationId));
      return { deadline,value };
    },"snapshot",guard);
    if (!(this.clock.now().getTime() < result.deadline)) fail("not_found");
    return result.value;
  }

  private async audit(state: IamState, actor: Attribution, setup: Setup, action: string, previous?: Status) {
    await appendAudit(state.tx,{ id: this.ids.next("aws-setup-audit"), organisationId: actor.organisationId, workspaceId: null,
      actorId: actor.principalId, action: `aws-setup:${action}`, resourceType: "aws-setup", resourceId: setup.id,
      outcome: action === "storage-unavailable" ? "failure" : "success", requestId: setup.operationId,
      timestamp: this.clock.now().toISOString(), metadata: { setupRevision: setup.data.setupRevision,
        configurationRevision: setup.data.configurationRevision, connectorAccessRevision: setup.data.accessRevision,
        ...(previous && { previousRegions: previous.enabledRegions.join(","),
          previousStackRegion: previous.stackRegion, previousLogFunctions: previous.logFunctions.join(",") }) } });
  }

  private async fetch(state: IamState,id: string,expected?: number) {
    const row = await state.one("aws_connector_setups",{ id });
    if (!row) fail("not_found");
    if (expected !== undefined && row.data.setupRevision !== expected) fail("conflict");
    return row;
  }

  private async replace(state: IamState,previous: Setup, next: Setup) {
    const result = await state.tx.collection("aws_connector_setups").replaceOne({ organisationId: previous.organisationId,
      id: previous.id,"data.setupRevision": previous.data.setupRevision },decode("aws_connector_setups",next));
    if (!result.matchedCount) fail("conflict");
  }

  private pin(label: string, input: string) {
    return createHmac("sha256",this.key).update(JSON.stringify([label,input])).digest("hex");
  }

  async create(who: Attribution, raw: z.input<typeof AwsSetupCreate>,replaces?: string) {
    const actor = actorOf(who), input = parse(AwsSetupCreate,raw);
    const { operationId,accountId,partition,accessProfile } = input;
    const settings = normalizeAwsSetupSettings({ ...input,name: input.name ?? awsSetupName, logFunctions: input.logFunctions ?? [] });
    const predecessor = replaces === undefined ? undefined : parse(AwsSetupListQuery.shape.after.unwrap(),replaces);
    const commandHash = fingerprint([accountId,partition,accessProfile,settings,...(predecessor ? [predecessor] : [])]);
    const id = this.ids.next("aws-setup"), originId = this.ids.next("aws-installation"), nonce = this.config.randomNonce();
    const command = { connectorId: id,operationId: this.ids.next("aws-protected-storage"),expectedRevision: 0,expiresAt: null };
    const timestamp = this.clock.now().toISOString();
    const name = awsSetupIdentity(fingerprint([actor.organisationId,id,accountId,accessProfile]));
    const data: Status = { ...settings, id,accountId,partition,accessProfile,
      ownership: { type: "organisation",organisationId: actor.organisationId }, mode: "live",provider: "aws",authentication: "managed-role",
      expectedRoleName: name,expectedRolePath: awsSetupRolePath,expectedRoleArn: awsRoleArn(accountId,name),stackName: name,
      templateVersion: awsSetupTemplateVersion,profileVersion: 1,regionListVersion: 1, status: "pending_setup",progress: "preparing",
      setupRevision: 1,configurationRevision: 1,accessRevision: 1,stackRegionLocked: false,
      createdBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp,acknowledgedAt: null };
    const ref = versionReference({ organisationId: actor.organisationId,connectorId: id,originId,workspaceId: null,ownerId: null,
      provider: "aws", authentication: "managed-role" },command.operationId,this.storage.provider);
    const proposed: Setup = { schemaVersion: 1,organisationId: actor.organisationId,id,originId,operationId,commandHash,
      uniquenessKey: predecessor ? "replacement:"+predecessor : `${accountId}:${accessProfile}`,
      ...(predecessor && { replaces: predecessor }),nonce,keyConfirmation: this.pin("aws-setup-key-v1",id),
      creatorSessionId: actor.sessionId,trustedPrincipal: this.principal,issuedConfigurationRevision: null,ref,command,data };
    const admission = () => this.run(actor,async state => {
      const existing = await state.one("aws_connector_setups",{ operationId });
      if (existing) {
        if (existing.commandHash !== commandHash) fail("conflict");
        return existing;
      }
      const reservation = await state.one("aws_connector_setups",{ "data.accountId": accountId,"data.accessProfile": accessProfile,
        "data.status": "pending_setup",uniquenessKey: { $regex: "^replacement:" } });
      if (reservation) fail("conflict");
      if (predecessor) {
        const previous = await this.fetch(state,predecessor);
        const operation = await state.one("connector_credential_operations",{ credentialId: previous.ref.credentialId,
          operationId: previous.command.operationId });
        if (!operation?.awsEnrollment || previous.data.accountId !== accountId || previous.data.accessProfile !== accessProfile) fail("not_found");
      }
      await state.insert("aws_connector_setups",proposed);
      await this.audit(state,actor,proposed,"admitted");
      return proposed;
    });
    let setup: Setup;
    try { setup = await admission(); }
    catch (error) {
      if (!(error instanceof PersistenceError) || !["duplicate","unknown_outcome"].includes(error.code)) throw error;
      setup = await this.run(actor,async state => {
        const recovered = await state.one("aws_connector_setups",{ operationId });
        if (recovered?.commandHash !== commandHash) fail("conflict");
        return recovered;
      });
    }
    return setup.verificationKey ? this.inspect(actor,setup.id) : this.prepare(actor,setup);
  }

  private async prepare(actor: Attribution, setup: Setup) {
    if (setup.data.status === "disabled" || ready(setup.data)) return setup.data;
    let stored = false;
    try {
      if (setup.trustedPrincipal !== this.principal || setup.keyConfirmation !== this.pin("aws-setup-key-v1",setup.id) ||
          setup.ref.store !== versionReference(awsSetupBinding(setup),setup.command.operationId,this.storage.provider).store) {
        throw new SecretFailure("invalid-configuration");
      }
      const writer = await this.storage.writer();
      try {
        const inspector = this.storage.inspector();
        try {
          const externalId = this.externalId(setup);
          const status = await this.lifecycle.prepareAwsSetup(actor,setup,externalId,writer,inspector,
            tx => fenceAwsSetupAuthority(tx,actor,this.clock,this.config.canManage));
          stored = status === "stored";
        } finally { inspector.close(); }
      } finally { writer.close(); }
    } catch (error) {
      if (!(error instanceof SecretFailure || error instanceof PersistenceError)) throw error;
    }
    return this.run(actor,async state => {
      const current = await this.fetch(state,setup.id);
      if (current.data.setupRevision !== setup.data.setupRevision) return current.data;
      const progress = stored ? "template_ready" : "storage_unavailable";
      if (progress === current.data.progress) return current.data;
      const next = { ...current,data: this.advance(current.data,{ progress }) };
      await this.replace(state,current,next);
      await this.audit(state,actor,next,stored ? "template-ready" : "storage-unavailable");
      return next.data;
    });
  }

  private advance(data: Status, changes: Partial<Status>): Status {
    return parse(AwsSetupStatus,{ ...data,...changes,setupRevision: data.setupRevision+1,updatedAt: this.clock.now().toISOString() });
  }

  inspect(who: Attribution,id: string, budget?: TransactionBudget) {
    const actor = actorOf(who);
    return this.run(actor,async state => {
      const row = await this.fetch(state,id);
      await this.audit(state,actor,row,"reopened");
      return this.view(state,row);
    },true,budget);
  }

  list(who: Attribution, raw: z.input<typeof AwsSetupListQuery>) {
    const actor = actorOf(who), query = parse(AwsSetupListQuery,raw);
    return this.run(actor,async state => {
      const rows = await state.tx.collection("aws_connector_setups").page({ organisationId: actor.organisationId,
        ...(query.after && { id: { $gt: query.after } }) },{ id: 1 },awsSetupPageSize+1,"aws_setup_identity");
      const items: Status[] = [];
      for (const row of rows.slice(0,awsSetupPageSize)) items.push(await this.view(state,decode("aws_connector_setups",row)));
      return { mode: "live" as const,items,next: rows.length > awsSetupPageSize ? items.at(-1)!.id : null };
    },true);
  }

  async change(who: Attribution,id: string,raw: z.input<typeof AwsSetupChange>, cancellation?: AbortSignal): Promise<Status> {
    const actor = actorOf(who), command = parse(AwsSetupChange,raw);
    if (command.operation === "verify") {
      const budget = new AwsVerificationBudget(this.clock,verificationWindowMS,cancellation);
      try { return await this.verify(actor,id,command.expectedRevision,command.operationId,budget); }
      finally { budget.close(); }
    }
    const setup = await this.run(actor,async state => {
      const current = await this.fetch(state,id,command.expectedRevision), data = current.data;
      if (data.status !== "pending_setup") fail("not_found");
      const enrolled = await state.one("connector_credential_operations",{ credentialId: current.ref.credentialId,operationId: current.command.operationId });
      if (enrolled?.awsEnrollment && command.operation !== "disable") fail("conflict");
      if (command.operation === "resume") {
        await this.audit(state,actor,current,"recovery-requested");
        return current;
      }
      let changes: Partial<Status>;
      if (command.operation === "configure") {
        const settings = normalizeAwsSetupSettings(command.settings);
        if (current.issuedConfigurationRevision !== null && settings.stackRegion !== data.stackRegion) fail("conflict");
        const changedScope = awsSetupScopeChanged(data,settings);
        changes = { ...settings,...(changedScope && { configurationRevision: data.configurationRevision+1,accessRevision: data.accessRevision+1,
          acknowledgedAt: null,progress: ready(data) ? "template_ready" : data.progress }) };
      } else if (command.operation === "acknowledge") {
        if (data.progress !== "template_ready" || current.issuedConfigurationRevision !== data.configurationRevision) fail("conflict");
        changes = { progress: "awaiting_verification",acknowledgedAt: this.clock.now().toISOString() };
      } else {
        changes = { status: "disabled",progress: "disabled",accessRevision: data.accessRevision+1,acknowledgedAt: null };
        if (enrolled?.awsEnrollment) {
          const credential = await state.one("connector_credentials",{ credentialId: current.ref.credentialId });
          if (credential?.revokedAt == null) fail("conflict");
        }
        await state.tx.collection("connector_credentials").updateOne({ organisationId: actor.organisationId,
          credentialId: current.ref.credentialId,initialOperation: current.command.operationId,revision: 0,activeVersion: null,revokedAt: null },
          { $inc: { revision: 1 },$set: { revokedAt: this.clock.now().getTime(),cleanup: "due" } });
      }
      const next = { ...current,data: this.advance(data,changes),
        ...(command.operation === "disable" && { uniquenessKey: `disabled:${id}` }) };
      if (current.verificationKey) {
        await this.interrupt(state,current,actor);
        if (next.data.accessRevision !== data.accessRevision) await this.clearEligibility(state,current);
      }
      await this.replace(state,current,next);
      await this.audit(state,actor,next,command.operation,command.operation === "configure" ? data : undefined);
      return next;
    },command.operation === "disable");
    if (setup.verificationKey) return this.inspect(actor,id);
    return command.operation === "resume" ? this.prepare(actor,setup) : setup.data;
  }

  private externalId(setup: Setup) {
    return this.pin("aws-external-id-v1",JSON.stringify([setup.nonce,setup.ref.versionId]));
  }

  private async pendingCredential(state: IamState, setup: Setup) {
    const operation = await this.lifecycle.pendingAwsOperation(state,setup);
    if (setup.keyConfirmation !== this.pin("aws-setup-key-v1",setup.id) ||
        resubmissionProof(this.key,setup.ref,{ authentication: "managed-role",externalId: this.externalId(setup) }) !== operation.proof) fail("not_found");
    return operation;
  }

  private async eligible(state: IamState,id: string,expected: number) {
    const setup = await this.fetch(state,id,expected);
    if (!ready(setup.data) || setup.trustedPrincipal !== this.principal ||
        setup.data.expectedRoleName !== awsSetupIdentity(fingerprint([setup.organisationId,setup.id,setup.data.accountId,setup.data.accessProfile]))) fail("not_found");
    await this.pendingCredential(state,setup);
    return setup;
  }

  private async receipt(state: IamState, setup: Setup) {
    if (!setup.verificationKey) return null;
    const receipt = await state.one("iam_receipts",setup.verificationKey);
    if (!receipt?.awsVerification || receipt.resourceId !== setup.id || receipt.awsVerification.originId !== setup.originId ||
        fingerprint(receipt.awsVerification.ref) !== fingerprint(setup.ref) ||
        receipt.fingerprint !== fingerprint(["managed-aws-verification",setup.id,receipt.awsVerification.attempt.setupRevision]) ||
        receipt.timestamp !== receipt.awsVerification.attempt.startedAt || receipt.awsVerification.attempt.setupRevision >= setup.data.setupRevision) fail("invalid_record");
    return receipt;
  }

  private observationProof(setup: Setup, attempt: AwsOnboardingAttempt, workloadRoleId: string,
    evidence: AwsOnboardingEvidence, acknowledgedAt: number, confirmationAdmittedAt?: number) {
    const observation = [setup.organisationId,setup.id,setup.originId,setup.ref,setup.command,setup.trustedPrincipal,
      workloadRoleId,setup.data.expectedRoleArn,setup.verificationKey,attempt.id,attempt.setupRevision,
      attempt.startedAt,attempt.deadline,attempt.completedAt];
    const revisions = [attempt.configurationRevision,attempt.accessRevision,attempt.authorityRevision,observationDigest(evidence)];
    return confirmationAdmittedAt === undefined
      ? this.pin("aws-setup-observation-v1",fingerprint([...observation,acknowledgedAt,...revisions]))
      : this.pin("aws-setup-observation-v2",fingerprint([...observation,acknowledgedAt,confirmationAdmittedAt,...revisions]));
  }

  private async verificationState(state: IamState, setup: Setup) {
    const receipt = await this.receipt(state,setup);
    if (!receipt?.awsVerification) return null;
    const { attempt } = receipt.awsVerification;
    const org = await state.organisation();
    const current = !!org && permitsCredential(org.connectorPolicy,"aws","managed-role",false) &&
      setup.data.status === "pending_setup" && setup.data.progress === "awaiting_verification" &&
      setup.issuedConfigurationRevision === attempt.configurationRevision && setup.trustedPrincipal === this.principal &&
      receipt.awsVerification.trustedPrincipal === this.principal &&
      setup.data.expectedRoleName === awsSetupIdentity(fingerprint([setup.organisationId,setup.id,setup.data.accountId,setup.data.accessProfile])) &&
      setup.data.expectedRoleArn === awsRoleArn(setup.data.accountId,setup.data.expectedRoleName) &&
      receipt.awsVerification.workloadRoleId === this.config.verifier?.workloadRoleId &&
      receipt.awsVerification.expectedRoleArn === setup.data.expectedRoleArn &&
      fingerprint(receipt.awsVerification.enabledRegions) === fingerprint(setup.data.enabledRegions) &&
      fingerprint(receipt.awsVerification.logFunctions) === fingerprint(setup.data.logFunctions) &&
      attempt.authorityRevision === await state.revision() && attempt.configurationRevision === setup.data.configurationRevision &&
      attempt.accessRevision === setup.data.accessRevision && attempt.credentialVersion === setup.ref.versionId;
    let credentialCurrent = false;
    let eligibility: ReturnType<typeof reconciledAwsEligibility> = null;
    if (current) {
      try {
        const op = await this.pendingCredential(state,setup);
        credentialCurrent = !op.setupVerification || attempt.state === "verified";
        const acknowledgedAt = op.setupVerification?.acknowledgedAt;
        const confirmationAdmittedAt = op.setupVerification?.confirmationAdmittedAt;
        const proof = attempt.evidence && acknowledgedAt !== undefined
          ? this.observationProof(setup,attempt,receipt.awsVerification.workloadRoleId,attempt.evidence,acknowledgedAt,confirmationAdmittedAt) : null;
        eligibility = reconciledAwsEligibility(setup.data,attempt,op,proof);
      } catch (error) { if (!(error instanceof PersistenceError) || error.code !== "not_found") throw error; }
    }
    const expired = attempt.state === "running" && Date.parse(attempt.deadline) <= this.clock.now().getTime();
    const stale = !current || !credentialCurrent || expired || attempt.state === "stale" || (attempt.state === "verified" && !eligibility);
    const identity = eligibility ? attempt.evidence?.identity : null;
    const verified = eligibility && identity ? { ...eligibility,customerRoleId: identity.roleId,
      workloadRoleId: receipt.awsVerification.workloadRoleId } : null;
    return { eligibility: verified,verification: { ...attempt,...(stale && { state: "stale" as const,evidence: null }),
      requiresReverification: stale,activationEligible: eligibility !== null } };
  }

  private async view(state: IamState, setup: Setup): Promise<Status> {
    const operation = await state.one("connector_credential_operations",{ credentialId: setup.ref.credentialId,operationId: setup.command.operationId });
    if (operation?.awsEnrollment) {
      const credential = await state.one("connector_credentials",{ credentialId: setup.ref.credentialId });
      const runtimeStatus = credential?.revokedAt != null ? "revoked" : setup.data.status === "disabled" ? "unavailable" :
        credential?.activeVersion === setup.ref.versionId && operation.state === "activated" ? "active" :
          credential?.activeVersion === null && ["stored","verified"].includes(operation.state) ? "enrolled" : "unavailable";
      return { ...setup.data,runtimeStatus };
    }
    const result = await this.verificationState(state,setup);
    return result ? { ...setup.data,verification: result.verification } : setup.data;
  }

  /** Current organisation-scoped observations only. Consumers must separately authorise the action they intend to take. */
  resolveEligibility(who: Attribution, id: string) {
    return this.run(actorOf(who),state => this.resolveEligibilityIn(state,id));
  }

  private async resolveEligibilityIn(state: IamState,id: string) {
    const row = await this.fetch(state,id);
    return (await this.verificationState(state,row))?.eligibility ?? null;
  }

  /** Organisation authority, pending eligibility and both workspace records share one commit. */
  async enrollWorkspace(who: Attribution,id: string,raw: z.input<typeof AwsWorkspaceEnrollment>) {
    const actor = actorOf(who), input = parse(AwsWorkspaceEnrollment,raw);
    const auditId = this.ids.next("aws-workspace-enrollment");
    const commit = (recover: boolean) => this.run(actor,async state => {
      const setup = await this.fetch(state,id,input.expectedRevision);
      const ws = await state.one("workspace_modes",{ workspaceId: input.workspaceId,status: "active",mode: "managed" });
      if (!ws || !await state.workspace(ws.workspaceId)) fail("not_found");
      const key = { credentialId: setup.ref.credentialId }, tenant = { workspaceId: ws.workspaceId,organisationId: ws.organisationId };
      const op = await state.one("connector_credential_operations",{ ...key,operationId: setup.command.operationId });
      const credential = await state.one("connector_credentials",key);
      if (!op || credential?.revokedAt !== null || fingerprint(credential.binding) !== fingerprint(awsSetupBinding(setup))) fail("not_found");
      const projection = await state.one("connector_activations",{ workspaceId: ws.workspaceId,id });
      const share = await state.one("connector_shares",{ workspaceId: ws.workspaceId,connectorId: id });
      const targets = this.enrollmentTargets(input.resources);
      const desired = input.desiredResources && this.enrollmentTargets(input.desiredResources);
      if (setup.replaces) {
        const previous = await this.fetch(state,setup.replaces);
        const previousCredential = await state.one("connector_credentials",{ credentialId: previous.ref.credentialId });
        const priorShare = await state.one("connector_shares",{ workspaceId: ws.workspaceId,connectorId: previous.id,status: "active" });
        if (previous.data.status !== "disabled" || previousCredential?.revokedAt == null ||
          !priorShare?.targets || !includesAwsTargets(priorShare.targets,targets)) fail("not_found");
      }
      if (op.awsEnrollment) {
        const current = currentAwsEnrollment(this.key,setup,op);
        if (current.workloadPrincipal !== this.principal || current.workloadRoleId !== this.config.verifier?.workloadRoleId ||
          !includesAwsTargets(current.targets,targets) || desired &&
          (!includesAwsTargets(current.targets,desired) || !includesAwsTargets(desired,current.targets))) fail("not_found");
        if (projection || share) {
          if (projection?.originId !== setup.originId || projection.status !== "active" || projection.mode !== "managed" ||
            share?.status !== "active" || !share.targets || !includesAwsTargets(share.targets,targets) ||
            !includesAwsTargets(targets,share.targets)) fail("conflict");
          const projected = projectedAwsTargets(projection);
          if (!includesAwsTargets(projected,targets) || !includesAwsTargets(targets,projected)) fail("conflict");
          return { connectorId: id,workspaceId: ws.workspaceId,shareRevision: share.revision };
        }
        if (recover || credential.activeVersion !== setup.ref.versionId ||
          op.state !== "activated" || !op.targets || !includesAwsTargets(op.targets,targets)) fail("conflict");
      } else {
        if (recover || share || projection) fail("conflict");
        const eligibility = await this.resolveEligibilityIn(state,id);
        if (!eligibility || eligibility.credentialVersion !== setup.ref.versionId) fail("not_found");
        const coverage = desired ?? eligibility.targets;
        if (!includesAwsTargets(eligibility.targets,coverage) || !includesAwsTargets(coverage,targets)) fail("not_found");
        if (setup.replaces) {
          const previous = await this.fetch(state,setup.replaces);
          const previousOperation = await state.one("connector_credential_operations",{ credentialId: previous.ref.credentialId,
            operationId: previous.command.operationId });
          if (!previousOperation?.awsEnrollment || !includesAwsTargets(previousOperation.awsEnrollment.desired,coverage)) fail("not_found");
          await this.replace(state,setup,{ ...setup,uniquenessKey: `${setup.data.accountId}:${setup.data.accessProfile}` });
        }
        const enrollment = { workspaceId: ws.workspaceId,attemptId: eligibility.attemptId,
          configurationRevision: eligibility.configurationRevision,accessRevision: eligibility.accessRevision,
          workloadRoleId: eligibility.workloadRoleId,customerRoleId: eligibility.customerRoleId,workloadPrincipal: this.principal,desired: coverage };
        const candidate = { ...op,awsEnrollment: { ...enrollment,approval: awsEnrollmentApproval(this.key,setup,op,enrollment) } };
        const result = await state.tx.collection("connector_credential_operations").replaceOne({
          ...key,organisationId: setup.organisationId,operationId: op.operationId,state: "stored",awsEnrollment: { $exists: false }
        },decode("connector_credential_operations",candidate));
        if (!result.matchedCount) fail("conflict");
      }
      const shareId = "aws-share-"+fingerprint([id,ws.workspaceId]);
      await state.insert("connector_activations",{ ...tenant,schemaVersion: 1,id,originId: setup.originId,revision: 1,
        mode: "managed",status: "active",resources: input.resources.map(row => ({ member: { connectorId: id,
          provider: "aws",kind: "lambda-function",providerResourceId: row.providerResourceId,region: row.region },capabilities: row.capabilities })) });
      await state.insert("connector_shares",{ ...tenant,schemaVersion: 1,id: shareId,connectorId: id,status: "active",revision: 1,targets });
      await this.auditScope(state,actor,ws,id,auditId,"aws-setup:workspace-enrolled");
      return { connectorId: id,workspaceId: ws.workspaceId,shareRevision: 1 };
    },false,undefined,"aws-workspace-enrollment");
    try { return await commit(false); }
    catch (error) {
      if (!(error instanceof PersistenceError) || !["unknown_outcome","duplicate"].includes(error.code)) throw error;
      // Recover only a matching committed projection and share. Never start a new write on an ambiguous outcome.
      try { return await commit(true); }
      catch { throw error; }
    }
  }

  private enrollmentTargets(resources: z.output<typeof AwsWorkspaceEnrollment>["resources"]) {
    return [...resources].sort((a,b) => a.providerResourceId.localeCompare(b.providerResourceId))
      .flatMap(row => [...row.capabilities].sort().map(capability => ({ providerResourceId: row.providerResourceId,region: row.region,capability })));
  }

  private async auditScope(state: IamState,actor: Attribution,workspace: Row<"workspace_modes">,id: string,auditId: string,action: string) {
    await advanceWorkspaceRevision(state.tx,workspace,"dependencyRevision",workspace.dependencyRevision);
    const event = { id: auditId,organisationId: actor.organisationId,workspaceId: workspace.workspaceId,
      actorId: actor.principalId,requestId: auditId,resourceType: "connector",resourceId: id,action,
      outcome: "success" as const,timestamp: this.clock.now().toISOString(),metadata: {} };
    await appendAudit(state.tx,event);
    await state.change(event);
  }

  restrictWorkspace(who: Attribution,id: string,raw: z.input<typeof AwsWorkspaceRestriction>) {
    const actor = actorOf(who),input = parse(AwsWorkspaceRestriction,raw),auditId = this.ids.next("aws-workspace-restriction");
    return this.run(actor,async state => {
      const setup = await this.fetch(state,id), scope = { workspaceId: input.workspaceId,organisationId: actor.organisationId };
      const ws = await state.one("workspace_modes",{ ...scope,status: "active",mode: "managed" });
      const projection = await state.one("connector_activations",{ ...scope,id,originId: setup.originId,status: "active",mode: "managed" });
      const share = await state.one("connector_shares",{ ...scope,connectorId: id,status: "active",revision: input.expectedShareRevision });
      if (!ws || !projection || !share?.targets) fail("not_found");
      const targets = input.resources.flatMap(row => row.capabilities.map(capability =>
        ({ providerResourceId: row.providerResourceId,region: row.region,capability })));
      if (!includesAwsTargets(share.targets,targets) || !includesAwsTargets(projectedAwsTargets(projection),targets)) fail("conflict");
      const resources = projection.resources.flatMap(({ member,capabilities }) => {
        const allowed = capabilities.filter(capability => includesAwsTargets(targets,[
          { providerResourceId: member.providerResourceId,region: member.region,capability }
        ]));
        return allowed.length ? [{ member,capabilities: allowed }] : [];
      });
      const narrowed = decode("connector_activations",{ ...projection,revision: projection.revision+1,
        ...(resources.length ? { resources } : { status: "retired" }) });
      const projected = await state.tx.collection("connector_activations").replaceOne({ ...scope,id,revision: projection.revision },narrowed);
      if (!projected.matchedCount) fail("conflict");
      const next = decode("connector_shares",{ ...share,revision: share.revision+1,
        ...(targets.length ? { targets } : { status: "revoked" }) });
      const result = await state.tx.collection("connector_shares").replaceOne({ ...scope,id: share.id,revision: share.revision },next);
      if (!result.matchedCount) fail("conflict");
      await this.auditScope(state,actor,ws,id,auditId,"aws-setup:workspace-restricted");
      return { connectorId: id,workspaceId: ws.workspaceId,shareRevision: next.revision };
    },true,undefined,"aws-workspace-restriction");
  }

  withdrawInstallation(who: Attribution,id: string,expectedRevision: number,credentialRevision: number,requestId: string) {
    const actor = actorOf(who);
    return this.run(actor,async state => {
      const setup = await this.fetch(state,id);
      const key = { credentialId: setup.ref.credentialId };
      const credential = await state.one("connector_credentials",key);
      const operation = await state.one("connector_credential_operations",{ ...key,operationId: setup.command.operationId });
      if (!credential || !operation?.awsEnrollment || fingerprint(credential.binding) !== fingerprint(awsSetupBinding(setup))) fail("not_found");
      if (setup.data.status === "disabled" && setup.data.setupRevision === expectedRevision+1 &&
        credential.revokedAt !== null && credential.revision === credentialRevision+1) return setup.data;
      if (setup.data.setupRevision !== expectedRevision || setup.data.status !== "pending_setup" ||
        credential.revision !== credentialRevision) fail("conflict");
      await this.lifecycle.revoke(actor,credential.binding,credentialRevision,requestId,state.tx);
      const data = this.advance(setup.data,{ status: "disabled",progress: "disabled",
        accessRevision: setup.data.accessRevision+1,acknowledgedAt: null });
      const next = { ...setup,uniquenessKey: "disabled:"+id,data };
      await this.replace(state,setup,next);
      await this.audit(state,actor,next,"runtime-withdrawn");
      return data;
    },true,undefined,"aws-runtime-withdrawal");
  }

  async retireInstallation(who: Attribution,id: string,expectedCredentialRevision: number,retirement: SecretRetirement) {
    const actor = actorOf(who);
    const binding = await this.run(actor,async state => {
      const setup = await this.fetch(state,id);
      const operation = await state.one("connector_credential_operations",{ credentialId: setup.ref.credentialId,
        operationId: setup.command.operationId });
      if (setup.data.status !== "disabled" || !operation?.awsEnrollment) fail("not_found");
      return awsSetupBinding(setup);
    },true);
    await this.lifecycle.cleanup(actor,binding,expectedCredentialRevision,retirement);
    return { connectorId: id,status: "retirement-scheduled" as const };
  }

  openRetirement() {
    if (!this.storage.retirement) fail("unavailable");
    return this.storage.retirement();
  }

  acceptanceEnrollmentDigest(who: Attribution,id: string) {
    const actor = actorOf(who);
    return this.run(actor,async state => {
      const setup = await this.fetch(state,id);
      const operation = await state.one("connector_credential_operations",{ credentialId: setup.ref.credentialId,operationId: setup.command.operationId });
      const credential = await state.one("connector_credentials",{ credentialId: setup.ref.credentialId,revokedAt: null });
      if (!operation || operation.state !== "activated" || credential?.activeVersion !== setup.ref.versionId || setup.data.mode !== "live") fail("not_found");
      const enrolled = currentAwsEnrollment(this.key,setup,operation);
      if (enrolled.workspaceId !== actor.workspaceId) fail("not_found");
      return { connectorId: id,enrollmentDigest: awsEnrollmentDigest(setup,operation) };
    },false,undefined,"aws-acceptance-enrollment");
  }

  async activateEnrollment(who: Attribution,id: string,cancellation?: AbortSignal) {
    const actor = actorOf(who),provider = this.config.verifier;
    if (!provider) fail("unavailable");
    const budget = new AwsVerificationBudget(this.clock,verificationWindowMS,cancellation);
    try {
      const candidate = await this.run(actor,async state => {
        const setup = await this.fetch(state,id), operationId = setup.command.operationId;
        const operation = await state.one("connector_credential_operations",{ credentialId: setup.ref.credentialId,operationId });
        if (!operation) fail("not_found");
        const registration = currentAwsEnrollment(this.key,setup,operation);
        const ws = await state.one("workspace_modes",{ workspaceId: actor.workspaceId });
        if (!ws || registration.workspaceId !== ws.workspaceId || registration.workloadPrincipal !== this.principal ||
          registration.workloadRoleId !== provider.workloadRoleId) fail("not_found");
        const alreadyVerified = operation.state === "activated" || operation.state === "verified" &&
          operation.authorityRevision === await state.revision() && operation.dependencyRevision === ws.dependencyRevision;
        return { setup,operationId,registration,alreadyVerified };
      },false,budget,"aws-activate-enrollment");
      const { setup,operationId,registration } = candidate,binding = awsSetupBinding(setup);
      if (!candidate.alreadyVerified) {
        budget.check();
        const pending = this.storage.reader();
        const reader = await budget.wait(() => pending).catch(error => {
          void pending.then(reader => reader.close()).catch(() => {});
          throw error;
        });
        try {
          const attemptId = this.ids.next("aws-activation-verification");
          await this.lifecycle.verify(actor,binding,operationId,reader,{ verify: async (challenge,material,current) => {
            if (material.authentication !== "managed-role" || challenge.ref.versionId !== setup.ref.versionId) fail("not_found");
            const observe = () => provider.verify(setup.data,material.externalId,attemptId,async () => {
              budget.check();
              await current();
              budget.check();
            },budget.signal);
            const evidence = parse(AwsVerificationEvidence,await budget.wait(observe));
            if (evidence.finding !== "verified" || evidence.identity?.roleId !== registration.customerRoleId) fail("not_found");
            const actual = verifiedSetupTargets(setup.data,attemptId,evidence,this.clock.now().getTime());
            if (!includesAwsTargets(actual,registration.targets)) fail("not_found");
            return { challenge,scope: "installation",targets: registration.targets };
          } },{ budget });
        } finally { reader.close(); }
      }
      budget.check();
      // Activate is idempotent on the exact version. An ambiguous commit is recovered by calling
      // this operation again, whose durable state read skips verification after settlement.
      await this.lifecycle.activate(actor,binding,operationId,{ budget });
      return { connectorId: id,workspaceId: actor.workspaceId,status: "active" as const };
    } finally { budget.close(); }
  }

  private async clearEligibility(state: IamState,setup: Setup) {
    await state.tx.collection("connector_credential_operations").updateOne({ organisationId: setup.organisationId,
      credentialId: setup.ref.credentialId,operationId: setup.command.operationId,state: "stored",awsEnrollment: { $exists: false } },{ $unset: { setupVerification: "" } });
  }

  private async finishAttempt(state: IamState,setup: Setup, actor: Attribution, attempt: AwsOnboardingAttempt) {
    const result = await state.tx.collection("iam_receipts").updateOne({ organisationId: setup.organisationId,...setup.verificationKey,
      resourceId: setup.id,"awsVerification.attempt.id": attempt.id,"awsVerification.attempt.state": "running" },
      { $set: { "awsVerification.attempt": attempt } });
    if (!result.matchedCount) fail("conflict");
    await appendAudit(state.tx,{ id: this.ids.next("aws-verification-audit"),organisationId: setup.organisationId,
      workspaceId: null,actorId: actor.principalId,requestId: attempt.id,resourceType: "aws-setup",resourceId: setup.id,
      action: "aws-verification:"+attempt.state,outcome: attempt.state === "verified" ? "success" : "failure",
      timestamp: this.clock.now().toISOString(),metadata: { setupRevision: attempt.setupRevision,configurationRevision: attempt.configurationRevision,
        connectorAccessRevision: attempt.accessRevision,reasonCode: attempt.evidence?.finding.toUpperCase() ?? "STALE",
        discoveredResourceCount: attempt.evidence?.regions.reduce((count,r) => count+r.resources.length,0) ?? 0 } });
  }

  private async interrupt(state: IamState,setup: Setup,actor: Attribution) {
    const attempt = (await this.receipt(state,setup))?.awsVerification?.attempt;
    if (attempt?.state === "running") await this.finishAttempt(state,setup,actor,{ ...attempt,state: "stale",completedAt: this.clock.now().toISOString() });
  }

  private async verify(actor: Attribution,id: string,expected: number,operationId: string,budget: AwsVerificationBudget) {
    const verifier = this.config.verifier;
    const key = { principalId: actor.principalId,sessionId: actor.sessionId,operationId };
    const digest = fingerprint(["managed-aws-verification",id,expected]), attemptId = this.ids.next("aws-verification");
    const admission = await budget.wait(() => this.run(actor,async state => {
      const setup = await this.fetch(state,id);
      const existing = await state.one("iam_receipts",key);
      if (existing) {
        if (existing.fingerprint !== digest || existing.operation !== "managed-aws-verification" || existing.resourceId !== id) fail("conflict");
        if (fingerprint(setup.verificationKey) !== fingerprint(key)) fail("conflict");
        return null;
      }
      if (setup.data.setupRevision !== expected || setup.data.progress !== "awaiting_verification" ||
          setup.issuedConfigurationRevision !== setup.data.configurationRevision) fail("conflict");
      await this.eligible(state,id,expected);
      if (!verifier) fail("unavailable");
      const previous = (await this.receipt(state,setup))?.awsVerification?.attempt;
      const now = this.clock.now(), authorityRevision = await state.revision();
      if (previous?.state === "running" && Date.parse(previous.deadline) > now.getTime() && previous.authorityRevision === authorityRevision) fail("conflict");
      await this.interrupt(state,setup,actor);
      const attempt: AwsOnboardingAttempt = { id: attemptId,setupRevision: expected,configurationRevision: setup.data.configurationRevision,
        accessRevision: setup.data.accessRevision,authorityRevision,credentialVersion: setup.ref.versionId,startedAt: now.toISOString(),
        deadline: new Date(budget.expiresAt).toISOString(),completedAt: null,state: "running",evidence: null };
      const next = { ...setup,verificationKey: key,data: this.advance(setup.data,{}) };
      await state.insert("iam_receipts",{ schemaVersion: 1,organisationId: setup.organisationId,...key,operation: "managed-aws-verification",
        fingerprint: digest,resourceId: id,timestamp: attempt.startedAt,awsVerification: { attempt,originId: setup.originId,ref: setup.ref,
          trustedPrincipal: setup.trustedPrincipal,workloadRoleId: verifier.workloadRoleId,expectedRoleArn: setup.data.expectedRoleArn,enabledRegions: setup.data.enabledRegions,
          logFunctions: setup.data.logFunctions } });
      await this.clearEligibility(state,setup);
      await this.replace(state,setup,next);
      await appendAudit(state.tx,{ id: this.ids.next("aws-verification-audit"),organisationId: setup.organisationId,workspaceId: null,
        actorId: actor.principalId,action: "aws-verification:admitted",resourceType: "aws-setup",resourceId: id,requestId: attempt.id,
        outcome: "success",timestamp: attempt.startedAt,metadata: { setupRevision: expected,configurationRevision: attempt.configurationRevision } });
      return { setup: next,attempt,verifier };
    },false,budget));
    if (!admission) return budget.wait(() => this.inspect(actor,id,budget));
    const { setup,attempt } = admission;
    const { signal } = budget;
    const check = async (state: IamState, expectedState: "running" | "verified" = "running") => {
      const current = await this.fetch(state,id,setup.data.setupRevision);
      if (signal.aborted || this.clock.now().getTime() >= Date.parse(attempt.deadline)) fail("timeout");
      const stored = (await this.receipt(state,current))?.awsVerification;
      if (current.data.progress !== "awaiting_verification" || current.trustedPrincipal !== this.principal ||
          current.issuedConfigurationRevision !== attempt.configurationRevision || current.data.configurationRevision !== attempt.configurationRevision ||
          current.data.accessRevision !== attempt.accessRevision || current.originId !== setup.originId ||
          current.data.expectedRoleArn !== setup.data.expectedRoleArn || awsSetupScopeChanged(current.data,setup.data) ||
          fingerprint(current.ref) !== fingerprint(setup.ref) || fingerprint(current.verificationKey) !== fingerprint(key) ||
          await state.revision() !== attempt.authorityRevision || stored?.attempt.state !== expectedState || stored.attempt.id !== attempt.id ||
          stored.trustedPrincipal !== this.principal || stored.workloadRoleId !== verifier?.workloadRoleId) fail("conflict");
      return this.pendingCredential(state,current);
    };
    const current = () => budget.wait(() => this.run(actor,check,false,budget));
    try {
      await current();
      let evidence: AwsOnboardingEvidence;
      try {
        evidence = await budget.wait(async () => {
          const reader = await this.storage.reader();
          try {
            const observed = await budget.wait(() => this.lifecycle.verifyPendingAwsMaterial(setup,reader,current,externalId =>
              admission.verifier.verify(structuredClone(setup.data),externalId,attempt.id,async () => { await current(); },signal),signal));
            return parse(AwsVerificationEvidence,observed);
          } finally { reader.close(); }
        });
      } catch (error) {
        if (error instanceof PersistenceError) throw error;
        evidence = { finding: error instanceof SecretFailure ? "protected_storage" : "indeterminate",identity: null,regions: [] };
      }
      const validUntil = evidence.finding === "verified" && evidence.identity ? Date.parse(evidence.identity.expiresAt) : Infinity;
      const settlement = { signal,remainingMS: () => Math.min(budget.remainingMS(),validUntil-this.clock.now().getTime()) };
      const committed = await budget.wait(() => this.run(actor,async state => {
        await check(state);
        const targets = verifiedSetupTargets(setup.data,attempt.id,evidence,this.clock.now().getTime());
        const success = evidence.finding === "verified";
        const failed = ["external_id","identity_mismatch","role_mismatch","access_denied","workload_identity"].includes(evidence.finding);
        const terminal: AwsOnboardingAttempt = { ...attempt,state: success ? "verified" : failed ? "failed" : "indeterminate",
          evidence,completedAt: this.clock.now().toISOString() };
        if (success) await this.lifecycle.recordAwsEligibility(state,setup,attempt.id,targets);
        await this.finishAttempt(state,setup,actor,terminal);
        if (this.clock.now().getTime() >= Date.parse(attempt.deadline) || signal.aborted ||
            (success && this.clock.now().getTime() >= Date.parse(evidence.identity!.expiresAt))) fail("timeout");
        return terminal;
      },false,settlement));
      if (evidence.finding === "verified") {
        // The first transaction may have an unknown outcome. Its provisional record grants nothing on its own.
        const acknowledgedAt = this.clock.now().getTime();
        budget.check();
        const confirmationAdmittedAt = this.clock.now().getTime();
        try {
          await budget.wait(() => this.run(actor,async state => {
            await check(state,"verified");
            await this.lifecycle.confirmAwsEligibility(state,setup,attempt.id,acknowledgedAt,confirmationAdmittedAt,
              this.observationProof(setup,committed,admission.verifier.workloadRoleId,evidence,acknowledgedAt,confirmationAdmittedAt));
          },false,{ ...settlement,onCommitDispatch: operation => budget.onCommitDispatch(operation) },"aws-verification-confirmation"));
        } catch (error) {
          if (budget.confirmationMayHaveCommitted && (budget.signal.aborted ||
              (error instanceof PersistenceError && error.code === "unknown_outcome"))) fail("unknown_outcome");
          throw error;
        }
      }
    } catch (error) {
      const finding = signal.aborted && signal.reason?.name === "AbortError" ? "cancelled" :
        error instanceof PersistenceError && error.code === "not_found" ? "authority_denied" :
        error instanceof PersistenceError && error.code === "timeout" ? "timeout" : "stale";
      if (budget.confirmationMayHaveCommitted &&
          (budget.signal.aborted || (error instanceof PersistenceError && error.code === "unknown_outcome"))) fail("unknown_outcome");
      await this.settleInterrupted(actor,id,attempt,finding);
      throw error;
    }
    try { return await budget.wait(() => this.inspect(actor,id,budget)); }
    catch (error) {
      if (budget.confirmationMayHaveCommitted && budget.signal.aborted) fail("unknown_outcome");
      throw error;
    }
  }

  private async settleInterrupted(actor: Attribution,id: string,attempt: AwsOnboardingAttempt,finding: AwsFinding) {
    const cleanup = new AwsVerificationBudget(this.clock,1_000);
    try {
      await cleanup.wait(() => this.runtime.transaction("aws-verification-interrupted",async tx => {
        const state = new IamState(tx,actor.organisationId), row = await this.fetch(state,id);
        const active = (await this.receipt(state,row))?.awsVerification?.attempt;
        if (active?.id !== attempt.id) return;
        if (active.state === "verified") await this.clearEligibility(state,row);
        else if (active.state === "running") await this.finishAttempt(state,row,actor,{
          ...attempt,state: "stale",completedAt: this.clock.now().toISOString(),evidence: { finding,identity: null,regions: [] }
        });
      },"snapshot",cleanup));
    } catch { /* An unavailable store leaves the expired attempt reclaimable by a fresh authorised request. */ }
    finally { cleanup.close(); }
  }

  private artifact(setup: Setup) {
    const { stackName,stackRegion,accountId,expectedRoleArn,templateVersion,setupRevision,mode } = setup.data;
    const template = renderAwsSetupTemplate({ ...setup.data,trustedPrincipal: setup.trustedPrincipal });
    return { template,digest: createHash("sha256").update(template).digest("hex"),stackName,stackRegion,accountId,expectedRoleArn,
      templateVersion,setupRevision,mode,capability: "CAPABILITY_NAMED_IAM" as const,consoleUrl: awsSetupConsoleUrl(stackRegion) };
  }

  template(who: Attribution,id: string,expected: number) {
    const actor = actorOf(who);
    return this.run(actor,async state => {
      const setup = await this.eligible(state,id,expected);
      if (setup.issuedConfigurationRevision !== setup.data.configurationRevision) {
        await this.replace(state,setup,{ ...setup,issuedConfigurationRevision: setup.data.configurationRevision,data: { ...setup.data,stackRegionLocked: true } });
      }
      await this.audit(state,actor,setup,"template-read");
      return this.artifact(setup);
    });
  }

  async parameters(who: Attribution,id: string,expected: number) {
    const actor = actorOf(who);
    const setup = await this.run(actor,async state => {
      const exact = await this.eligible(state,id,expected);
      if (exact.issuedConfigurationRevision !== exact.data.configurationRevision) fail("conflict");
      return exact;
    });
    const reader = await this.storage.reader();
    try {
      const material = await reader.readExact(setup.ref,"managed-role");
      if (material.authentication !== "managed-role") fail("not_found");
      return await this.run(actor,async state => {
        const current = await this.eligible(state,id,expected);
        if (fingerprint(setup.ref) !== fingerprint(current.ref)) fail("not_found");
        const parameters = parse(AwsSetupParameters,{ setupRevision: expected,digest: this.artifact(current).digest,externalId: material.externalId });
        await this.audit(state,actor,current,"parameters-disclosed");
        return parameters;
      });
    } finally { reader.close(); }
  }
}
