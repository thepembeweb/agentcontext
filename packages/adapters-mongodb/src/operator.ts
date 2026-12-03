import { MongoInfrastructure, type MongoSettings } from "./connection";
import { applyMigrations, createIndexes, migrationStatus, validateRecords, verifyIndexes, verifyFoundation } from "./migrations";
import { classify, fail } from "./errors";
import { scope } from "./schema";
import { AtlasSearch } from "./atlas-search";
import { embeddingProfiles } from "@agentcontext/domain";

async function main() {
  const command = process.argv[2];
  const env = process.env;
  const provisioning = command === "provision-search";
  if (provisioning && (!env.MONGODB_DATABASE || env.M67_APPROVED_DATABASE !== env.MONGODB_DATABASE ||
      env.M67_INDEX_OPERATIONS !== "create-versioned")) fail("invalid_input");
  if (env.M67_EMBEDDING_PROFILE && !["native","compact"].includes(env.M67_EMBEDDING_PROFILE)) fail("invalid_input");
  const runtime = await MongoInfrastructure.open({ uri: env.MONGODB_URI ?? "", database: env.MONGODB_DATABASE ?? "",
    environment: env.MONGODB_ENVIRONMENT as MongoSettings["environment"] });
  try {
    if (command === "status") console.log(JSON.stringify(await migrationStatus(runtime.db) ?? { outcome: "pending" }));
    else if (command === "apply") await applyMigrations(runtime,{ now: () => new Date() });
    else if (provisioning || command === "search-readiness") {
      await verifyFoundation(runtime.db);
      const search = new AtlasSearch(runtime.db,env.M67_EMBEDDING_PROFILE === "compact" ? embeddingProfiles.compact : embeddingProfiles.native);
      if (provisioning) await search.provision();
      console.log(JSON.stringify({ vectorIndex: search.vectorName,ready: await search.ready() }));
    }
    else if (command === "retrieval-status") {
      if (env.M67_APPROVED_DATABASE !== runtime.db.databaseName) fail("invalid_input");
      const tenant = scope.parse({ organisationId: env.M67_ORGANISATION_ID,workspaceId: env.M67_WORKSPACE_ID });
      const generations = await runtime.db.collection("retrieval_generations").aggregate([
        { $match: tenant },{ $group: { _id: "$status",generations: { $sum: 1 },manifestMembers: { $sum: { $size: "$manifest" } },
          oldestCreatedAt: { $min: "$createdAt" } } },{ $sort: { _id: 1 } }
      ]).toArray();
      const operations = await runtime.db.collection("retrieval_operations").aggregate([
        { $match: tenant },{ $group: { _id: { kind: "$kind",state: "$state" },attempts: { $sum: 1 },
          reservedMicroUsd: { $sum: "$reservedMicroUsd" },knownTokens: { $sum: "$tokens" },
          knownEstimatedMicroUsd: { $sum: "$estimatedMicroUsd" },missingUsage: { $sum: { $cond: [{ $eq: ["$tokens",null] },1,0] } } } },
        { $sort: { "_id.kind": 1,"_id.state": 1 } }
      ]).toArray();
      const installedProjections = await runtime.db.collection("retrieval_projections").countDocuments(tenant);
      const activeDocuments = await runtime.db.collection("retrieval_active").countDocuments(tenant);
      console.log(JSON.stringify({ generations,operations,installedProjections,activeDocuments }));
    }
    else if (command === "verify-indexes") await verifyIndexes(runtime.db);
    else if (command === "create-indexes") await createIndexes(runtime.db);
    else if (command === "validate") { await verifyFoundation(runtime.db); await validateRecords(runtime.db); }
    else fail("invalid_input");
  } finally { await runtime.close(); }
}
void main().catch(e => { console.error(classify(e).code); process.exitCode = 1; });
