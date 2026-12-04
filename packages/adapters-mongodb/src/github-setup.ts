import { timingSafeEqual } from "node:crypto";
import { githubCallback, githubSelection, githubSetupCreate, githubSetupVersion, type GitHubConnection, type GitHubSetupStatus } from "@agentcontext/contracts/github-setup";
import { internalId, resubmissionProof, versionReference, type StorageProvider, type SecretMaterial } from "@agentcontext/credential-management";
import type { ConnectorTarget } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import type { MongoInfrastructure } from "./connection";
import type { CredentialPermission } from "./credential-lifecycle";
import { fail, PersistenceError } from "./errors";
import { fenceGitHubSetup } from "./github-setup-authority";
import { githubSetupBinding, type GitHubSetup, type GitHubAuthorityBinding } from "./github-setup-schema";
import { IamState } from "./iam-state";
import { actorOf, appendAudit } from "./records";
import { decode, fingerprint, parse, type Attribution } from "./schema";

type Version = z.infer<typeof githubSetupVersion>;
type Callback = z.infer<typeof githubCallback>;
type Observation = { operation: "bind-installation"; claim: Callback } |
  { operation: "discover-repositories"; page: number } | { operation: "verify-repositories" };
interface VerificationContext {
  actor: Attribution;
  row: GitHubSetup;
  intent: Observation;
  authority: GitHubAuthorityBinding;
  proof: string;
}
function sameProof(a: string, b: string) {
  // Both operands are fixed-size digests validated at their respective boundaries.
  return timingSafeEqual(Buffer.from(a,"hex"), Buffer.from(b,"hex"));
}
function admissionDigest(row: GitHubSetup, proof: string) {
  return fingerprint([githubSetupBinding(row), row.ref, row.command, row.data.createdBy, row.creatorSessionId, proof]);
}
export interface GitHubEnrollment {
  organisationId: string; configurationId: string; configurationPin: string;
  connection: GitHubConnection; workspaceId: string | null; ownerId: string | null;
}

/** Internal to the protected setup workload. Public callers receive only status and verifier metadata. */
export class MongoGitHubSetup {
  private readonly enrollment: GitHubEnrollment;
  constructor(private readonly runtime: MongoInfrastructure, private readonly permission: CredentialPermission,
    private readonly clock: Clock, private readonly ids: IdGenerator, private readonly provider: StorageProvider,
    enrollment: GitHubEnrollment) { this.enrollment = structuredClone(enrollment); }

  private async audit(state: IamState, actor: Attribution, row: GitHubSetup, action: string) {
    await appendAudit(state.tx, { id: this.ids.next("github-setup-audit"), organisationId: row.organisationId,
      workspaceId: githubSetupBinding(row).workspaceId, actorId: actor.principalId, resourceType: "github-setup",
      resourceId: row.id, action: "github-setup:"+action, outcome: "success", requestId: row.operationId,
      timestamp: this.clock.now().toISOString(), metadata: { setupRevision: row.data.setupRevision,
        configurationRevision: row.data.configurationRevision, connectorAccessRevision: row.data.accessRevision } });
  }

  private async authorize(state: IamState, actor: Attribution, row: GitHubSetup, terminal: boolean) {
    const binding = githubSetupBinding(row), config = this.enrollment;
    if (row.organisationId !== config.organisationId || binding.workspaceId !== config.workspaceId ||
      binding.ownerId !== config.ownerId || fingerprint(config.connection) !== fingerprint(row.connection) ||
      row.configurationId !== config.configurationId) fail("not_found");
    if (!terminal && row.configurationPin !== config.configurationPin) fail("conflict");
    return fenceGitHubSetup(state.tx, actor, row, this.permission, this.clock, terminal);
  }

