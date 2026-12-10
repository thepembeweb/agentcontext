import type { TransactionContext } from "./transaction";
import type { Document } from "mongodb";
import type { AuditEvent, ResourceGroup } from "@agentcontext/domain";
import { groupLimits } from "@agentcontext/domain";
import type { AuditEventRepository, Clock } from "@agentcontext/ports";
import type { MongoInfrastructure } from "./connection";
import { classify, fail, safe } from "./errors";
import { advanceGitHubWorkspaceContent, fenceGitHubOrganisation, githubAcceptanceDatabase, gitHubWorkspaceContentRevision } from "./github-iam-fence";
import { attribution, decode, groupValue, id, parse, revision, scope, type Attribution, type Reviewed, type Row, type Scope } from "./schema";

export const tenantOf = (a: Scope): Scope => parse(scope,{ organisationId: a.organisationId, workspaceId: a.workspaceId });
export const actorOf = (a: Attribution): Attribution => parse(attribution,{ ...tenantOf(a), principalId: a.principalId, sessionId: a.sessionId });

/** The GitHub caller already holds the organisation lock acquired with its IAM proof. */
export async function lockWorkspaceMode(tx: TransactionContext,tenant: Scope,constraints: Document = {}) {
  const scope = tenantOf(tenant);
  const modes = tx.collection("workspace_modes");
  const filter = { ...constraints,...scope,schemaVersion: 1,fence: { $lt: Number.MAX_SAFE_INTEGER } };
  if (githubAcceptanceDatabase.test(tx.databaseName)) return modes.findOne(filter);
  return modes.updateAndRead(filter,{ $inc: { fence: 1 } });
}

/** Call in the same transaction as IAM revocation, or as a change in the reviewed dependency set. */
export async function advanceWorkspaceRevision(tx: TransactionContext, tenant: Scope,
  field: "authorityRevision" | "dependencyRevision", expected: number) {
  if (!revision.safeParse(expected + 1).success || !revision.safeParse(expected).success) fail("invalid_input");
  if (githubAcceptanceDatabase.test(tx.databaseName)) await fenceGitHubOrganisation(tx,tenant.organisationId);
  const result = await tx.collection("workspace_modes").updateOne({ ...tenantOf(tenant),schemaVersion: 1,[field]: expected },
    { $inc: { [field]: 1 } });
  if (!result.modifiedCount) fail("conflict");
}

// Composition obtains this from current IAM and authenticated session state, never from request data.
export interface Authority {
  evaluate(actor: Attribution, intent: "group-write" | "migration-review" | "migration-confirm" | "migration-recover",
    resourceId: string, target?: ResourceGroup | Reviewed): Promise<{
      revision: number; validUntil: number; organisationRevision?: number; fence?(tx: TransactionContext): Promise<void>
    } | null>;
}
export class WriteBoundary {
  constructor(readonly runtime: MongoInfrastructure, readonly clock: Clock, private readonly iam: Authority) {}
  async authorized<T>(who: Attribution, intent: Parameters<Authority["evaluate"]>[1], resourceId: string,
    body: (tx: TransactionContext, workspace: Row<"workspace_modes">, organisationRevision?: number) => Promise<T>,
    target?: ResourceGroup | Reviewed) {
    const actor = actorOf(who);
    parse(id,resourceId);
    const proof = await this.iam.evaluate(actor,intent,resourceId,target);
    if (!proof || !revision.safeParse(proof.revision).success || !Number.isSafeInteger(proof.validUntil)) fail("not_found");
    const live = () => this.clock.now().getTime() < proof.validUntil;
    return this.runtime.transaction(intent,async tx => {
      if (!live()) fail("not_found");
      if (!proof.fence && githubAcceptanceDatabase.test(tx.databaseName)) fail("not_found");
      await proof.fence?.(tx);
      const row = await lockWorkspaceMode(tx,actor,{ status: "active",authorityRevision: proof.revision });
      if (!row) fail("not_found");
      const result = await body(tx,decode("workspace_modes",row),proof.organisationRevision);
      if (!live()) fail("not_found");
      return result;
    });
  }
}
export async function appendAudit(tx: TransactionContext, event: AuditEvent) {
  const record = decode("audit_events",{ ...event, schemaVersion: 1 });
  await tx.collection("audit_events").insertOne(record);
}
function auditValue(row: unknown): AuditEvent {
  const { schemaVersion: _schema, ...event } = decode("audit_events",row);
  return event;
}
export class MongoAuditEvents implements AuditEventRepository {
  constructor(private readonly runtime: MongoInfrastructure) {}
  append(event: AuditEvent) { return this.runtime.transaction("audit-append",tx => appendAudit(tx,event)); }
  listByOrganisation(organisationId: string) {
    return safe(async () => this.runtime.db.collection("audit_events").find({ organisationId: parse(id,organisationId) })
      .sort({ timestamp: 1,id: 1 }).map(auditValue).toArray());
  }
}
export async function replaceGroup(tx: TransactionContext, group: ResourceGroup) {
  const next = decode("resource_groups",{ ...group, schemaVersion: 1 });
  const scoped = tenantOf(next);
  if (next.revision === 1) {
    if (next.status !== "active" || await tx.collection("resource_groups").count(scoped,groupLimits.groups) >= groupLimits.groups) fail("conflict");
    try { await tx.collection("resource_groups").insertOne(next); }
    catch (error) { if (classify(error).code === "duplicate") fail("conflict"); throw error; }
  } else {
    const filter = { ...scoped, id: next.id, schemaVersion: 1, revision: next.revision - 1, status: "active" };
    const old = await tx.collection("resource_groups").findOne(filter);
    if (!old) fail("conflict");
    const previous = decode("resource_groups",old);
    if (previous.createdAt !== next.createdAt || previous.createdBy !== next.createdBy) fail("conflict");
    if (!(await tx.collection("resource_groups").replaceOne(filter,next)).modifiedCount) fail("conflict");
  }
  await tx.collection("resource_group_versions").insertOne(next);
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
      return await this.boundary.authorized(actor,"group-write",group.id,async (tx,w) => {
        await replaceGroup(tx,group);
        const content = await gitHubWorkspaceContentRevision(tx,w);
        if (content === undefined) await advanceWorkspaceRevision(tx,w,"dependencyRevision",w.dependencyRevision);
        else await advanceGitHubWorkspaceContent(tx,w,content);
        await appendAudit(tx,event);
        return true;
      },group);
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
