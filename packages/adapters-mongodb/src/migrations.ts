import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { materialView,metadataPipeline } from "./secret-format";
import { credentialIndexes } from "./credential-schema";
import { taskDeliveryIndexes, taskIndexes } from "./task-schema";
import type { Db, IndexDescriptionInfo } from "mongodb";
import { knowledgeIndexes } from "./knowledge-schema";
import { retrievalIndexes } from "./retrieval-schema";
import type { TransactionContext } from "./transaction";
import { z } from "zod";
import type { Clock } from "@agentcontext/ports";
import { type MongoInfrastructure } from "./connection";
import { classify, fail, safe } from "./errors";
import { executionIndexes } from "./execution-schema";
import { suspensionIndex } from "./suspension-recovery";
import { outboxIndexes } from "./outbox-schema";
import { decode, fingerprint, parse, revision, schemas, type CollectionName } from "./schema";

const tenant = ["organisationId","workspaceId"];
type Index = { collection: CollectionName; name: string; keys: string[]; unique: boolean };
function index(collection: CollectionName, name: string, keys: string[], unique = true): Index {
  return { collection, name, keys, unique };
}
const foundationIndexes: Index[] = [
  index("workspace_modes","workspace_identity",tenant),
  ...(["connector_activations","connector_shares","source_bindings","resource_groups","profile_bindings"] as const)
    .map(c => index(c,c+"_identity",[...tenant,"id"])),
  index("connector_shares","connector_workspace_share",[...tenant,"connectorId"]),
  index("profile_versions","profile_version_identity",[...tenant,"value.agentProfileId","value.id"]),
  index("profile_versions","profile_ordinal",[...tenant,"value.agentProfileId","value.version"]),
  ...(["source_binding_versions","resource_group_versions"] as const)
    .map(c => index(c,c+"_ordinal",[...tenant,"id","revision"])),
  ...(["migration_reviews","operation_receipts"] as const)
    .map(c => index(c,c+"_operation",[...tenant,"operationId"])),
  index("audit_events","audit_identity",["id"]),
  index("audit_events","organisation_timeline",["organisationId","timestamp","id"],false)
];
// Each published definition owns its DDL. Later migrations add definitions without changing earlier checksums.
const iamIndexes = [
  index("iam_organisations","one_organisation",["singleton"]),
  index("iam_accounts","account_identity",["organisationId","id"]),
  index("iam_accounts","account_email",["organisationId","email"]),
  index("iam_credentials","credential_identity",["organisationId","userId"]),
  index("iam_sessions","session_identity",["organisationId","id"]),
  index("iam_sessions","session_digest",["secretHash"]),
  index("iam_sessions","principal_sessions",["organisationId","userId","revokedAt"],false),
  index("iam_workspaces","workspace_metadata",["organisationId","id"]),
  index("iam_workspaces","workspace_name",["organisationId","nameKey"]),
  index("iam_memberships","membership_identity",[...tenant,"id"]),
  index("iam_memberships","workspace_user",[...tenant,"userId"]),
  index("iam_memberships","user_ownership",["organisationId","userId","role","status"],false),
  index("iam_grants","grant_identity",[...tenant,"id"]),
  index("iam_throttle","throttle_bucket",["organisationId","bucket"]),
  index("iam_changes","authority_order",["organisationId","revision"]),
  index("iam_receipts","iam_operation",["organisationId","principalId","sessionId","operationId"])
];
const queueIndexes = [...outboxIndexes,suspensionIndex];
const materialIndexes = [
  index("secret_material","exact_secret_identity",["organisationId","credentialId","versionId"]),
  index("secret_material","key_dependencies",["kekId","organisationId","credentialId","versionId"],false)
];
const awsSetupIndexes = [
  index("aws_connector_setups","aws_setup_identity",["organisationId","id"]),
  index("aws_connector_setups","aws_setup_operation",["organisationId","operationId"]),
  index("aws_connector_setups","aws_setup_account_profile",["organisationId","uniquenessKey"])
];
const githubSetupIndexes = [
  index("github_connector_setups","github_setup_identity",["organisationId","id"]),
  index("github_connector_setups","github_setup_operation",["organisationId","operationId"]),
  index("github_connector_setups","github_setup_reservation",["reservation"]),
  index("github_verified_coverage","github_coverage_revision",["organisationId","id","accessRevision"])
];
const atlassianSetupIndexes = [
  index("atlassian_connector_setups","atlassian_setup_identity",["organisationId","id"]),
  index("atlassian_oauth_attempts","atlassian_attempt_identity",["organisationId","id"]),
  index("atlassian_oauth_attempts","atlassian_callback_digest",["stateDigest"]),
  index("atlassian_oauth_attempts","atlassian_attempt_setup",["organisationId","binding.connectorId","status","id"],false),
  index("atlassian_setup_operations","atlassian_setup_operation",["organisationId","id"]),
  index("atlassian_grant_reservations","atlassian_grant_reservation",["id"])
];
const atlassianRefreshIndexes = [
  index("atlassian_application_revisions","atlassian_application_revision",["id"]),
  index("atlassian_refresh_attempts","atlassian_refresh_version",["id"]),
  index("atlassian_refresh_attempts","atlassian_refresh_recovery",["generation","outcome.phase","id"],false)
];

