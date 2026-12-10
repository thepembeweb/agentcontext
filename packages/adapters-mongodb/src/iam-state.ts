import type { Document } from "mongodb";
import type { AccountRecord, DurableIdentityState } from "@agentcontext/ports";
import type { AuditEvent, GrantEffect, Organisation, Session, User, Workspace, WorkspaceRole } from "@agentcontext/domain";
import { appendAudit } from "./records";
import { decode, fingerprint, type CollectionName, type Row } from "./schema";
import { classify, fail } from "./errors";
import type { TransactionContext } from "./transaction";
import type { MongoInfrastructure } from "./connection";
import { fenceGitHubOrganisation, githubAcceptanceDatabase } from "./github-iam-fence";

export type ChangeScope = { principalId?: string; sessionId?: string; resourceType?: string; resourceId?: string;
  subjectRole?: string; actions?: readonly string[]; previousRole?: WorkspaceRole; nextRole?: WorkspaceRole;
  grantEffect?: GrantEffect; grantExpiresAt?: string | null;
  connectorPolicyChange?: { previous: Organisation["connectorPolicy"]; next: Organisation["connectorPolicy"] } };
export const usable = (user: User) => user.status === "active" && !user.mustChangePassword;
export const eligible = (user: User) => user.status === "active" || (user.status === "invited" && user.mustChangePassword);
export const liveAt = (now: Date) => ({ revokedAt: null, createdAt: { $lte: now.toISOString() }, expiresAt: { $gt: now.toISOString() } });

export class IamState {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(readonly tx: TransactionContext, readonly organisationId: string) {}
  // Application readers use Promise.all. The driver requires serial commands on a transaction session.
  private read<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.catch(() => {});
    return result;
  }
  one<K extends CollectionName>(name: K, filter: Document): Promise<Row<K> | null> {
    return this.read(async () => {
      const doc = await this.tx.collection(name).findOne({ ...filter, organisationId: this.organisationId });
      return doc ? decode(name,doc) : null;
    });
  }
  list<K extends CollectionName>(name: K, filter: Document) {
    return this.read(async () => (await this.tx.collection(name).list({ ...filter, organisationId: this.organisationId },0))
      .map(doc => decode(name,doc)));
  }
  bounded<K extends CollectionName>(name: K, filter: Document, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) fail("invalid_input");
    return this.read(async () => {
      const rows = await this.tx.collection(name).list({ ...filter, organisationId: this.organisationId },limit+1);
      if (rows.length > limit) fail("invalid_input");
      return rows.map(row => decode(name,row));
    });
  }
  async insert<K extends CollectionName>(name: K, value: unknown) {
    const record = decode(name,value);
    await this.tx.collection(name).insertOne(record);
  }
  async orgRow() {
    const doc = await this.tx.collection("iam_organisations").findOne({ singleton: "organisation", id: this.organisationId });
    return doc ? decode("iam_organisations",doc) : null;
  }
  organisation(): Promise<Organisation | null> {
    return this.read(async () => {
      const row = await this.orgRow();
      if (!row) return null;
      const { singleton: _s, revision: _r, fence: _f, schemaVersion: _v, ...org } = row;
      return org;
    });
  }
  async revision() {
    return this.read(async () => (await this.orgRow())?.revision ?? fail("not_found"));
  }
  async fence(expected: number, advance = false) {
    if (githubAcceptanceDatabase.test(this.tx.databaseName)) {
      // Acquire a real write fence, then compare the protected revision in the same snapshot.
      await fenceGitHubOrganisation(this.tx,this.organisationId);
      if (!advance) {
        if ((await this.orgRow())?.revision !== expected) fail("conflict");
        return;
      }
    }
    const result = await this.tx.collection("iam_organisations").updateOne({ id: this.organisationId, singleton: "organisation",
      schemaVersion: 1, revision: expected, fence: { $lt: Number.MAX_SAFE_INTEGER } },
    { $inc: { fence: 1, ...(advance && { revision: 1 }) } });
    if (!result.modifiedCount || !Number.isSafeInteger(expected + Number(advance))) fail("conflict");
  }
  async change(event: AuditEvent, scope: ChangeScope = {}) {
    if (event.organisationId !== this.organisationId) fail("invalid_input");
    const previousRevision = await this.revision();
    await this.fence(previousRevision,true);
    await this.insert("iam_changes",{ schemaVersion: 1, organisationId: this.organisationId, previousRevision, revision: previousRevision + 1,
      workspaceId: event.workspaceId, principalId: scope.principalId ?? null, sessionId: scope.sessionId ?? null,
      subjectRole: scope.subjectRole ?? null, resourceType: scope.resourceType ?? event.resourceType, resourceId: scope.resourceId ?? event.resourceId,
      actions: scope.actions ?? [], operation: event.action, actorId: event.actorId, timestamp: event.timestamp, auditId: event.id,
      previousRole: scope.previousRole ?? null,nextRole: scope.nextRole ?? null,grantEffect: scope.grantEffect ?? null,grantExpiresAt: scope.grantExpiresAt ?? null,
      ...(scope.connectorPolicyChange && { connectorPolicyChange: scope.connectorPolicyChange }) });
  }
  async account(filter: { id: string } | { email: string }): Promise<AccountRecord | null> {
    const row = await this.one("iam_accounts",filter);
    if (!row) return null;
    const credentialRow = await this.one("iam_credentials",{ userId: row.id });
    if (!credentialRow) fail("invalid_record");
    const { schemaVersion: _a, ...user } = row;
    const { organisationId: _o, schemaVersion: _c, ...credential } = credentialRow;
    return { user, credential };
  }
  async insertAccount({ user, credential }: AccountRecord) {
    if (user.organisationId !== this.organisationId || credential.userId !== user.id) fail("invalid_record");
    await this.insert("iam_accounts",{ ...user, schemaVersion: 1 });
    await this.insert("iam_credentials",{ ...credential, organisationId: this.organisationId, schemaVersion: 1 });
  }
  async workspace(id: string): Promise<Workspace | null> {
    const row = await this.one("iam_workspaces",{ id });
    if (!row) return null;
    const mode = await this.one("workspace_modes",{ workspaceId: id });
    if (!mode) fail("invalid_record");
    const { schemaVersion: _v, nameKey: _key, ...metadata } = row;
    return { ...metadata, status: mode.status, connectorAccessMode: mode.mode };
  }
  async session(filter: Document, now: Date): Promise<Session | null> {
    const row = await this.one("iam_sessions",{ ...filter, ...liveAt(now) });
    if (!row) return null;
    const { schemaVersion: _v, organisationId: _o, ...session } = row;
    return session;
  }
  async insertSession(session: Session) {
    await this.insert("iam_sessions",{ ...session, organisationId: this.organisationId, schemaVersion: 1 });
  }
  async revokeAll(userId: string, now: Date) {
    const filter = { organisationId: this.organisationId, userId, revokedAt: null };
    if (await this.one("iam_sessions",{ ...filter, createdAt: { $gt: now.toISOString() } })) fail("conflict");
    return (await this.tx.collection("iam_sessions").updateMany(filter,{ $set: { revokedAt: now.toISOString() } })).modifiedCount;
  }
  async credential(userId: string, passwordHash: string, now: Date, expected: number) {
    const filter = { organisationId: this.organisationId, userId, credentialVersion: expected };
    const next = decode("iam_credentials",{ ...filter, schemaVersion: 1, credentialVersion: expected+1,
      passwordChangedAt: now.toISOString(), passwordHash });
    if (!(await this.tx.collection("iam_credentials").replaceOne(filter,next)).matchedCount) fail("conflict");
  }
}

