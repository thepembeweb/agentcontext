import { createHash, createHmac } from "node:crypto";
import { AwsSetupChange, AwsSetupCreate, AwsSetupListQuery, AwsSetupParameters, AwsSetupPrincipal, AwsSetupStatus } from "@agentcontext/contracts";
import { SecretFailure, versionReference, type SecretInspector, type SecretReader, type SecretWriter, type StorageProvider } from "@agentcontext/credential-management";
import { awsRoleArn, awsSetupConsoleUrl, awsSetupIdentity, awsSetupName, awsSetupPageSize, awsSetupRolePath, awsSetupScopeChanged, awsSetupTemplateVersion,
  normalizeAwsSetupSettings, permitsCredential, renderAwsSetupTemplate, type Organisation, type User } from "@agentcontext/domain";
import type { Clock, IdGenerator } from "@agentcontext/ports";
import type { z } from "zod";
import { awsSetupBinding } from "./aws-setup-schema";
import type { MongoInfrastructure } from "./connection";
import type { MongoCredentialLifecycle } from "./credential-lifecycle";
import { fail, PersistenceError } from "./errors";
import { IamState } from "./iam-state";
import { actorOf, appendAudit } from "./records";
import { decode, fingerprint, parse, type Attribution, type Row } from "./schema";
import type { TransactionContext } from "./transaction";

type Setup = Row<"aws_connector_setups">;
type Status = z.infer<typeof AwsSetupStatus>;
type Closable<T> = T & { close(): void };
interface Storage {
  provider: StorageProvider;
  writer(): Promise<Closable<SecretWriter>>;
  reader(): Promise<Closable<SecretReader>>;
  inspector(): Closable<SecretInspector>;
}
interface Configuration {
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

  private async run<T>(actor: Attribution, work: (state: IamState) => Promise<T>,allowBlocked = false) {
    const result = await this.runtime.transaction("aws-setup",async tx => {
      const deadline = await fenceAwsSetupAuthority(tx,actor,this.clock,this.config.canManage,allowBlocked);
      const value = await work(new IamState(tx,actor.organisationId));
      return { deadline,value };
    });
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

  async create(who: Attribution, raw: z.input<typeof AwsSetupCreate>) {
    const actor = actorOf(who), input = parse(AwsSetupCreate,raw);
    const { operationId,accountId,partition,accessProfile } = input;
    const settings = normalizeAwsSetupSettings({ ...input,name: input.name ?? awsSetupName, logFunctions: input.logFunctions ?? [] });
    const commandHash = fingerprint([accountId,partition,accessProfile,settings]);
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
      uniquenessKey: `${accountId}:${accessProfile}`,nonce,keyConfirmation: this.pin("aws-setup-key-v1",id),
      creatorSessionId: actor.sessionId,trustedPrincipal: this.principal,issuedConfigurationRevision: null,ref,command,data };
    const admission = () => this.run(actor,async state => {
      const existing = await state.one("aws_connector_setups",{ operationId });
      if (existing) {
        if (existing.commandHash !== commandHash) fail("conflict");
        return existing;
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
    return this.prepare(actor,setup);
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
          const externalId = this.pin("aws-external-id-v1",JSON.stringify([setup.nonce,setup.ref.versionId]));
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

  inspect(who: Attribution,id: string) {
    const actor = actorOf(who);
    return this.run(actor,async state => {
      const row = await this.fetch(state,id);
      await this.audit(state,actor,row,"reopened");
      return row.data;
    },true);
  }

  list(who: Attribution, raw: z.input<typeof AwsSetupListQuery>) {
    const actor = actorOf(who), query = parse(AwsSetupListQuery,raw);
    return this.run(actor,async state => {
      const rows = await state.tx.collection("aws_connector_setups").page({ organisationId: actor.organisationId,
        ...(query.after && { id: { $gt: query.after } }) },{ id: 1 },awsSetupPageSize+1,"aws_setup_identity");
      const items = rows.slice(0,awsSetupPageSize).map(row => decode("aws_connector_setups",row).data);
      return { mode: "live" as const,items,next: rows.length > awsSetupPageSize ? items.at(-1)!.id : null };
    },true);
  }

  async change(who: Attribution,id: string,raw: z.input<typeof AwsSetupChange>) {
    const actor = actorOf(who), command = parse(AwsSetupChange,raw);
    const setup = await this.run(actor,async state => {
      const current = await this.fetch(state,id,command.expectedRevision), data = current.data;
      if (data.status !== "pending_setup") fail("not_found");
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
        await state.tx.collection("connector_credentials").updateOne({ organisationId: actor.organisationId,
          credentialId: current.ref.credentialId,initialOperation: current.command.operationId,revision: 0,activeVersion: null,revokedAt: null },
          { $inc: { revision: 1 },$set: { revokedAt: this.clock.now().getTime(),cleanup: "due" } });
      }
      const next = { ...current,data: this.advance(data,changes),
        ...(command.operation === "disable" && { uniquenessKey: `disabled:${id}` }) };
      await this.replace(state,current,next);
      await this.audit(state,actor,next,command.operation,command.operation === "configure" ? data : undefined);
      return next;
    },command.operation === "disable");
    return command.operation === "resume" ? this.prepare(actor,setup) : setup.data;
  }

  private async eligible(state: IamState,id: string,expected: number) {
    const setup = await this.fetch(state,id,expected);
    if (!ready(setup.data) || setup.trustedPrincipal !== this.principal) fail("not_found");
    const ref = versionReference(awsSetupBinding(setup),setup.command.operationId,this.storage.provider);
    if (fingerprint(ref) !== fingerprint(setup.ref)) fail("not_found");
    const credential = await state.one("connector_credentials",{ credentialId: ref.credentialId });
    const op = await state.one("connector_credential_operations",{ credentialId: ref.credentialId,operationId: setup.command.operationId });
    const version = await state.one("connector_credential_versions",{ credentialId: ref.credentialId,operationId: setup.command.operationId });
    if (!credential || credential.revokedAt !== null || credential.revision !== 0 || credential.activeVersion !== null ||
        fingerprint(credential.binding) !== fingerprint(awsSetupBinding(setup)) ||
        op?.state !== "stored" || fingerprint(op.ref) !== fingerprint(ref) || !version || fingerprint(version.ref) !== fingerprint(ref)) fail("not_found");
    return setup;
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