const migrations = [{ version: 1, id: "001-workspace-migration-foundation", indexes: foundationIndexes,
  checksum: fingerprint({ version: 1, codecVersion: 1, indexes: foundationIndexes }) },
{ version: 2, id: "002-durable-iam", indexes: iamIndexes,
  checksum: fingerprint({ version: 2, codecVersion: 1, indexes: iamIndexes }) },
{ version: 3, id: "003-durable-execution-state", indexes: executionIndexes,
  checksum: fingerprint({ version: 3, codecVersion: 2, indexes: executionIndexes }) },
{ version: 4, id: "004-durable-knowledge-workspace", indexes: knowledgeIndexes,
  checksum: fingerprint({ version: 4, codecVersion: 2, indexes: knowledgeIndexes }) },
{ version: 5, id: "005-sqs-execution-workers", indexes: queueIndexes,
  checksum: fingerprint({ version: 5, codecVersion: 2, indexes: queueIndexes }) },
{ version: 6, id: "006-production-retrieval", indexes: retrievalIndexes,
  checksum: fingerprint({ version: 6, codecVersion: 2, indexes: retrievalIndexes }) },
{ version: 7, id: "007-secret-management-foundation", indexes: credentialIndexes,
  checksum: fingerprint({ version: 7, codecVersion: 2, indexes: credentialIndexes }) },
{ version: 8, id: "008-mongodb-secret-provider", indexes: materialIndexes,
  checksum: fingerprint({ version: 8,codecVersion: 2,collections: ["secret_vault","secret_vault_fence"],indexes: materialIndexes,view: materialView,pipeline: metadataPipeline }) },
{ version: 9, id: "009-aws-connector-setup", indexes: awsSetupIndexes,
  checksum: fingerprint({ version: 9,codecVersion: 1,indexes: awsSetupIndexes }) },
{ version: 10, id: "010-durable-tasks-and-artifacts", indexes: taskIndexes,
  checksum: fingerprint({ version: 10,codecVersion: 1,indexes: taskIndexes }) },
{ version: 11, id: "011-github-onboarding", indexes: githubSetupIndexes,
  checksum: fingerprint({ version: 11,codecVersion: 1,indexes: githubSetupIndexes }) },
{ version: 12, id: "012-atlassian-onboarding", indexes: atlassianSetupIndexes,
  checksum: fingerprint({ version: 12,codecVersion: 3,indexes: atlassianSetupIndexes }) },
{ version: 13, id: "013-atlassian-operational-authority", indexes: atlassianRefreshIndexes,
  checksum: fingerprint({ version: 13,codecVersion: 1,indexes: atlassianRefreshIndexes }) },
{ version: 14, id: "014-durable-task-delivery", indexes: taskDeliveryIndexes,
  checksum: fingerprint({ version: 14,codecVersion: 1,indexes: taskDeliveryIndexes }) }];
