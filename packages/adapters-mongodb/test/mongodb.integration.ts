import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { describe,expect,it } from "vitest";
import { MongoInfrastructure } from "../src/connection";
import { applyMigrations,createIndexes,migrationStatus,validateRecords,verifyFoundation,verifyIndexes } from "../src/migrations";
import { conformance } from "./conformance";
import { actor,clock,destination,event,group,original,review,tenant,timestamp,workspace } from "./fixtures";
import { repositories,seed,testDatabase,testSettings } from "./database";
import { decode, type Reviewed } from "../src/schema";
import { advanceWorkspaceRevision } from "../src/records";

describe("MongoDB shared repository conformance",() => conformance(async () => {
  const f = await testDatabase();
  await f.db.collection("workspace_modes").insertOne(workspace);
  const repo = await repositories(f.database,"shared");
  return { audit: repo.audit,save: (g,e) => repo.groups.save(actor,g,e),list: async () => (await repo.groups.page(tenant,64)).items,
    close: async () => { await repo.close(); await f.close(); } };
}));

async function fixture() {
  const f = await testDatabase();
  await seed(f);
  const first = await repositories(f.database,"first");
  const second = await repositories(f.database,"second");
  const digest = await first.migrations.recordReview(actor,review,"assess");
  const confirm = (repo = first, fingerprint = digest) => repo.migrations.confirm(actor,review.plan.id,fingerprint,"confirm");
  const counts = async (committed: boolean) => {
    const n = committed ? 1 : 0, db = f.db;
    for (const [name,total] of Object.entries({ workspace_modes: 1, connector_activations: 2, connector_shares: 1, source_bindings: 1,
      source_binding_versions: 1+n,resource_groups: 1,resource_group_versions: 1+n,migration_reviews: 1,operation_receipts: n })) {
      expect(await db.collection(name).countDocuments(tenant),name).toBe(total);
    }
    expect(await db.collection("audit_events").countDocuments({ ...tenant,action: "connector-migration:commit",outcome: "success" })).toBe(n);
    expect(await db.collection("audit_events").countDocuments({ ...tenant,outcome: { $in: ["denied","failure"] } })).toBe(0);
    expect(await db.collection("workspace_modes").findOne(tenant)).toMatchObject({ revision: 1+n });
    const active = committed ? destination : original;
    expect(await db.collection("connector_activations").find({ ...tenant,status: "active" }).map(c => c.id).toArray()).toEqual([active.connectorId]);
    expect(await db.collection("connector_shares").findOne(tenant)).toMatchObject({ status: committed ? "revoked" : "active",revision: 1+n });
    expect((await db.collection("source_bindings").findOne(tenant))?.value).toMatchObject({ connectorId: active.connectorId,
      currentSnapshotIds: committed ? [] : ["snapshot-original"] });
    expect((await db.collection("resource_groups").findOne(tenant))?.members).toEqual(committed ? [destination] : group.members);
    expect((await db.collection("source_binding_versions").findOne({ ...tenant,revision: 1 }))?.value.connectorId).toBe(original.connectorId);
  };
  return { ...f,first,second,digest,confirm,counts,close: async () => { await first.close(); await second.close(); await f.close(); } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function scenario(name: string, body: (f: Fixture) => Promise<void>) {
  it(name,async () => { const f = await fixture(); try { await body(f); } finally { await f.close(); } });
}
scenario("A H I: competing confirmation and conflicting fingerprints yield one activation and one audit",async f => {
  const [a,b] = await Promise.all([f.confirm(),f.confirm(f.second)]);
  expect(a).toEqual(b);
  expect(await f.confirm()).toEqual(a);
  await f.counts(true);
  await expect(f.confirm(f.second,"different")).rejects.toMatchObject({ code: "conflict" });
  const altered = structuredClone(review);
  altered.plan.mappings[0]!.capabilities = ["write"];
  await expect(f.second.migrations.recordReview(actor,altered,"different")).rejects.toMatchObject({ code: "conflict" });
  await f.counts(true);
});
scenario("B: changed source mode leaves the migration unwritten",async f => {
  await f.db.collection("workspace_modes").updateOne(tenant,{ $set: { mode: "independent" } });
  await expect(f.confirm()).rejects.toMatchObject({ code: "conflict" });
  await f.counts(false);
});
scenario("concurrent conflicting confirmation cannot claim the winning receipt",async f => {
  const results = await Promise.allSettled([f.confirm(),f.confirm(f.second,"different-review")]);
  expect(results[0]?.status).toBe("fulfilled");
  expect(results[1]).toMatchObject({ status: "rejected",reason: { code: "conflict" } });
  await f.counts(true);
});
scenario("C: changed exact binding revision invalidates the reviewed inventory",async f => {
  await f.db.collection("source_bindings").updateOne(tenant,{ $inc: { revision: 1 } });
  await expect(f.confirm()).rejects.toMatchObject({ code: "conflict" });
  await f.counts(false);
});
scenario("D: duplicate version after activation writes aborts every staged change",async f => {
  const initial = await f.db.collection("resource_group_versions").findOne(tenant);
  const { _id: _old, ...record } = initial!;
  await f.db.collection("resource_group_versions").insertOne({ ...record,revision: 2 });
  await expect(f.confirm()).rejects.toMatchObject({ code: "duplicate" });
  expect(await f.db.collection("resource_group_versions").countDocuments(tenant)).toBe(2);
  await f.db.collection("resource_group_versions").deleteOne({ ...tenant,revision: 2 });
  await f.counts(false);
});
scenario("E: collision at success audit aborts the mode CAS, versions, bindings and receipt",async f => {
  await f.first.audit.append(event("first-2"));
  await expect(f.confirm()).rejects.toMatchObject({ code: "duplicate" });
  await f.counts(false);
});
scenario("F G: process exits after commit without acknowledging the request; fresh client recovers attribution",async f => {
  await f.first.close();
  const child = spawn(process.execPath,["--import","tsx",fileURLToPath(new URL("./restart.ts",import.meta.url)),f.database,f.digest],
    { stdio: ["ignore","ignore","pipe"],windowsHide: true });
  let diagnostic = "";
  child.stderr.on("data",chunk => { diagnostic += chunk; });
  const [code] = await once(child,"exit");
  expect(code,diagnostic).toBe(73);
  const fresh = await repositories(f.database,"fresh");
  try {
    const recovered = await fresh.migrations.recover(actor,"attempt");
    expect(await f.confirm(fresh)).toEqual(recovered);
    expect(await f.db.collection("operation_receipts").findOne(tenant)).toMatchObject({ ...actor,requestId: "original-request",fingerprint: f.digest,result: recovered });
    await f.counts(true);
  } finally { await fresh.close(); }
});
scenario("J: receipt recovery checks organisation, workspace, principal, session and current authority",async f => {
  await expect(f.second.migrations.recordReview({ ...actor,sessionId: "foreign" },review,"foreign")).rejects.toMatchObject({ code: "not_found" });
  await f.confirm();
  for (const key of Object.keys(actor)) {
    await expect(f.second.migrations.recover({ ...actor,[key]: "foreign" },"attempt")).rejects.toMatchObject({ code: "not_found" });
  }
  await f.db.collection("workspace_modes").updateOne(tenant,{ $inc: { authorityRevision: 1 } });
  await expect(f.second.migrations.recover(actor,"attempt")).rejects.toMatchObject({ code: "not_found" });
  await f.counts(true);
});
scenario("caller mutation while IAM is pending cannot change the scope of a write or disclosure",async f => {
  const changing = { ...actor };
  const confirmation = f.first.migrations.confirm(changing,"attempt",f.digest,"request");
  changing.sessionId = "foreign";
  expect((await confirmation).status).toBe("completed");
  const recovery = f.second.migrations.recover(changing,"attempt");
  changing.sessionId = actor.sessionId;
  await expect(recovery).rejects.toMatchObject({ code: "not_found" });
  const next = { ...structuredClone(group),id: "new-group" };
  const audit = event("new-group-audit",next);
  const saving = f.first.groups.save(changing,next,audit);
  next.workspaceId = "foreign";
  audit.workspaceId = "foreign";
  expect(await saving).toBe(true);
  expect(await f.db.collection("resource_groups").countDocuments({ ...tenant,id: "new-group" })).toBe(1);
  expect(await f.db.collection("audit_events").findOne({ id: audit.id })).toMatchObject(tenant);
});
scenario("K: revocation already holding the shared write fence wins against confirmation",async f => {
  let locked!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { locked = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const revoke = f.runtime.transaction("fixture-revoke",async tx => {
    await advanceWorkspaceRevision(tx,tenant,"authorityRevision",1);
    locked(); await resume;
  });
  await entered;
  const denied = expect(f.confirm(f.second)).rejects.toMatchObject({ code: "not_found" });
  release();
  await Promise.all([revoke, denied]);
  await f.counts(false);
});
scenario("two clients updating one expected group revision produce one new immutable version",async f => {
  const proposals = [f.first,f.second].map((r,i) => {
    const next = { ...group,name: "Edit "+i,revision: 2 };
    return r.groups.save(actor,next,event("group-edit-"+i,next));
  });
  expect((await Promise.all(proposals)).sort()).toEqual([false,true]);
  expect(await f.db.collection("resource_group_versions").countDocuments(tenant)).toBe(2);
  expect(await f.db.collection("resource_group_versions").findOne({ ...tenant,revision: 1 })).toMatchObject(group);
  expect(await f.db.collection("audit_events").countDocuments({ ...tenant,action: "resource-group:edit" })).toBe(1);
});
scenario("bounded pagination with tied timestamps, archived records, insertions and foreign cursors",async f => {
  for (const id of ["b","d"]) {
    const next = { ...group,id };
    expect(await f.first.groups.save(actor,next,event("create-"+id,next))).toBe(true);
  }
  const page = await f.first.groups.page(tenant,1);
  expect(page.items.map(x => x.id)).toEqual(["b"]);
  const added = { ...group,id: "a" };
  await f.second.groups.save(actor,added,event("add",added));
  const archived = { ...group,id: "d",status: "archived" as const,revision: 2 };
  await f.second.groups.save(actor,archived,event("archive",archived));
  expect((await f.first.groups.page(tenant,2,page.next!)).items.map(x => [x.id,x.status])).toEqual([["d","archived"],["group","active"]]);
  await expect(f.first.groups.page({ ...tenant,workspaceId: "other" },2,page.next!)).rejects.toMatchObject({ code: "invalid_input" });
  await expect(f.first.groups.page(tenant,2,"bad")).rejects.toMatchObject({ code: "invalid_input" });
});
it("schema migration is atomic, repeatable and serialized between independent clients",async () => {
  const f = await testDatabase(false);
  const other = await MongoInfrastructure.open(testSettings(f.database));
  try {
    await Promise.all([applyMigrations(f.runtime,clock),applyMigrations(other,clock)]);
    await applyMigrations(other,clock);
    expect((await migrationStatus(f.db))?.applied.map(m => m.version)).toEqual([1,2,3,4,5,6,7,8,9,10,11,12,13,14]);
    await verifyFoundation(f.db);
    await f.db.collection("schema_control").updateOne({},{ $set: { "applied.0.checksum": "changed" } });
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "migration_failed" });
  } finally { await other.close(); await other.close(); await f.close(); }
});
it("rejects malformed legacy data, future versions and incompatible existing indexes",async () => {
  const f = await testDatabase(false);
  try {
    await f.db.collection("resource_groups").insertOne({ ...group,schemaVersion: 2 });
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "unsupported_schema" });
    expect(await migrationStatus(f.db)).toMatchObject({ outcome: "failed",applied: [] });
    await f.db.collection("resource_groups").updateOne({},{ $set: { schemaVersion: 1,revision: 0 } });
    await expect(validateRecords(f.db)).rejects.toMatchObject({ code: "invalid_record" });
    await f.db.collection("resource_groups").deleteMany(tenant);
    await f.db.collection("resource_groups").createIndex({ id: 1 },{ name: "resource_groups_identity" });
    await expect(applyMigrations(f.runtime,clock)).rejects.toMatchObject({ code: "incompatible_index" });
    expect(await f.db.collection("resource_groups").indexExists("resource_groups_identity")).toBe(true);
    await f.db.collection("resource_groups").dropIndex("resource_groups_identity");
    await createIndexes(f.db);
    await applyMigrations(f.runtime,clock);
    await verifyIndexes(f.db);
  } finally { await f.close(); }
});
scenario("reverse migration activates a managed share and appends the exact immutable reviewed profile",async f => {
  await f.confirm();
  await f.db.collection("connector_activations").updateOne({ ...tenant,id: original.connectorId },{ $set: { status: "staged" },$inc: { revision: 1 } });
  await f.db.collection("connector_shares").updateOne(tenant,{ $set: { status: "staged" },$inc: { revision: 1 } });
  const profile = { ...tenant,schemaVersion: 1,id: "agent",revision: 1,value: { ...tenant,id: "agent",name: "Agent",description: "",
    status: "active",currentVersionId: "v1",createdBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp } };
  const old = { id: "v1",agentProfileId: "agent",version: 1,archetype: { id: "workflow",version: 1 },skills: [],tools: [],
    modelConfiguration: { providerId: "scripted",modelId: "model",maxOutputTokens: 128 },knowledgeScopes: [],policyReferences: [],
    executionLimits: { maxSteps: 12,maxToolInvocations: 4,maxDurationMs: 8000,maxRetries: 0 },createdAt: timestamp,createdBy: actor.principalId,
    sourceTemplate: { id: "template",version: 1 },connectorBindings: [{ mode: "independent" as const,connectorId: destination.connectorId,resourceIds: ["sample"],requiredCapabilities: ["read"] }] };
  await f.db.collection("profile_bindings").insertOne(decode("profile_bindings",profile));
  await f.db.collection("profile_versions").insertOne(decode("profile_versions",{ ...tenant,schemaVersion: 1,value: old }));
  const next = { ...old,id: "v2",version: 2,connectorBindings: [{ ...old.connectorBindings[0]!,connectorId: original.connectorId,mode: "managed" as const }] };
  const reverse: Reviewed = { ...structuredClone(review),workspaceRevision: 2,dependencyRevision: 2,
    connectors: [{ id: original.connectorId,revision: 3 },{ id: destination.connectorId,revision: 2 }],shares: [{ id: "share",revision: 3 }],
    sources: [{ id: "source",revision: 2 }],groups: [{ id: group.id,revision: 2 }],profiles: [{ id: "agent",revision: 1 }],profileVersions: [next],
    plan: { ...review.plan,id: "reverse",from: "independent",to: "managed",profiles: ["Agent"],mappings: [{ source: destination,destination: original,capabilities: ["read"] }],
      groups: [{ ...review.plan.groups[0]!,mappedDestinations: [original],mergedMembers: 0 }] } };
  const hash = await f.second.migrations.recordReview(actor,reverse,"reverse-review");
  await f.second.migrations.confirm(actor,"reverse",hash,"reverse-confirm");
  expect(await f.db.collection("profile_versions").countDocuments(tenant)).toBe(2);
  expect((await f.db.collection("profile_versions").findOne({ ...tenant,"value.id": "v1" }))?.value).toEqual(old);
  expect((await f.db.collection("profile_versions").findOne({ ...tenant,"value.id": "v2" }))?.value).toEqual(next);
  expect((await f.db.collection("profile_bindings").findOne(tenant))?.value.currentVersionId).toBe("v2");
  expect(await f.db.collection("connector_shares").findOne(tenant)).toMatchObject({ status: "active",revision: 4 });
});
