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
      const activePointers = await runtime.db.collection("retrieval_active").find(tenant,{ projection: { _id: 0,id: 1,generationId: 1 } }).sort({ id: 1 }).limit(128).toArray();
      const mode = await runtime.db.collection("workspace_modes").findOne(tenant,{ projection: { dependencyRevision: 1 } });
      const serving = await runtime.db.collection("retrieval_serving").findOne(tenant,{ projection: { _id: 0,embedding: 1,chunking: 1,activationId: 1,changedAt: 1 } });
      const migrations = await runtime.db.collection("retrieval_migrations").find(tenant,{ projection: { _id: 0,id: 1,fromActivation: 1,
        source: 1,members: 1,replacements: 1,previousDependency: 1,targetEmbedding: 1,targetChunking: 1,createdAt: 1,activatedAt: 1,originalActor: 1,activatedBy: 1 } })
        .sort({ createdAt: -1,id: 1 }).limit(20).toArray();
      for (const migration of migrations) {
        const sourceIds = migration.members.map((member: { generationId: string }) => member.generationId);
        const target = { ...tenant,embedding: migration.targetEmbedding,chunking: migration.targetChunking,previous: { $in: sourceIds } };
        const groups = await runtime.db.collection("retrieval_generations").aggregate([
          { $match: target },{ $group: { _id: "$status",count: { $sum: 1 } } }
        ]).toArray();
        migration.progress = { expected: sourceIds.length,byState: Object.fromEntries(groups.map(row => [row._id,row.count])),
          sourceHeadCurrent: serving?.activationId === migration.fromActivation,dependencyCurrent: mode?.dependencyRevision === migration.previousDependency,
          sourceMembershipCurrent: sourceIds.length === activeDocuments && activePointers.length === activeDocuments && activePointers.every(p => sourceIds.includes(p.generationId)) };
      }
      const candidates = await runtime.db.collection("retrieval_generations").find(tenant,{ projection: { _id: 0,id: 1,documentId: 1,previous: 1,
        status: 1,failure: 1,embedding: 1,chunking: 1,reservedMicroUsd: 1 } }).sort({ createdAt: -1,id: 1 }).limit(128).toArray();
      const receipts = await runtime.db.collection("retrieval_operations").find({ ...tenant,kind: "document-embedding" },{ projection: {
        _id: 0,id: 1,generationId: 1,originalId: 1,principalId: 1,issuedAt: 1,expiresAt: 1,state: 1,model: 1,pricing: 1,billingUnit: 1,
        recoveredBy: 1,recoveredAt: 1,reservedMicroUsd: 1,tokens: 1,estimatedMicroUsd: 1 } }).sort({ issuedAt: -1,id: 1 }).limit(128).toArray();
      console.log(JSON.stringify({ serving,activePointers,migrations,candidates,receipts,generations,operations,installedProjections,activeDocuments }));
    }
    else if (command === "verify-indexes") await verifyIndexes(runtime.db);
    else if (command === "create-indexes") await createIndexes(runtime.db);
    else if (command === "validate") { await verifyFoundation(runtime.db); await validateRecords(runtime.db); }
    else fail("invalid_input");
  } finally { await runtime.close(); }
}
void main().catch(e => { console.error(classify(e).code); process.exitCode = 1; });
