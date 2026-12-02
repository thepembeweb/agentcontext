import { BSON, type ClientSession, type Db } from "mongodb";
import { groupLimits, managedSourceResource, mappedGroup, memberKey, type AuditEvent, type GroupMember, type MigrationPlan } from "@agentcontext/domain";
import type { IdGenerator } from "@agentcontext/ports";
import { fail } from "./errors";
import { appendAudit, actorOf, replaceGroup, tenantOf, WriteBoundary } from "./records";
import { decode, fingerprint, id, parse, reviewed, type Attribution, type Reviewed, type Row, type Scope } from "./schema";

type Inventory = "connector_activations" | "connector_shares" | "source_bindings" | "resource_groups" | "profile_bindings";
async function loadRows<K extends Inventory>(db: Db, name: K, scope: Scope, stamps: Reviewed["groups"], session: ClientSession) {
  const rows = await db.collection(name).find(scope,{ session }).sort({ id: 1 }).limit(groupLimits.choices+1).map(row => decode(name,row)).toArray();
  const expected = new Map(stamps.map(s => [s.id,s.revision]));
  if (rows.length !== expected.size || rows.some(row => expected.get(row.id) !== row.revision)) fail("conflict");
  return rows;
}
function audit(actor: Attribution, plan: MigrationPlan, eventId: string, requestId: string, timestamp: string, commit: boolean): AuditEvent {
  return { id: eventId, ...tenantOf(actor), actorId: actor.principalId, action: commit ? "connector-migration:commit" : "connector-migration:assess",
    resourceType: "workspace", resourceId: actor.workspaceId, outcome: "success", requestId, timestamp,
    metadata: { correlationId: plan.id, previousConnectorAccessMode: plan.from, connectorAccessMode: plan.to,
      connectorAccessRevision: plan.revision + (commit ? 1 : 0) } };
}
function current(workspace: Row<"workspace_modes">, review: Reviewed, now: number) {
  if (workspace.mode !== review.plan.from || workspace.revision !== review.workspaceRevision ||
      workspace.dependencyRevision !== review.dependencyRevision || workspace.generation !== review.plan.generation ||
      workspace.authorityRevision !== review.authorityRevision || now >= review.plan.expiresAt) fail("conflict");
}
function reviewGroups(groups: Row<"resource_groups">[], plan: MigrationPlan, destinations: Map<string,GroupMember>, now: string) {
  const summaries: MigrationPlan["groups"] = [];
  const replacements = [];
  for (const group of groups) {
    if (group.status !== "active") continue;
    const mapped = mappedGroup(group,destinations,plan.groupAction);
    if (!mapped) continue;
    summaries.push(mapped.summary);
    if (plan.groupAction !== "retain") replacements.push({ ...group, revision: group.revision+1, updatedAt: now, members: mapped.members });
  }
  const ordered = (items: MigrationPlan["groups"]) => [...items].sort((a,b) => a.id.localeCompare(b.id));
  if (fingerprint(ordered(summaries)) !== fingerprint(ordered(plan.groups))) fail("conflict");
  return replacements;
}