  async create(who: Attribution, raw: z.input<typeof githubSetupCreate>) {
    const actor = actorOf(who), input = parse(githubSetupCreate, raw), config = this.enrollment;
    const { connection, configurationId, configurationPin, organisationId, workspaceId, ownerId } = config;
    const managed = input.authentication === "github-installation";
    if (input.authentication !== connection.authentication || actor.organisationId !== organisationId ||
      (managed ? (workspaceId !== null || ownerId !== null) : (workspaceId !== actor.workspaceId || ownerId !== actor.principalId))) fail("not_found");
    const id = this.ids.next("github-setup"), originId = this.ids.next("github-installation");
    const binding = { organisationId, connectorId: id, originId, workspaceId, ownerId, provider: "github" as const,
      authentication: connection.authentication };
    const command = { connectorId: id, operationId: this.ids.next("github-storage"), expectedRevision: 0,
      expiresAt: managed ? null : input.expiresAt };
    const now = this.clock.now().toISOString();
    const commandHash = fingerprint([input, configurationId, configurationPin, binding.workspaceId, binding.ownerId]);
    const row = decode("github_connector_setups", { schemaVersion: 1, id, organisationId, originId,
      creatorSessionId: actor.sessionId, operationId: input.operationId, configurationId, configurationPin, connection,
      commandHash, command, ref: versionReference(binding, command.operationId, this.provider), callback: null,
      reservation: fingerprint(connection.authentication === "github-installation" ?
        ["installation",connection.appId,connection.installationId] : ["personal",organisationId,workspaceId,ownerId,id]),
      data: { id, ownership: workspaceId === null ? { type: "organisation", organisationId } : { type: "workspace", organisationId, workspaceId },
        createdBy: actor.principalId, configurationRevision: 1, setupRevision: 1, accessRevision: 1, selected: [],
        accountId: connection.accountId, installationId: null, authentication: connection.authentication,
        progress: "awaiting_material", createdAt: now, updatedAt: now } });
    const admit = () => this.runtime.transaction("github-create", async tx => {
      const state = new IamState(tx, organisationId);
      const { deadline } = await this.authorize(state, actor, row, false);
      const old = await state.one("github_connector_setups", { operationId: input.operationId });
      if (old) {
        if (old.commandHash !== commandHash) fail("conflict");
        await this.authorize(state, actor, old, false);
      } else {
        await state.insert("github_connector_setups", row);
        await this.audit(state, actor, row, "created");
      }
      if (!(this.clock.now().getTime() < deadline)) fail("not_found");
      return (old ?? row).data;
    });
    try { return await admit(); }
    catch (error) {
      if (!(error instanceof PersistenceError) || !["duplicate","unknown_outcome"].includes(error.code)) throw error;
      return admit().catch(retry => { if (retry instanceof PersistenceError && retry.code === "duplicate") fail("conflict"); throw retry; });
    }
  }

  private async run<T>(who: Attribution, id: string, work: (state: IamState, actor: Attribution, row: GitHubSetup, authority: GitHubAuthorityBinding) => Promise<T>,
    terminal: boolean | "status" = false) {
    const actor = actorOf(who), key = parse(internalId,id);
    const result = await this.runtime.transaction("github-onboarding", async tx => {
      const state = new IamState(tx, actor.organisationId), row = await state.one("github_connector_setups", { id: key });
      if (!row) fail("not_found");
      const recovery = terminal === "status" ? row.data.progress === "disabled" : terminal;
      const { deadline, authority } = await this.authorize(state, actor, row, recovery);
      if (!recovery && row.data.progress === "disabled") fail("not_found");
      const value = await work(state, actor, row, authority);
      if (!(this.clock.now().getTime() < deadline)) fail("not_found");
      return { value, deadline };
    });
    if (!(this.clock.now().getTime() < result.deadline)) fail("not_found");
    return result.value;
  }

  private exact(row: GitHubSetup, expected: Version) {
    if (row.data.setupRevision !== expected.setupRevision || row.data.accessRevision !== expected.accessRevision) fail("conflict");
  }