export const indexes = migrations.flatMap(migration => migration.indexes);

export function migrationInventory() {
  return migrations.map(({ version, id, checksum }) => ({ version, id, checksum }));
}
const names = Object.keys(schemas) as CollectionName[];
function compatible(expected: Index, actual: IndexDescriptionInfo) {
  return JSON.stringify(Object.entries(actual.key)) === JSON.stringify(expected.keys.map(k => [k,1])) &&
    Boolean(actual.unique) === expected.unique && !actual.partialFilterExpression && !actual.collation &&
    actual.expireAfterSeconds === undefined && !actual.sparse && !actual.hidden;
}
async function pendingIndexes(db: Db, required: readonly Index[] = indexes) {
  const existing = new Set((await db.listCollections({},{ nameOnly: true }).toArray()).map(c => c.name));
  const collections = [...new Set(required.map(i => i.collection))];
  const groups = await Promise.all(collections.map(async name => {
    const actual = existing.has(name) ? await db.collection(name).listIndexes().toArray() : [];
    return required.filter(i => i.collection === name).filter(spec => {
      const found = actual.find(i => i.name === spec.name);
      if (found && !compatible(spec,found)) fail("incompatible_index");
      return !found;
    });
  }));
  return groups.flat();
}
async function verifyMetadataView(db: Db,create = false) {
  const describe = () => db.listCollections({ name: materialView }).next();
  let view = await describe();
  if (!view && create) {
    try { await db.createCollection(materialView,{ viewOn: "secret_material",pipeline: metadataPipeline }); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === 48)) throw error; }
    view = await describe();
  }
  if (view?.type !== "view" || !("options" in view) || view.options?.viewOn !== "secret_material" ||
    fingerprint(view.options.pipeline) !== fingerprint(metadataPipeline) || view.options.collation) fail("incompatible_index");
}
export const verifyIndexes = (db: Db) => safe(async () => {
  if ((await pendingIndexes(db)).length) fail("incompatible_index");
});

/** Explicit maintenance operation for pre-existing collections. Only additive DDL is permitted. */
export const createIndexes = (db: Db) => safe(async () => {
  await readRegistry(db);
  await validateRecords(db);
  for (const spec of await pendingIndexes(db)) {
    await db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(k => [k,1])),{ name: spec.name, unique: spec.unique });
  }
  await verifyIndexes(db);
});
export const validateRecords = (db: Db) => safe(async () => {
  const existing = new Set((await db.listCollections({},{ nameOnly: true }).toArray()).map(c => c.name));
  for (const name of names.filter(name => existing.has(name))) {
    for await (const row of db.collection(name).find({})) decode(name,row);
  }
});

const control = z.object({ _id: z.literal("registry"), schemaVersion: z.literal(1), revision,
  applied: z.array(z.object({ version: revision, id: z.string(), checksum: z.string(), appliedAt: TimestampDto }).strict()),
  outcome: z.enum(["pending","applied","failed"]) }).strict();
function registry(db: Db) { return db.collection<z.infer<typeof control>>("schema_control"); }
async function readRegistry(db: Db | TransactionContext) {
  const doc = await db.collection<z.infer<typeof control>>("schema_control").findOne({ _id: "registry" });
  if (!doc) return null;
  if (doc.schemaVersion !== 1) fail("unsupported_schema");
  const state = parse(control,doc);
  state.applied.forEach((entry,i) => {
    const known = migrations[i];
    if (!known) fail("unsupported_schema");
    if (known.version !== entry.version || known.id !== entry.id || known.checksum !== entry.checksum) fail("migration_failed");
  });
  return state;
}
export const migrationStatus = (db: Db) => safe(() => readRegistry(db));
export async function verifyFoundation(db: Db) {
  const status = await migrationStatus(db);
  if (!status || status.applied.length !== migrations.length || status.outcome !== "applied") fail("migration_failed");
  await verifyIndexes(db);
  await verifyMetadataView(db);
  for (const name of ["secret_vault","secret_vault_fence"]) {
    if ((await db.listCollections({ name }).next())?.type !== "collection") fail("incompatible_index");
  }
}

