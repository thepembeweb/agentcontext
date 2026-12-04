import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { GetBucketVersioningCommand, GetPublicAccessBlockCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateScheduleCommand, DeleteScheduleCommand, GetScheduleCommand, SchedulerClient,
  UpdateScheduleCommand, type CreateScheduleCommandInput } from "@aws-sdk/client-scheduler";
import { EventBridgeSchedules, S3ArtifactStorage, type DesiredSchedule } from "./index";

const account = "123456789012";
const scope = { organisationId: "org",workspaceId: "ws",ownerId: "owner",generation: 1 };
const config = { deployment: "acceptance", region: "eu-west-1", group: "acceptance",
  targetArn: "arn:aws:lambda:eu-west-1:123456789012:function:task-wakeup", roleArn: "arn:aws:iam::123456789012:role/wakeup" };
const firstDue = "2026-12-04T11:00:00.000Z";
const task: DesiredSchedule = { organisationId: "org", workspaceId: "workspace", id: "trigger", revision: 1, version: 1,
  generation: 1, state: "enabled", schedule: { kind: "interval", minutes: 60 }, firstDue };
const bytes = Buffer.from('{"report":"one"}');
const artifactId = "artifact-" + "a".repeat(64);
const identity = { artifactId, version: 1, storageRef: artifactId + "/1", size: bytes.length,
  digest: createHash("sha256").update(bytes).digest("hex") };
const access = { PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true } };

describe("provider boundaries", () => {
  it("reconciles lost creation acknowledgements, drift, pause, resume and deletion by deployment identity", async () => {
    const client = new SchedulerClient({});
    let observed: CreateScheduleCommandInput | undefined;
    let creates = 0, updates = 0, deletes = 0;
    vi.spyOn(client, "send").mockImplementation(async command => {
      if (command instanceof GetScheduleCommand) {
        if (!observed) throw Object.assign(Error(), { name: "ResourceNotFoundException" });
        return structuredClone(observed);
      }
      if (command instanceof CreateScheduleCommand) {
        observed = command.input; creates++;
        throw Error("lost acknowledgement");
      }
      if (command instanceof UpdateScheduleCommand) { observed = command.input; updates++; }
      if (command instanceof DeleteScheduleCommand) { observed = undefined; deletes++; }
      return {};
    });
    const scheduler = new EventBridgeSchedules(config,client);
    await expect(scheduler.reconcile(task)).rejects.toThrow("Schedule reconciliation failed");
    expect((await scheduler.reconcile(task)).state).toBe("enabled");
    expect([creates,updates]).toEqual([1,0]);
    expect(JSON.parse(observed!.Target!.Input!)).toEqual({ organisationId: "org", workspaceId: "workspace", triggerId: "trigger",
      version: 1, generation: 1, scheduleRevision: 1, dueAt: "<aws.scheduler.scheduled-time>" });
    await scheduler.reconcile({ ...task, revision: 2, state: "disabled" });
    expect(observed!.State).toBe("DISABLED");
    await scheduler.reconcile({ ...task, revision: 3, schedule: { kind: "calendar", weekday: "weekdays", localTime: "02:30", timeZone: "Europe/Berlin" } });
    expect(observed).toMatchObject({ ScheduleExpression: "cron(30 2 ? * MON-FRI *)", ScheduleExpressionTimezone: "Europe/Berlin", State: "ENABLED" });
    await scheduler.reconcile({ ...task, revision: 4, schedule: { kind: "once", at: firstDue } });
    expect(observed!.ScheduleExpression).toBe("at(2026-12-04T11:00:00)");
    await scheduler.reconcile({ ...task, revision: 5, state: "absent" });
    await scheduler.reconcile({ ...task, revision: 5, state: "absent" });
    expect([creates,updates,deletes]).toEqual([1,3,1]);
    scheduler.close();
  });

  it("recovers a successful immutable upload after a lost reply and checks every byte on read", async () => {
    const client = new S3Client({});
    let stored = Buffer.from(bytes), writes = 0;
    vi.spyOn(client,"send").mockImplementation(async command => {
      if (command instanceof GetPublicAccessBlockCommand) return access;
      if (command instanceof GetBucketVersioningCommand) return { Status: "Enabled" };
      if (command instanceof PutObjectCommand) {
        expect(command.input).toMatchObject({ ExpectedBucketOwner: account, ContentLength: bytes.length,
          IfNoneMatch: "*", ServerSideEncryption: "AES256",
          Key: "acceptance/artifacts/" + createHash("sha256").update(JSON.stringify(["org","ws","owner",1])).digest("hex") + "/" + identity.storageRef + "/" + identity.digest });
        writes++;
        throw Error("uncertain");
      }
      return { Body: Readable.from([stored]), ContentType: "application/json", ContentLength: stored.length, ServerSideEncryption: "AES256" };
    });
    const storage = await S3ArtifactStorage.open({ deployment: config.deployment, region: config.region, scope, bucket: "private-bucket", accountId: account },client);
    const publish = await storage.prepare(identity,bytes.toString());
    expect(publish(() => false)).toBe("unavailable");
    expect(publish(() => true)).toBe("committed");
    expect(await storage.read(identity)).toMatchObject({ status: "available", text: bytes.toString() });
    stored = Buffer.from(bytes.toString().replace("one","two"));
    expect(await storage.read(identity)).toEqual({ status: "integrity" });
    expect((await storage.prepare({ ...identity, storageRef: "../x" },bytes.toString()))(() => true)).toBe("integrity");
    expect(writes).toBe(1);
    storage.close();
  });

  it("refuses a bucket with incomplete public-access protection", async () => {
    const client = new S3Client({});
    vi.spyOn(client,"send").mockImplementation(async () => ({ PublicAccessBlockConfiguration: { BlockPublicAcls: true } }));
    await expect(S3ArtifactStorage.open({ deployment: "test", region: config.region, scope, bucket: "test-bucket", accountId: account },client))
      .rejects.toThrow("Private artifact bucket unavailable");
  });
});