  private async change(state: IamState, actor: Attribution, row: GitHubSetup, action: string,
    changes: Partial<GitHubSetupStatus>, fields: Partial<Pick<GitHubSetup,"callback"|"reservation">> = {},
    updatedAt = this.clock.now().toISOString()) {
    const next = decode("github_connector_setups", { ...row, ...fields, data: { ...row.data, ...changes,
      setupRevision: row.data.setupRevision+1, updatedAt } });
    const result = await state.tx.collection("github_connector_setups").replaceOne({ organisationId: row.organisationId,
      id: row.id, "data.setupRevision": row.data.setupRevision }, next);
    if (!result.matchedCount) fail("conflict");
    await this.audit(state, actor, next, action);
    return next.data;
  }

  private async currentStatus(state: IamState, row: GitHubSetup, authority: GitHubAuthorityBinding) {
    if (row.data.progress === "verified_inactive") {
      try { await this.eligible(state,row,authority); }
      catch (error) {
        if (!(error instanceof PersistenceError) || !["conflict","not_found","invalid_record"].includes(error.code)) throw error;
        return { ...row.data, progress: "reverification_required" as const };
      }
    }
    return row.data;
  }
  status(actor: Attribution, id: string) {
    return this.run(actor,id,(state,_actor,row,authority) => this.currentStatus(state,row,authority),"status");
  }

  /** All pending provider reads require the exact inactive canonical credential and installed version. */
  private async stored(state: IamState, row: GitHubSetup) {
    const key = { credentialId: row.ref.credentialId }, binding = githubSetupBinding(row);
    const credential = await state.one("connector_credentials", key);
    const op = await state.one("connector_credential_operations", { ...key, operationId: row.command.operationId });
    const version = await state.one("connector_credential_versions", { ...key, "ref.versionId": row.ref.versionId });
    if (fingerprint(versionReference(binding,row.command.operationId,this.provider)) !== fingerprint(row.ref) ||
      !credential || credential.activeVersion !== null || credential.revokedAt !== null || credential.revision !== 0 ||
      fingerprint(credential.binding) !== fingerprint(binding) || credential.initialOperation !== row.command.operationId ||
      credential.cleanup !== "none" || credential.createdBy !== row.data.createdBy ||
      op?.state !== "stored" || op.failure !== null || op.verifiedAt !== null || op.targets !== null ||
      op.verifiedProjection || op.authorityRevision !== null || op.dependencyRevision !== null ||
      op.original.principalId !== row.data.createdBy || op.original.sessionId !== row.creatorSessionId ||
      op.original.workspaceId !== (binding.workspaceId ?? row.organisationId) || fingerprint(op.ref) !== fingerprint(row.ref) || fingerprint(op.command) !== fingerprint(row.command) ||
      !version || version.operationId !== op.operationId || version.createdAt !== op.createdAt ||
      version.createdBy !== row.data.createdBy || fingerprint(version.ref) !== fingerprint(row.ref) || version.expiresAt !== row.command.expiresAt) fail("not_found");
    return op;
  }

  load(actor: Attribution, expected: Version, intent: "material"|"retire") {
    const key = parse(githubSetupVersion, expected);
    return this.run(actor, key.id, async (state,_actor,row) => {
      this.exact(row,key);
      if (intent === "retire") {
        if (row.data.progress !== "disabled" || row.configurationPin !== this.enrollment.configurationPin) fail("not_found");
      } else if (row.data.progress !== "awaiting_material") fail("conflict");
      return row;
    }, intent === "retire");
  }