export async function bootstrapIdentity(runtime: MongoInfrastructure, snapshot: DurableIdentityState, kind: "bootstrap" | "import") {
  const { organisation,accounts,ownershipAudit } = snapshot;
  const owner = accounts[0];
  if (accounts.length !== 1 || !owner || !usable(owner.user) || owner.user.organisationRole !== "organisation-owner" ||
      organisation.status !== "active" || !ownershipAudit.length || ownershipAudit.some(e => e.organisationId !== organisation.id ||
        e.workspaceId !== null || e.outcome !== "success")) fail("invalid_input");
  const key = { organisationId: organisation.id, principalId: "bootstrap-operator", sessionId: null, operationId: "first-owner" };
  const digest = fingerprint(kind === "import" ? snapshot : { organisationId: organisation.id, email: owner.user.email });
  const run = () => runtime.transaction("iam-bootstrap",async tx => {
    const state = new IamState(tx,organisation.id);
    const existing = await tx.collection("iam_organisations").findOne({ singleton: "organisation" });
    if (existing) {
      const record = await state.one("iam_receipts",key);
      if (record?.fingerprint !== digest || record.operation !== kind) fail("conflict");
      return "already-committed" as const;
    }
    for (const collection of ["iam_accounts","iam_credentials","iam_sessions","iam_memberships","iam_workspaces","iam_grants","iam_receipts","iam_changes"]) {
      if (await tx.collection(collection).count({},1)) fail("conflict");
    }
    await state.insert("iam_organisations",{ ...organisation, singleton: "organisation", schemaVersion: 1, revision: 1, fence: 1 });
    await state.insertAccount(owner);
    for (const event of ownershipAudit) await appendAudit(tx,event);
    const event = ownershipAudit[0]!;
    await state.change(event,{ principalId: owner.user.id });
    await state.insert("iam_receipts",{ ...key, schemaVersion: 1, operation: kind, fingerprint: digest, resourceId: owner.user.id,
      timestamp: event.timestamp });
    return "created" as const;
  });
  try { return await run(); }
  catch (error) { if (classify(error).code !== "duplicate") throw error; return run(); }
}
