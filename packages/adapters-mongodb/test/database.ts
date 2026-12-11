import { randomUUID } from "node:crypto";
import { atlassianBrowserFixtureMongoApp, atlassianBrowserFixtureMongoPort, MongoInfrastructure } from "../src/connection";
import { applyMigrations } from "../src/migrations";
import { openRepositories } from "../src";
import { decode, type CollectionName } from "../src/schema";
import { actor,clock,destination,group,original,tenant,timestamp,workspace } from "./fixtures";

const queueSuite = process.env.AGENTCONTEXT_MONGO_TEST === "m65-local-replica";
const knowledgeSuite = process.env.AGENTCONTEXT_MONGO_SUITE === "m63";
const secretSuite = process.env.AGENTCONTEXT_TEST_STACK === "m611a";
const isolatedBrowser = secretSuite && process.env.AGENTCONTEXT_ATLASSIAN_BROWSER === "true" &&
  process.env.AGENTCONTEXT_ATLASSIAN_ISOLATED_REPLICA === "true";
const target = secretSuite ? { prefix: "ac_m611a_test_",replica: isolatedBrowser ? atlassianBrowserFixtureMongoPort : 27171,standalone: 27172 } : queueSuite ? { prefix: "ac_m65_test_",replica: 27165,standalone: 27166 } :
  knowledgeSuite ? { prefix: "ac_m63_test_",replica: 27361,standalone: 27362 } :
    { prefix: "ac_m61_test_",replica: 27161,standalone: 27162 };
const { prefix } = target;
const uri = `mongodb://127.0.0.1:${target.replica}/?replicaSet=acrs&directConnection=true`;
export const standaloneUri = `mongodb://127.0.0.1:${target.standalone}/?directConnection=true`;
export function testSettings(database: string) {
  if ((queueSuite && knowledgeSuite) || (!queueSuite && process.env.AGENTCONTEXT_MONGO_TEST !== "local-replica") ||
    !database.startsWith(prefix) || !/^[a-f0-9]{32}$/u.test(database.slice(prefix.length)) ||
    (process.env.MONGODB_URI !== undefined && process.env.MONGODB_URI !== uri)) throw new Error("Unsafe integration target");
  return { uri,database,environment: "test" as const,appName: isolatedBrowser ? atlassianBrowserFixtureMongoApp : "ac-m61-integration",retries: 8 };
}
export const databaseName = () => prefix+randomUUID().replaceAll("-","");
export function repositories(database: string,prefix: string) {
  let count = 0;
  return openRepositories(testSettings(database),{ clock,ids: { next: () => prefix+"-"+ ++count },
    iam: { evaluate: async who => who.principalId === actor.principalId ? { revision: 1,validUntil: clock.now().getTime()+600000 } : null } });
}
export async function testDatabase(migrate = true) {
  const database = databaseName();
  const runtime = await MongoInfrastructure.open(testSettings(database));
  const close = async () => {
    try {
      testSettings(database);
      if (runtime.db.databaseName !== database) throw new Error("Unsafe cleanup");
      await runtime.db.dropDatabase();
    } finally { await runtime.close(); }
  };
  try {
    if (migrate) await applyMigrations(runtime,clock);
    return { database,runtime,db: runtime.db,close };
  } catch (e) { await close(); throw e; }
}
export async function seed(f: Awaited<ReturnType<typeof testDatabase>>) {
  const source = { ...tenant,schemaVersion: 1,id: "source",revision: 1,value: { id: "source",workspaceId: tenant.workspaceId,name: "Source",type: "git",
    connectorId: original.connectorId,configuration: { repository: "sample",branch: "main",directory: "",filePaths: [],extensions: [] },
    syncStatus: "succeeded",currentSnapshotIds: ["snapshot-original"],lastSyncedAt: timestamp,lastSuccessfulSyncAt: timestamp,
    createdBy: actor.principalId,createdAt: timestamp,updatedAt: timestamp } };
  const records: [CollectionName,unknown][] = [["workspace_modes",workspace],
    ...[original,destination].map((m,i): [CollectionName,unknown] => ["connector_activations",{ ...tenant,schemaVersion: 1,id: m.connectorId,
      mode: i ? "independent" : "managed",originId: "installation-original",revision: 1,status: i ? "staged" : "active",resources: [{ member: m,capabilities: ["read"] }] }]),
    ["connector_shares",{ ...tenant,schemaVersion: 1,id: "share",revision: 1,connectorId: original.connectorId,status: "active" }],
    ["source_bindings",source],["source_binding_versions",source],["resource_groups",{ ...group,schemaVersion: 1 }],["resource_group_versions",{ ...group,schemaVersion: 1 }]];
  for (const [name,value] of records) await f.db.collection(name).insertOne(decode(name,value));
}
