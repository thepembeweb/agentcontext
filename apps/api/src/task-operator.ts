import { EventBridgeSchedules, S3ArtifactStorage } from "@agentcontext/adapters-aws-runtime";
import { MongoArtifactUploads, MongoInfrastructure, prepareTaskIntegrationSchema, reconcileTaskSchedules, retireTaskSchedules,
  settings, taskMigrationCandidate, verifyFoundation, verifyTaskIndexes } from "@agentcontext/adapters-mongodb";
import { DesiredScheduleDto } from "@agentcontext/contracts";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error("Missing task runtime configuration");
  return value;
}
async function main() {
  const command = process.argv[2], env = process.env, clock = { now: () => new Date() };
  const config = settings({ uri: env.MONGODB_URI,database: env.MONGODB_DATABASE,environment: env.MONGODB_ENVIRONMENT });
  const runtime = await MongoInfrastructure.open(config);
  try {
    if (command === "prepare-test-schema") {
      if (config.environment !== "test" || !config.database.startsWith("ac_m611b_test_")) throw Error("Expected dedicated test database");
      await prepareTaskIntegrationSchema(runtime);
      return;
    }
    await verifyFoundation(runtime.db);
    await verifyTaskIndexes(runtime.db);
    if (command === "verify") { console.log(JSON.stringify({ provisional: taskMigrationCandidate,indexes: "verified" })); return; }
    if (command === "schedules" || command === "inventory") {
      const region = required("AWS_REGION"), deployment = required("M611B_DEPLOYMENT");
      const schedules = new EventBridgeSchedules({ region,deployment,group: required("M611B_SCHEDULE_GROUP"),
        targetArn: required("M611B_TARGET_ARN"),roleArn: required("M611B_ROLE_ARN"),
        ...(env.M611B_DLQ_ARN && { deadLetterArn: env.M611B_DLQ_ARN }) });
      try {
        if (command === "schedules") console.log(JSON.stringify({ settled: await reconcileTaskSchedules(runtime,schedules,clock) }));
        else console.log(JSON.stringify(await schedules.inspectInventory(async key => {
          const row = await runtime.db.collection("task_schedules").findOne(key);
          return row ? DesiredScheduleDto.parse(row.desired) : null;
        },process.argv[3])));
      } finally { schedules.close(); }
      return;
    }
    const scope = { organisationId: required("M611B_ORGANISATION"),workspaceId: required("M611B_WORKSPACE"),
      ownerId: required("M611B_OWNER"),generation: Number(required("M611B_GENERATION")) };
    if (command === "preview-schedule-retention" || command === "retire-schedules") {
      const status = process.argv[3];
      if (status !== "cancelled" && status !== "completed") throw Error("Expected terminal task state");
      console.log(JSON.stringify(await retireTaskSchedules(runtime,scope,clock,{ status,after: process.argv[4],limit: 16,
        dryRun: command === "preview-schedule-retention",retentionMs: Number(required("M611B_SCHEDULE_RETENTION_MS")) })));
      return;
    }
    if (command !== "preview-uploads" && command !== "clean-uploads") throw Error("Unknown task runtime operation");
    const region = required("AWS_REGION"), deployment = required("M611B_DEPLOYMENT");
    const storage = await S3ArtifactStorage.open({ region,deployment,bucket: required("M611B_BUCKET"),accountId: required("M611B_ACCOUNT_ID"),scope });
    try {
      const journal = new MongoArtifactUploads(runtime,scope,storage,clock,Number(required("M611B_UPLOAD_GRACE_MS")));
      console.log(JSON.stringify(await journal.cleanup(16,command === "preview-uploads")));
    } finally { storage.close(); }
  } finally { await runtime.close(); }
}
void main().catch(() => { console.error('{"event":"task_runtime_operation_failed"}'); process.exitCode = 1; });
