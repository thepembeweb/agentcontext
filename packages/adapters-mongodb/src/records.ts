import type { ClientSession, Db } from "mongodb";
import type { AuditEvent, ResourceGroup } from "@agentcontext/domain";
import { groupLimits } from "@agentcontext/domain";
import type { AuditEventRepository, Clock } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import { classify, fail, safe } from "./errors";
import { attribution, decode, groupValue, id, parse, revision, scope, type Attribution, type Row, type Scope } from "./schema";

export const tenantOf = (a: Scope): Scope => parse(scope,{ organisationId: a.organisationId, workspaceId: a.workspaceId });
export const actorOf = (a: Attribution): Attribution => parse(attribution,{ ...tenantOf(a), principalId: a.principalId, sessionId: a.sessionId });

/** Call in the same transaction as IAM revocation, or as a change in the reviewed dependency set. */
export async function advanceWorkspaceRevision(db: Db, session: ClientSession, tenant: Scope,
  field: "authorityRevision" | "dependencyRevision", expected: number) {
  if (!session.inTransaction() || !revision.safeParse(expected + 1).success || !revision.safeParse(expected).success) fail("invalid_input");
  const result = await db.collection("workspace_modes").updateOne({ ...tenantOf(tenant),schemaVersion: 1,[field]: expected },
    { $inc: { [field]: 1 } },{ session });
  if (!result.modifiedCount) fail("conflict");
}

// Composition obtains this from current IAM and authenticated session state, never from request data.
export interface Authority {
  evaluate(actor: Attribution, intent: "group-write" | "migration-review" | "migration-confirm" | "migration-recover",
    resourceId: string): Promise<{ revision: number; validUntil: number } | null>;
}
export class WriteBoundary {
  constructor(readonly runtime: MongoInfrastructure, readonly clock: Clock, private readonly iam: Authority) {}
  async authorized<T>(who: Attribution, intent: Parameters<Authority["evaluate"]>[1], resourceId: string,
    body: (session: ClientSession, workspace: Row<"workspace_modes">) => Promise<T>) {
    const actor = actorOf(who);
    parse(id,resourceId);
    const proof = await this.iam.evaluate(actor,intent,resourceId);
    if (!proof || !revision.safeParse(proof.revision).success || !Number.isSafeInteger(proof.validUntil)) fail("not_found");
    const live = () => this.clock.now().getTime() < proof.validUntil;
    return this.runtime.transaction(intent,async session => {
      if (!live()) fail("not_found");
      const row = await this.runtime.db.collection("workspace_modes").findOneAndUpdate({
        ...tenantOf(actor), schemaVersion: 1, status: "active", authorityRevision: proof.revision, fence: { $lt: Number.MAX_SAFE_INTEGER }
      },{ $inc: { fence: 1 } },{ session, returnDocument: "after" });
      if (!row) fail("not_found");
      const result = await body(session,decode("workspace_modes",row));
      if (!live()) fail("not_found");
      return result;
    });
  }
}
export async function appendAudit(db: Db, event: AuditEvent, session: ClientSession) {
  const record = decode("audit_events",{ ...event, schemaVersion: 1 });
  await db.collection("audit_events").insertOne(record,{ session });
}
function auditValue(row: unknown): AuditEvent {
  const { schemaVersion: _schema, ...event } = decode("audit_events",row);
  return event;
}
export class MongoAuditEvents implements AuditEventRepository {
  constructor(private readonly runtime: MongoInfrastructure) {}
  append(event: AuditEvent) { return this.runtime.transaction("audit-append",s => appendAudit(this.runtime.db,event,s)); }
  listByOrganisation(organisationId: string) {
    return safe(async () => this.runtime.db.collection("audit_events").find({ organisationId: parse(id,organisationId) })
      .sort({ timestamp: 1,id: 1 }).map(auditValue).toArray());
  }
}
export async function replaceGroup(db: Db, group: ResourceGroup, session: ClientSession) {
  const next = decode("resource_groups",{ ...group, schemaVersion: 1 });
  const scoped = tenantOf(next);
  if (next.revision === 1) {
    if (next.status !== "active" || await db.collection("resource_groups").countDocuments(scoped,{ session,limit: groupLimits.groups }) >= groupLimits.groups) fail("conflict");
    try { await db.collection("resource_groups").insertOne(next,{ session }); }
    catch (error) { if (classify(error).code === "duplicate") fail("conflict"); throw error; }
  } else {
    const filter = { ...scoped, id: next.id, schemaVersion: 1, revision: next.revision - 1, status: "active" };
    const old = await db.collection("resource_groups").findOne(filter,{ session });
    if (!old) fail("conflict");
    const previous = decode("resource_groups",old);
    if (previous.createdAt !== next.createdAt || previous.createdBy !== next.createdBy) fail("conflict");
    if (!(await db.collection("resource_groups").replaceOne(filter,next,{ session })).modifiedCount) fail("conflict");
  }
  await db.collection("resource_group_versions").insertOne(next,{ session });
}
export class MongoResourceGroups {
  constructor(private readonly boundary: WriteBoundary) {}
  async save(authenticated: Attribution, candidate: ResourceGroup, proposedAudit: AuditEvent) {
    const actor = actorOf(authenticated);
    const group = structuredClone(candidate);
    const event = structuredClone(proposedAudit);
    if (group.organisationId !== actor.organisationId || group.workspaceId !== actor.workspaceId ||
      event.organisationId !== group.organisationId || event.workspaceId !== group.workspaceId || event.actorId !== actor.principalId ||
      !groupValue.safeParse(group).success) return false;
    const action = group.revision === 1 ? "create" : group.status === "archived" ? "archive" : "edit";
    if (event.action !== "resource-group:"+action || event.resourceType !== "workspace" || event.resourceId !== group.workspaceId ||
        event.metadata.correlationId !== group.id || event.metadata.connectorAccessRevision !== group.revision || event.outcome !== "success") return false;
    try {
      return await this.boundary.authorized(actor,"group-write",group.id,async (session,w) => {
        const db = this.boundary.runtime.db;
        await replaceGroup(db,group,session);
        await advanceWorkspaceRevision(db,session,w,"dependencyRevision",w.dependencyRevision);
        await appendAudit(db,event,session);
        return true;
      });
    } catch (e) { if (classify(e).code === "conflict") return false; throw e; }
  }
  // Internal scoped repository read. Application authorizes and filters members before disclosure.
  page(tenant: Scope, limit: number, after?: string) {
    return safe(async () => {
      const owner = tenantOf(tenant);
      if (!Number.isInteger(limit) || limit < 1 || limit > groupLimits.groups) fail("invalid_input");
      let last: string | undefined;
      if (after !== undefined) {
        try {
          if (after.length > 4096) fail("invalid_input");
          const encoded = Buffer.from(after,"base64url");
          if (encoded.toString("base64url") !== after) fail("invalid_input");
          const c = scope.extend({ id }).parse(JSON.parse(encoded.toString()));
          if (c.organisationId !== owner.organisationId || c.workspaceId !== owner.workspaceId) fail("invalid_input");
          last = c.id;
        } catch { fail("invalid_input"); }
      }
      const rows = await this.boundary.runtime.db.collection("resource_groups").find({ ...owner,...(last && { id: { $gt: last } }) })
        .sort({ id: 1 }).limit(limit+1).map(row => {
          const { schemaVersion: _schema,...group } = decode("resource_groups",row); return group;
        }).toArray();
      const items = rows.slice(0,limit);
      return { items, next: rows.length > limit ? Buffer.from(JSON.stringify({ ...owner,id: items[limit-1]!.id })).toString("base64url") : null };
    });
  }
}