async function activate(db: Db, review: Reviewed, timestamp: string, session: ClientSession) {
  const tenant = tenantOf(review);
  const { plan } = review;
  const connectors = await loadRows(db,"connector_activations",tenant,review.connectors,session);
  const shares = await loadRows(db,"connector_shares",tenant,review.shares,session);
  const bindings = await loadRows(db,"source_bindings",tenant,review.sources,session);
  const groups = await loadRows(db,"resource_groups",tenant,review.groups,session);
  const byId = new Map(connectors.map(c => [c.id,c]));
  const destinations = new Map<string,GroupMember>();
  const destIds = new Set<string>();
  const destResources = new Set<string>();
  for (const mapping of plan.mappings) {
    const key = memberKey(mapping.source);
    const old = byId.get(mapping.source.connectorId), next = byId.get(mapping.destination.connectorId);
    const source = old?.resources.find(r => memberKey(r.member) === key);
    const destKey = memberKey(mapping.destination);
    const destination = next?.resources.find(r => memberKey(r.member) === destKey);
    if (!old || !next || old.originId !== next.originId || old.mode !== plan.from || old.status !== "active" ||
      next.mode !== plan.to || next.status !== "staged" || !source || !destination || destinations.has(key) ||
      memberKey({ ...mapping.source,connectorId: next.id }) !== destKey ||
      fingerprint([...source.capabilities].sort()) !== fingerprint([...mapping.capabilities].sort()) ||
      fingerprint([...destination.capabilities].sort()) !== fingerprint([...mapping.capabilities].sort())) fail("conflict");
    destinations.set(key,mapping.destination);
    destResources.add(destKey);
    destIds.add(next.id);
  }
  const active = connectors.filter(c => c.status === "active");
  if (active.some(c => c.mode !== plan.from || c.resources.some(r => !destinations.has(memberKey(r.member)))) ||
      connectors.some(c => destIds.has(c.id) && c.resources.some(r => !destResources.has(memberKey(r.member))))) fail("conflict");
  const changed = [...active,...connectors.filter(c => destIds.has(c.id))];
  for (const c of changed) {
    const target = destIds.has(c.id);
    const result = await db.collection("connector_activations").updateOne({ ...tenant,id: c.id, schemaVersion: 1,revision: c.revision,status: c.status },
      { $set: { status: target ? "active" : "retired", revision: parseRevision(c.revision + 1) } },{ session });
    if (!result.modifiedCount) fail("conflict");
    if (c.mode !== "managed") continue;
    const share = shares.find(s => s.connectorId === c.id);
    if (!share || share.status !== (target ? "staged" : "active")) fail("conflict");
    const updated = await db.collection("connector_shares").updateOne({ ...tenant,id: share.id,revision: share.revision,status: share.status },
      { $set: { status: target ? "active" : "revoked", revision: parseRevision(share.revision + 1) } },{ session });
    if (!updated.modifiedCount) fail("conflict");
  }
  if (shares.some(s => s.status === "active" && !active.some(c => c.id === s.connectorId && c.mode === "managed"))) fail("conflict");
  const names: string[] = [];
  for (const row of bindings) {
    const value = row.value;
    if (!value.connectorId) continue;
    const exact = managedSourceResource(value);
    const mapped = exact && plan.mappings.find(m => m.source.connectorId === value.connectorId &&
      m.source.kind === exact.kind && m.source.providerResourceId === exact.providerResourceId);
    if (!mapped) fail("conflict");
    names.push(value.name);
    const next = decode("source_bindings",{ ...row, revision: row.revision + 1, value: { ...value, connectorId: mapped.destination.connectorId,
      updatedAt: timestamp, syncStatus: "not-synced", currentSnapshotIds: [], lastSyncedAt: null,lastSuccessfulSyncAt: null } });
    await db.collection("source_binding_versions").insertOne({ ...next },{ session });
    const updated = await db.collection("source_bindings").replaceOne({ ...tenant,id: row.id, revision: row.revision },next,{ session });
    if (!updated.modifiedCount) fail("conflict");
  }
  if (fingerprint(names.sort()) !== fingerprint([...plan.sources].sort())) fail("conflict");
  await activateProfiles(db,review,session);
  for (const group of reviewGroups(groups,plan,destinations,timestamp)) await replaceGroup(db,group,session);
}

async function activateProfiles(db: Db, review: Reviewed, session: ClientSession) {
  const { plan } = review, tenant = tenantOf(review);
  const profiles = await loadRows(db,"profile_bindings",tenant,review.profiles,session);
  const eligible = profiles.filter(p => p.value.currentVersionId !== null && p.value.status !== "disabled");
  if (fingerprint(eligible.map(p => p.value.name).sort()) !== fingerprint([...plan.profiles].sort()) ||
      eligible.length !== review.profileVersions.length) fail("conflict");
  for (const p of eligible) {
    const next = review.profileVersions.find(v => v.agentProfileId === p.id);
    const existing = await db.collection("profile_versions").findOne({ ...tenant,"value.agentProfileId": p.id,"value.id": p.value.currentVersionId },{ session });
    if (!existing || !next || next.createdBy !== review.principalId) fail("conflict");
    const old = decode("profile_versions",existing).value;
    const destinations = new Map<string,string>();
    const connectorBindings = old.connectorBindings.map(b => {
      const candidates = plan.mappings.filter(m => m.source.connectorId === b.connectorId);
      const target = candidates[0]?.destination.connectorId;
      if (!target || b.mode !== plan.from || candidates.some(m => m.destination.connectorId !== target) ||
          b.resourceIds.some(id => !candidates.some(m => m.source.providerResourceId === id &&
            (!b.regions || (m.source.region && b.regions.includes(m.source.region))) &&
            b.requiredCapabilities.every(c => m.capabilities.includes(c))))) fail("conflict");
      destinations.set(b.connectorId,target);
      return { ...b,connectorId: target,mode: plan.to };
    });
    const tools = old.tools.map(t => {
      if (!t.connectorId) return t;
      const id = destinations.get(t.connectorId);
      if (!id) fail("conflict");
      return { ...t,connectorId: id };
    });
    const expected = { ...old,id: next.id,version: old.version + 1,createdAt: next.createdAt,createdBy: review.principalId,tools,connectorBindings };
    if (fingerprint(expected) !== fingerprint(next)) fail("conflict");
    await db.collection("profile_versions").insertOne(decode("profile_versions",{ ...tenant,schemaVersion: 1,value: next }),{ session });
    const updated = await db.collection("profile_bindings").updateOne({ ...tenant,id: p.id,revision: p.revision,"value.currentVersionId": old.id },
      { $set: { revision: parseRevision(p.revision+1),"value.currentVersionId": next.id,"value.updatedAt": next.createdAt } },{ session });
    if (!updated.modifiedCount) fail("conflict");
  }
}
function parseRevision(value: number) { if (!Number.isSafeInteger(value)) fail("conflict"); return value; }

