import { createHash } from "node:crypto";
import { SQSClient, GetQueueAttributesCommand, ReceiveMessageCommand, DeleteMessageCommand } from "@aws-sdk/client-sqs";
import { ScheduledWakeupDto } from "@agentcontext/contracts";
import { EventBridgeSchedules, S3ArtifactStorage, type DesiredSchedule } from "../src/index";

const plan = { liveRequests: 0, createsInfrastructure: false, gates: {
  scheduler: "One uniquely named schedule in an existing non-production group, a disabled-to-enabled update, one SQS wakeup and deletion",
  s3: "Two immutable report versions in an existing versioned private bucket, readback, replay and exact-version deletion"
} };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function env(name: string) {
  const value = process.env[name];
  if (!value) throw Error("Missing live configuration");
  return value;
}
function config(mode: string) {
  const run = env("M611B_RUN_ID"), region = env("AWS_REGION"), accountId = env("M611B_ACCOUNT_ID");
  const gate = mode.startsWith("scheduler") ? "scheduler" : "s3";
  if (!/^[a-f0-9]{16,32}$/u.test(run) || !/^\d{12}$/u.test(accountId) || !/^[a-z]{2}-[a-z0-9-]+-\d+$/u.test(region) ||
      env("M611B_APPROVE") !== [gate,accountId,region,run].join("/")) throw Error("Invalid live approval");
  return { run,region,accountId,deployment: "m611b-acceptance-" + run };
}
async function s3(mode: string) {
  const { run,region,accountId,deployment } = config(mode);
  const bucket = env("M611B_BUCKET");
  if (!bucket.startsWith("ac-m611b-test-")) throw Error("Expected dedicated acceptance bucket");
  const storage = await S3ArtifactStorage.open({ bucket,region,accountId,deployment,
    scope: { organisationId: "acceptance",workspaceId: "acceptance",ownerId: run,generation: 1 } });
  const artifactId = "artifact-" + hash(deployment);
  const objects = [1,2].map(version => {
    const text = JSON.stringify({ report: "controlled fixture",run,version });
    return { text,ref: { artifactId,version,size: Buffer.byteLength(text),digest: hash(text),storageRef: artifactId + "/" + version } };
  });
  async function cleanVersions() {
    for (const { ref } of objects) {
      const version = await storage.currentObjectVersion(ref);
      if (version) await storage.removeObjectVersion(ref,version);
      if (await storage.currentObjectVersion(ref)) throw Error("Incomplete cleanup");
    }
  }
  try {
    if (mode === "s3") {
      for (const { ref,text } of objects) {
        for (let i = 0; i < 2; i++) {
          const publish = await storage.prepare(ref,text);
          if (publish(() => true) !== "committed") throw Error("Upload verification failed");
        }
      }
      for (const { ref,text } of objects) {
        const read = await storage.read(ref);
        if (read.status !== "available" || !read.current() || read.text !== text) throw Error("Readback mismatch");
      }
    }
  } finally {
    try { await cleanVersions(); } finally { storage.close(); }
  }
}
async function scheduler(mode: string) {
  const { region,accountId,run,deployment } = config(mode), group = env("M611B_SCHEDULE_GROUP");
  const queueName = env("M611B_QUEUE_NAME"), targetArn = ["arn:aws:sqs",region,accountId,queueName].join(":");
  if (!group.startsWith("ac-m611b-test-") || queueName !== "ac-m611b-test-" + run) throw Error("Expected dedicated acceptance destination");
  const schedules = new EventBridgeSchedules({ region,group,deployment,targetArn,roleArn: env("M611B_ROLE_ARN") });
  const sqs = new SQSClient({ region, maxAttempts: 1,ignoreConfiguredEndpointUrls: true,useQueueUrlAsEndpoint: false });
  const QueueUrl = "https://sqs." + region + ".amazonaws.com/" + accountId + "/" + queueName;
  const due = new Date(Math.floor(Date.now()/60000)*60000 + 180000).toISOString();
  const row: DesiredSchedule = { organisationId: "acceptance",workspaceId: "acceptance",generation: 1,id: run,version: 1,
    revision: 1,state: "disabled",schedule: { kind: "once",at: due },firstDue: due };
  try {
    if (mode === "scheduler") {
      const info = await sqs.send(new GetQueueAttributesCommand({ QueueUrl,AttributeNames: ["QueueArn"] }),{ abortSignal: AbortSignal.timeout(10000) });
      if (info.Attributes?.QueueArn !== targetArn) throw Error("Unexpected queue");
      await schedules.reconcile(row);
      const enabled: DesiredSchedule = { ...row,state: "enabled",revision: 2 };
      await schedules.reconcile(enabled);
      await schedules.reconcile(enabled);
      let observed = false;
      for (let i = 0; i < 16 && !observed; i++) {
        const batch = await sqs.send(new ReceiveMessageCommand({ QueueUrl,MaxNumberOfMessages: 1,WaitTimeSeconds: 20,VisibilityTimeout: 10 }),
          { abortSignal: AbortSignal.timeout(25000) });
        for (const item of batch.Messages ?? []) {
          const wake = ScheduledWakeupDto.parse(JSON.parse(item.Body ?? "null"));
          if (wake.triggerId !== run || wake.version !== 1 || wake.scheduleRevision !== 2 || wake.generation !== 1 ||
              wake.organisationId !== row.organisationId || wake.workspaceId !== row.workspaceId ||
              Date.parse(wake.dueAt) !== Date.parse(due) || !item.ReceiptHandle) throw Error("Unexpected wakeup");
          await sqs.send(new DeleteMessageCommand({ QueueUrl,ReceiptHandle: item.ReceiptHandle }),{ abortSignal: AbortSignal.timeout(10000) });
          observed = true;
        }
      }
      if (!observed) throw Error("Wakeup not observed");
    }
  } finally {
    try { await schedules.reconcile({ ...row,state: "absent" }); }
    finally { sqs.destroy(); schedules.close(); }
  }
}
async function main() {
  const mode = process.argv[2] ?? "plan";
  if (mode === "plan") { console.log(JSON.stringify(plan)); return; }
  if (mode === "s3" || mode === "s3-cleanup") await s3(mode);
  else if (mode === "scheduler" || mode === "scheduler-cleanup") await scheduler(mode);
  else throw Error("Unknown operation");
  console.log(JSON.stringify({ gate: mode,outcome: "passed" }));
}
void main().catch(() => { console.error('{"outcome":"failed","detail":"Check the approved target and repeat the scoped cleanup command."}'); process.exitCode = 1; });
