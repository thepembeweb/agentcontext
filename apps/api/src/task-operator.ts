import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { durableTaskAdmission } from "./task-background-admission";
import type { DurableExecutionDependencies } from "./durable-execution";
import { rejectQaMode } from "./qa-environment";
import { EventBridgeSchedules, S3ArtifactStorage } from "@agentcontext/adapters-aws-runtime";
import { MongoArtifactUploads, MongoInfrastructure, reconcileTaskSchedules, retireTaskSchedules,
  IamState,PersistenceError, type TransactionContext, settings, verifyFoundation } from "@agentcontext/adapters-mongodb";
import { fenceWorkspacePermission } from "./current-iam";
import { ScheduleIntentDto } from "@agentcontext/contracts";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error("Missing task runtime configuration");
  return value;
}
async function main() {
  rejectQaMode(process.env);
  const command = process.argv[2], env = process.env, clock = { now: () => new Date() };
  const config = settings({ uri: env.MONGODB_URI,database: env.MONGODB_DATABASE,environment: env.MONGODB_ENVIRONMENT });
  const runtime = await MongoInfrastructure.open(config);
  try {
    await verifyFoundation(runtime.db);
    if (command === "verify") { console.log(JSON.stringify({ indexes: "verified" })); return; }
    if (command === "wakeup") {
      if (runtime.environment === "production") throw Error("Background connector execution requires deployment acceptance");
      const wakeup = process.argv[3];
      if (!wakeup || Buffer.byteLength(wakeup,"utf8") > 1024) throw Error("Invalid scheduled wakeup");
      const composition = await import(pathToFileURL(resolve(required("WORKER_COMPOSITION"))).href);
      const execution: DurableExecutionDependencies = await composition.composeExecution(runtime);
      if (!execution.background) throw Error("Task authority is unavailable");
      console.log(JSON.stringify(await durableTaskAdmission(runtime,execution).scheduled(JSON.parse(wakeup))));
      return;
    }
    if (command === "schedules" || command === "inventory") {
      const region = required("AWS_REGION"), deployment = required("M611B_DEPLOYMENT");
      const schedules = new EventBridgeSchedules({ region,deployment,group: required("M611B_SCHEDULE_GROUP"),
        targetArn: required("M611B_TARGET_ARN"),roleArn: required("M611B_ROLE_ARN"),
        ...(env.M611B_DLQ_ARN && { deadLetterArn: env.M611B_DLQ_ARN }) });
      try {
        if (command === "schedules") console.log(JSON.stringify({ settled: await reconcileTaskSchedules(runtime,schedules,clock) }));
        else console.log(JSON.stringify(await schedules.inspectInventory(async key => {
          const row = await runtime.db.collection("task_schedules").findOne(key);
          return row ? ScheduleIntentDto.parse(row.desired) : null;
        },process.argv[3])));
      } finally { schedules.close(); }
      return;
    }
    const scope = { organisationId: required("M611B_ORGANISATION"),workspaceId: required("M611B_WORKSPACE"),
      ownerId: required("M611B_OWNER"),generation: Number(required("M611B_GENERATION")) };
    const actor = { organisationId: scope.organisationId,workspaceId: scope.workspaceId,principalId: scope.ownerId,
      sessionId: required("M611B_OPERATOR_SESSION_ID") };
    async function authorize(tx: TransactionContext) {
      const mode = await new IamState(tx,actor.organisationId).one("workspace_modes",{ workspaceId: actor.workspaceId,status: "active" });
      if (mode?.generation !== scope.generation) throw new PersistenceError("not_found");
      const { pin } = await fenceWorkspacePermission(tx,actor,"permission:manage",clock);
      return () => clock.now().getTime() < pin.validUntil;
    }
    if (command === "preview-schedule-retention" || command === "retire-schedules") {
      const status = process.argv[3];
      if (status !== "cancelled" && status !== "completed") throw Error("Expected terminal task state");
      console.log(JSON.stringify(await retireTaskSchedules(runtime,scope,clock,{ status,after: process.argv[4],limit: 16,
        dryRun: command === "preview-schedule-retention",authorize,retentionMs: Number(required("M611B_SCHEDULE_RETENTION_MS")) })));
      return;
    }
    if (command !== "preview-uploads" && command !== "clean-uploads") throw Error("Unknown task runtime operation");
    const region = required("AWS_REGION"), deployment = required("M611B_DEPLOYMENT");
    const storage = await S3ArtifactStorage.open({ region,deployment,bucket: required("M611B_BUCKET"),accountId: required("M611B_ACCOUNT_ID"),scope });
    try {
      const journal = new MongoArtifactUploads(runtime,scope,storage,clock,Number(required("M611B_UPLOAD_GRACE_MS")));
      console.log(JSON.stringify(await journal.cleanup(16,command === "preview-uploads",authorize)));
    } finally { storage.close(); }
  } finally { await runtime.close(); }
}
void main().catch(() => { console.error('{"event":"task_runtime_operation_failed"}'); process.exitCode = 1; });
