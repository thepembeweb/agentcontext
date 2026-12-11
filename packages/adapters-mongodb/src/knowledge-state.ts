import { createHash } from "node:crypto";
import { BSON, type Document } from "mongodb";
import type { AuditEvent } from "@agentcontext/domain";
import type { AuthorisationWriteProof, Clock, PlatformWriteResult } from "@agentcontext/ports";
import { MongoInfrastructure } from "./connection";
import { fail, PersistenceError } from "./errors";
import { IamState } from "./iam-state";
import { advanceGitHubWorkspaceContent, githubAcceptanceDatabase, gitHubWorkspaceContentRevision } from "./github-iam-fence";
import { actorOf, appendAudit, tenantOf } from "./records";
import { decode, fingerprint, type Attribution, type CollectionName, type Row, type Scope } from "./schema";
import type { TransactionBudget, TransactionContext } from "./transaction";

export const same = (a: unknown, b: unknown) => fingerprint(a) === fingerprint(b);
export const digestText = (s: string) => createHash("sha256").update(s,"utf8").digest("hex");
export function requireState(test: unknown): asserts test { if (!test) fail("conflict"); }

export class KnowledgeRows {
  readonly scope: Scope;
  constructor(readonly tx: TransactionContext, scope: Scope) { this.scope = tenantOf(scope); }
  async one<K extends CollectionName>(table: K, filter: Document): Promise<Row<K> | null> {
    const doc = await this.tx.collection(table).findOne({ ...filter,...this.scope });
    return doc ? decode(table,doc) : null;
  }
  async list<K extends CollectionName>(table: K, filter: Document, maximum = 1000): Promise<Row<K>[]> {
    const docs = await this.tx.collection(table).list({ ...filter,...this.scope },maximum+1);
    if (docs.length > maximum) fail("invalid_input");
    return docs.map(doc => decode(table,doc));
  }
  private record<K extends CollectionName>(table: K, fields: Document) {
    const record = decode(table,{ revision: 1,...fields,...this.scope,schemaVersion: 1 });
    if (BSON.calculateObjectSize(record) > 16*1024*1024-1024) fail("invalid_input");
    if ("value" in fields && fields.value && typeof fields.value === "object") {
      for (const k of ["organisationId","workspaceId"] as const) {
        if (k in fields.value && fields.value[k] !== this.scope[k]) fail("invalid_input");
      }
    }
    return record;
  }
  async insert(table: CollectionName, fields: Document) {
    await this.tx.collection(table).insertOne(this.record(table,fields));
  }
  async replace(table: CollectionName, id: string, expected: number, fields: Document) {
    const record = this.record(table,{ ...fields,id,revision: expected+1 });
    const replaced = await this.tx.collection(table).replaceOne({ ...this.scope,id,revision: expected },record);
    requireState(replaced.modifiedCount);
  }
  async change(table: CollectionName, previous: { id: string }, value: { id: string }, extra: Document = {}) {
    const row = await this.one(table,{ id: previous.id });
    requireState(row && "value" in row && "revision" in row && same(row.value,previous) && previous.id === value.id);
    await this.replace(table,previous.id,row.revision,{ value,...extra });
  }
}

export async function retainGeneration(rows: KnowledgeRows,documentId: string,revisionId: string | null,includeProduction = true) {
  if (!revisionId) return;
  if (includeProduction) {
    const pointer = await rows.one("retrieval_active",{ id: documentId });
    const active = pointer && await rows.one("retrieval_generations",{ id: pointer.generationId,documentId,revisionId,status: "active" });
    if (active) {
      await rows.replace("retrieval_generations",active.id,active.revision,{ ...active,status: "retained" });
      await rows.tx.collection("retrieval_active").deleteOne({ ...rows.scope,id: documentId,revision: pointer!.revision });
    }
  }
  const pub = await rows.one("knowledge_publications",{ "value.documentId": documentId,"value.revisionId": revisionId });
  const generation = pub && await rows.one("knowledge_generations",{ publicationId: pub.id,status: "active" });
  if (generation) await rows.replace("knowledge_generations",generation.id,generation.revision,{ ...generation,status: "retained" });
}