  // An acknowledgement can be lost after the setup transaction commits. Only the same protected submission may replay.
  submission(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (_state,_actor,row) => {
      if (row.data.progress === "awaiting_material") this.exact(row,expected);
      else {
        const storedProgress = row.connection.authentication === "github-installation" ? "awaiting_callback" : "selecting";
        if (row.data.progress !== storedProgress || row.data.setupRevision !== expected.setupRevision+1 ||
          row.data.accessRevision !== expected.accessRevision) fail("conflict");
      }
      return row;
    });
  }

  confirmSubmission(actor: Attribution, observed: GitHubSetup, receiptKey: Uint8Array, material: SecretMaterial) {
    return this.run(actor,observed.id,async (state,_actor,row) => {
      this.exact(row,observed.data);
      const op = await this.stored(state,row);
      if (!sameProof(op.proof,resubmissionProof(receiptKey,row.ref,material))) fail("conflict");
      return row.data;
    });
  }

  hasAdmission(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (state,_actor,row) => {
      this.exact(row,expected);
      return !!await state.one("connector_credential_operations",{ credentialId: row.ref.credentialId,operationId: row.command.operationId });
    });
  }

  finishStorage(actor: Attribution, expected: Version) {
    return this.run(actor, expected.id, async (state,who,row) => {
      this.exact(row,expected);
      if (row.data.progress !== "awaiting_material") fail("conflict");
      await this.stored(state,row);
      return this.change(state,who,row,"stored",{ progress: row.connection.authentication === "github-installation" ? "awaiting_callback" : "selecting" });
    });
  }

  issueCallback(actor: Attribution, expected: Version, hash: string) {
    return this.run(actor, expected.id, async (state,who,row) => {
      this.exact(row,expected);
      if (row.data.progress !== "awaiting_callback") fail("conflict");
      await this.stored(state,row);
      return this.change(state,who,row,"correlation-issued",{}, { callback: { hash, principalId: who.principalId,
        sessionId: who.sessionId, expiresAt: this.clock.now().getTime()+600_000, revision: row.data.setupRevision+1, consumedAt: null } });
    });
  }

  private correlation(row: GitHubSetup, who: Attribution, input: Callback) {
    const c = row.callback;
    if (!c || c.hash !== fingerprint(input.state) || c.sessionId !== who.sessionId || c.principalId !== who.principalId ||
      this.clock.now().getTime() >= c.expiresAt || row.connection.authentication !== "github-installation" ||
      row.connection.installationId !== input.installationId) fail("not_found");
    if (c.consumedAt === null && (c.revision !== row.data.setupRevision || row.data.progress !== "awaiting_callback")) fail("conflict");
    return c;
  }

  callbackStatus(actor: Attribution, input: Callback) {
    return this.run(actor, input.id, async (state,who,row,authority) => {
      this.correlation(row,who,input);
      if (row.data.progress === "verified_inactive") return this.currentStatus(state,row,authority);
      await this.stored(state,row);
      return row.data;
    });
  }

  admit(actor: Attribution, expected: Version, intent: Observation): Promise<VerificationContext> {
    return this.run(actor,expected.id,async (state,who,row,authority) => {
      this.exact(row,expected);
      if (intent.operation === "bind-installation") {
        if (this.correlation(row,who,intent.claim).consumedAt !== null) fail("conflict");
      } else if (intent.operation === "verify-repositories") {
        if (row.data.progress !== "selecting" || !row.data.selected.length) fail("conflict");
      } else if (!["selecting","verified_inactive"].includes(row.data.progress)) fail("conflict");
      const { proof } = await this.stored(state,row);
      return { actor: who, row, intent, authority, proof };
    });
  }

  checkMaterial(context: VerificationContext, receiptKey: Uint8Array, material: SecretMaterial) {
    if (!sameProof(context.proof,resubmissionProof(receiptKey,context.row.ref,material))) fail("conflict");
  }

  private current<T>(context: VerificationContext, work: (state: IamState, row: GitHubSetup) => Promise<T>) {
    return this.run(context.actor,context.row.id,async (state,who,row,authority) => {
      if (fingerprint(row) !== fingerprint(context.row) || fingerprint(authority) !== fingerprint(context.authority)) fail("conflict");
      if (context.intent.operation === "bind-installation") this.correlation(row,who,context.intent.claim);
      const op = await this.stored(state,row);
      if (!sameProof(op.proof,context.proof)) fail("conflict");
      return work(state,row);
    });
  }
  assertCurrent(context: VerificationContext) {
    return this.current(context,async () => {});
  }
  consumeCallback(context: VerificationContext) {
    return this.current(context,async (state,row) => {
      if (context.intent.operation !== "bind-installation") fail("conflict");
      const correlation = this.correlation(row,context.actor,context.intent.claim);
      return this.change(state,context.actor,row,"installation-bound",
        { progress: "selecting",installationId: context.intent.claim.installationId },
        { callback: { ...correlation,consumedAt: this.clock.now().toISOString() } });
    });
  }

  async select(actor: Attribution, raw: z.input<typeof githubSelection>) {
    const input = parse(githubSelection,raw);
    return this.run(actor,input.id,async (state,who,row) => {
      this.exact(row,input);
      if (!["selecting","verified_inactive"].includes(row.data.progress)) fail("conflict");
      await this.stored(state,row);
      return this.change(state,who,row,"selected",{ selected: input.repositoryIds.sort((a,b) => a-b),
        progress: "selecting", accessRevision: row.data.accessRevision+1 });
    });
  }

  recordDiscovery(context: VerificationContext) {
    return this.current(context,async (state,row) => {
      if (context.intent.operation !== "discover-repositories") fail("conflict");
      await this.audit(state,context.actor,row,"discovered");
    });
  }

  private async eligible(state: IamState, row: GitHubSetup, authority: GitHubAuthorityBinding) {
    if (row.data.progress !== "verified_inactive") fail("not_found");
    const op = await this.stored(state,row);
    const evidence = await state.one("github_verified_coverage",{ id: row.id,accessRevision: row.data.accessRevision });
    if (!evidence || evidence.credentialVersion !== row.ref.versionId || evidence.configurationId !== row.configurationId ||
      evidence.configurationPin !== row.configurationPin || evidence.configurationRevision !== row.data.configurationRevision ||
      evidence.setupRevision+1 !== row.data.setupRevision || evidence.verifiedAt !== row.data.updatedAt ||
      fingerprint(evidence.connection) !== fingerprint(row.connection) ||
      fingerprint([...evidence.selected].sort((a,b) => a-b)) !== fingerprint([...row.data.selected].sort((a,b) => a-b)) ||
      evidence.admissionDigest !== admissionDigest(row,op.proof) || fingerprint(evidence.authority) !== fingerprint(authority)) fail("conflict");
    return { accessRevision: evidence.accessRevision, verifiedAt: evidence.verifiedAt, targets: evidence.targets };
  }

  coverage(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (state,_actor,row,authority) => {
      this.exact(row,expected);
      return this.eligible(state,row,authority);
    });
  }

  recordVerification(context: VerificationContext, targets: ConnectorTarget[]) {
    return this.current(context,async (state,row) => {
      if (context.intent.operation !== "verify-repositories" || row.data.progress !== "selecting") fail("conflict");
      const verifiedAt = this.clock.now().toISOString();
      await state.insert("github_verified_coverage", { schemaVersion: 1, organisationId: row.organisationId,
        id: row.id, configurationId: row.configurationId, configurationPin: row.configurationPin, connection: row.connection,
        configurationRevision: row.data.configurationRevision, accessRevision: row.data.accessRevision, setupRevision: row.data.setupRevision,
        authority: context.authority, admissionDigest: admissionDigest(row,context.proof),
        credentialVersion: row.ref.versionId, selected: row.data.selected, targets, verifiedAt });
      return this.change(state,context.actor,row,"verified",{ progress: "verified_inactive" },{},verifiedAt);
    });
  }

  abandon(actor: Attribution, expected: Version) {
    return this.run(actor,expected.id,async (state,who,row) => {
      this.exact(row,expected);
      if (row.data.progress === "disabled") return row.data;
      const key = { organisationId: row.organisationId,credentialId: row.ref.credentialId };
      const credential = await state.one("connector_credentials", key);
      if (credential) {
        const result = await state.tx.collection("connector_credentials").updateOne({ ...key,initialOperation: row.command.operationId,
          revision: 0,activeVersion: null,revokedAt: null },{ $inc: { revision: 1 },$set: { revokedAt: this.clock.now().getTime(),cleanup: "due" } });
        if (!result.modifiedCount) fail("conflict");
      }
      return this.change(state,who,row,"abandoned",{ progress: "disabled", accessRevision: row.data.accessRevision+1 },
        { reservation: fingerprint(["disabled",row.organisationId,row.id]) });
    },true);
  }
}