export class MongoConnectorMigrations {
  constructor(private readonly boundary: WriteBoundary, private readonly ids: IdGenerator) {}
  async recordReview(authenticated: Attribution, input: Reviewed, requestId: string) {
    const review = parse(reviewed,input), actor = actorOf(authenticated), plan = review.plan;
    if (fingerprint(actor) !== fingerprint(actorOf(review))) fail("not_found");
    if (BSON.calculateObjectSize(review) > 8 * 1024 * 1024) fail("invalid_input");
    const eventId = this.ids.next("audit"), digest = fingerprint(review);
    return this.boundary.authorized(actor,"migration-review",plan.id,async (session,w) => {
      const db = this.boundary.runtime.db, now = this.boundary.clock.now();
      const existing = await db.collection("migration_reviews").findOne({ ...actor,operationId: plan.id },{ session });
      if (existing) {
        if (decode("migration_reviews",existing).fingerprint !== digest) fail("conflict");
        return digest;
      }
      current(w,review,now.getTime());
      if (plan.expiresAt > now.getTime() + 600000) fail("invalid_input");
      const record = decode("migration_reviews",{ ...actor,schemaVersion: 1, operationId: plan.id, fingerprint: digest, createdAt: now.toISOString(), review });
      await db.collection("migration_reviews").insertOne(record,{ session });
      await appendAudit(db,audit(actor,plan,eventId,requestId,now.toISOString(),false),session);
      return digest;
    });
  }

  private async receipt(actor: Attribution, operationId: string, session: ClientSession) {
    const row = await this.boundary.runtime.db.collection("operation_receipts").findOne({ ...actorOf(actor),operationId },{ session });
    if (!row) return null;
    const receipt = decode("operation_receipts",row);
    if (this.boundary.clock.now().getTime() >= receipt.recoverUntil) fail("not_found");
    return receipt;
  }
  recover(authenticated: Attribution, operationId: string) {
    const actor = actorOf(authenticated);
    return this.boundary.authorized(actor,"migration-recover",operationId,async session => {
      const receipt = await this.receipt(actor,operationId,session);
      if (!receipt) fail("not_found");
      return receipt.result;
    });
  }
  confirm(authenticated: Attribution, operationId: string, digest: string, requestId: string) {
    const actor = actorOf(authenticated);
    parse(id,requestId);
    const eventId = this.ids.next("audit");
    return this.boundary.authorized(actor,"migration-confirm",operationId,async (session,workspace) => {
      const previous = await this.receipt(actor,operationId,session);
      if (previous) {
        if (previous.fingerprint !== digest) fail("conflict");
        return previous.result;
      }
      const db = this.boundary.runtime.db, tenant = tenantOf(actor);
      const row = await db.collection("migration_reviews").findOne({ ...actorOf(actor),operationId },{ session });
      if (!row) fail("not_found");
      const record = decode("migration_reviews",row);
      if (record.fingerprint !== digest) fail("conflict");
      const { review } = record, { plan } = review, now = this.boundary.clock.now();
      current(workspace,review,now.getTime());
      const timestamp = now.toISOString();
      await activate(db,review,timestamp,session);
      const result = await db.collection("workspace_modes").updateOne({ ...tenant, mode: plan.from, revision: review.workspaceRevision,
        dependencyRevision: review.dependencyRevision, authorityRevision: review.authorityRevision, generation: plan.generation },
        { $set: { mode: plan.to, revision: parseRevision(workspace.revision+1), dependencyRevision: parseRevision(workspace.dependencyRevision+1) } },{ session });
      if (!result.modifiedCount || this.boundary.clock.now().getTime() >= plan.expiresAt) fail("conflict");
      const event = audit(actor,plan,eventId,requestId,timestamp,true);
      await appendAudit(db,event,session);
      const terminal = decode("operation_receipts",{ ...actorOf(actor),operationId,schemaVersion: 1, operationType: "connector-migration:commit",
        fingerprint: digest, requestId, createdAt: record.createdAt, completedAt: timestamp,recoverUntil: plan.expiresAt+86400000,
        result: { ...plan, status: "completed", revision: plan.revision+1,auditId: eventId,mappings: [],profiles: [],groups: [],sources: [] } });
      await db.collection("operation_receipts").insertOne(terminal,{ session });
      return terminal.result;
    });
  }
}