// One admitted request. Reads and provider work may run between transactions. Both the IAM
// revision and the workspace dependency generation must still match at installation and disclosure.
export class KnowledgeRequest {
  readonly actor: Readonly<Attribution>;
  readonly scope: Scope;
  private dependency: number;
  private readonly disclosureChecks = new Set<(rows: KnowledgeRows) => Promise<void>>();
  private command?: { id: string; operation: string; digest: string };
  async bindCommand(key: string,operation: string,digest: string) {
    const id = fingerprint([this.actor.principalId,this.actor.sessionId,key]);
    this.command = { id,operation,digest };
    const receipt = await this.read(this.actor.workspaceId,r => r.one("knowledge_receipts",{ id }));
    if (!receipt) return null;
    requireState(receipt.principalId === this.actor.principalId && receipt.sessionId === this.actor.sessionId &&
      receipt.command?.operation === operation && receipt.command.digest === digest);
    return receipt.command;
  }
  receiptId(action: string,digest: string) {
    return fingerprint([this.actor,action,digest]);
  }
  get dependencyRevision() { return this.dependency; }
  private expiresAt: number;
  get deadline() { return this.expiresAt; }
  constructor(readonly runtime: MongoInfrastructure, actor: Attribution, readonly clock: Clock,
    readonly iamRevision: number, readonly authorityRevision: number, dependency: number, deadline: number,
    private contentRevision?: number) {
    this.actor = Object.freeze(actorOf(actor));
    this.scope = Object.freeze(tenantOf(actor));
    this.dependency = dependency;
    this.expiresAt = deadline;
  }
  narrow(deadline: number | null) { this.expiresAt = Math.min(this.expiresAt,deadline ?? Infinity); }
  read<T>(ws: string, body: (rows: KnowledgeRows) => Promise<T>) {
    if (ws !== this.actor.workspaceId) fail("not_found");
    return this.runtime.transaction("knowledge-read",tx => body(new KnowledgeRows(tx,this.scope)));
  }
  private live() { if (!(this.clock.now().getTime() < this.deadline)) fail("not_found"); }
  private async fence(tx: TransactionContext, advance: boolean) {
    this.live();
    const state = new IamState(tx,this.actor.organisationId);
    const session = await state.session({ id: this.actor.sessionId,userId: this.actor.principalId },this.clock.now());
    if (!session) fail("not_found");
    await state.fence(this.iamRevision);
    if (githubAcceptanceDatabase.test(tx.databaseName)) {
      const mode = await state.one("workspace_modes",{ workspaceId: this.scope.workspaceId,status: "active",
        dependencyRevision: this.dependency,authorityRevision: this.authorityRevision });
      const content = await gitHubWorkspaceContentRevision(tx,this.scope);
      requireState(mode && content !== undefined && content === this.contentRevision);
      if (advance) await advanceGitHubWorkspaceContent(tx,this.scope,content);
      this.live();
      return;
    }
    const result = await tx.collection("workspace_modes").updateOne({ ...this.scope,schemaVersion: 1,status: "active",
      dependencyRevision: this.dependency,authorityRevision: this.authorityRevision,fence: { $lt: Number.MAX_SAFE_INTEGER } },
    { $inc: { fence: 1,...(advance && { dependencyRevision: 1 }) } });
    requireState(result.modifiedCount && Number.isSafeInteger(this.dependency+Number(advance)));
    this.live();
  }
  fenceRead(tx: TransactionContext) { return this.fence(tx,false); }
  private advanced() {
    if (this.contentRevision === undefined) this.dependency++;
    else this.contentRevision++;
  }
  async retrievalTransaction<T>(operation: string, body: (rows: KnowledgeRows) => Promise<T>, budget?: TransactionBudget) {
    return this.runtime.transaction(operation,async tx => {
      await this.fence(tx,false);
      const result = await body(new KnowledgeRows(tx,this.scope));
      this.live();
      return result;
    },"snapshot",budget);
  }
  requireAtDisclosure(check: (rows: KnowledgeRows) => Promise<void>) { this.disclosureChecks.add(check); }
  async disclose() {
    await this.retrievalTransaction("knowledge-disclosure",async rows => {
      for (const check of this.disclosureChecks) await check(rows);
    });
    this.live();
  }
  async commit<T>(action: string, input: T, events: readonly AuditEvent[], proof: AuthorisationWriteProof,
    success: "created" | "updated", install: (rows: KnowledgeRows, command: T) => Promise<void>,
    result?: { id: string; value: unknown }): Promise<PlatformWriteResult> {
    const command = structuredClone(input), audit = structuredClone(events);
    if (proof.revision !== this.iamRevision || !Number.isFinite(proof.evaluatedAt) ||
      this.clock.now().getTime() < proof.evaluatedAt) return "stale_authorisation";
    this.narrow(proof.validUntil);
    if (audit.some(e => e.organisationId !== this.actor.organisationId || e.workspaceId !== this.actor.workspaceId ||
      e.actorId !== this.actor.principalId)) fail("invalid_input");
    const bound = this.command;
    if (bound && !result) fail("invalid_input");
    const recovery = bound && result ? { operation: bound.operation,digest: bound.digest,resourceId: result.id,resultDigest: fingerprint(result.value) } : null;
    const hash = fingerprint({ action,command,audit });
    const key = bound?.id ?? audit[0]?.id ?? this.receiptId(action,hash);
    try {
      await this.runtime.transaction("knowledge-"+action,async tx => {
        await this.fence(tx,true);
        const rows = new KnowledgeRows(tx,this.scope);
        await install(rows,command);
        for (const event of audit) await appendAudit(tx,event);
        await rows.insert("knowledge_receipts",{ id: key,action,fingerprint: hash,principalId: this.actor.principalId,
          sessionId: this.actor.sessionId,...(recovery && { command: recovery }) });
        this.live();
      });
      this.advanced();
      return success;
    } catch (error) {
      if (error instanceof PersistenceError && error.code === "unknown_outcome") {
        const receipt = await this.runtime.readRecoveryReceipt(tx => new KnowledgeRows(tx,this.scope).one("knowledge_receipts",{ id: key,action,fingerprint: hash,
          principalId: this.actor.principalId,sessionId: this.actor.sessionId }));
        if (receipt) { this.advanced(); await this.disclose(); return success; }
      }
      if (error instanceof PersistenceError && ["duplicate","conflict","write_conflict","transient"].includes(error.code)) return "conflict";
      throw error;
    }
  }
}