export async function applyMigrations(runtime: MongoInfrastructure, clock: Clock) {
  const db = runtime.db;
  return safe(async () => {
    try {
      await registry(db).updateOne({ _id: "registry" },{ $setOnInsert: { schemaVersion: 1, revision: 1, applied: [], outcome: "pending" } },{ upsert: true });
    } catch (e) { if (classify(e).code !== "duplicate") throw e; }
    let validated = false;
    for (const migration of migrations) {
      const before = await readRegistry(db);
      if (!before) fail("migration_failed");
      if (before.applied.length >= migration.version) continue;
      try {
        if (!validated) { await validateRecords(db); validated = true; }
        // MongoDB permits transactional index builds only on a collection created in that transaction.
        // Prebuild this additive index on published execution data. A restart verifies its specification
        // before the registry transaction can expose the new version to a service.
        if (migration.indexes.includes(suspensionIndex) && (await pendingIndexes(db,[suspensionIndex])).length) {
          await db.collection(suspensionIndex.collection).createIndex(Object.fromEntries(suspensionIndex.keys.map(k => [k,1])),
            { name: suspensionIndex.name,unique: suspensionIndex.unique });
        }
        if (migration.version === 8) {
          await verifyMetadataView(db,true);
          for (const name of ["secret_vault","secret_vault_fence"]) {
            try { await db.createCollection(name); }
            catch (error) { if (!(error instanceof Error && "code" in error && error.code === 48)) throw error; }
          }
        }
        if (migration.version === 10 || migration.version === 14) {
          // A candidate installation may already contain task data or a partial index build.
          // MongoDB only permits transactional index builds on newly created collections.
          const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name));
          for (const spec of await pendingIndexes(db, migration.indexes.filter(i => existing.has(i.collection)))) {
            await db.collection(spec.collection).createIndex(Object.fromEntries(spec.keys.map(key => [key, 1])),
              { name: spec.name, unique: spec.unique });
          }
        }
        const missing = await pendingIndexes(db,migration.indexes);
        await runtime.transaction("schema-migration",async tx => {
          const current = await readRegistry(tx);
          if (!current) fail("migration_failed");
          if (current.applied.length >= migration.version) return;
          if (current.applied.length !== migration.version - 1) fail("migration_failed");
          const lock = await tx.collection<z.infer<typeof control>>("schema_control").updateOne({ _id: "registry", revision: current.revision },
            { $inc: { revision: 1 } });
          if (!lock.modifiedCount) fail("conflict");
          for (const collection of new Set(missing.map(i => i.collection))) {
            await tx.collection(collection).createIndexes(missing.filter(i => i.collection === collection).map(spec => ({
              key: Object.fromEntries(spec.keys.map(k => [k,1])),name: spec.name,unique: spec.unique
            })));
          }
          const { id, version, checksum } = migration;
          await tx.collection<z.infer<typeof control>>("schema_control").updateOne({ _id: "registry", revision: current.revision + 1 },
            { $push: { applied: { id, version, checksum, appliedAt: clock.now().toISOString() } }, $set: { outcome: "applied" } });
        },"local");
      } catch (error) {
        if (classify(error).code !== "unknown_outcome") {
          await registry(db).updateOne({ _id: "registry", revision: before.revision },
            { $set: { outcome: "failed" }, $inc: { revision: 1 } });
        }
        throw error;
      }
    }
    await verifyFoundation(db);
  });
}
