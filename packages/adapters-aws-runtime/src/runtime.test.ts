import { createHash } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, GetPublicAccessBlockCommand, HeadObjectCommand,
  PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateScheduleCommand, DeleteScheduleCommand, GetScheduleCommand, ListSchedulesCommand, SchedulerClient,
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
        return { ...structuredClone(observed), Arn: "arn:aws:scheduler:eu-west-1:123456789012:schedule/acceptance/" + observed.Name };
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

  it("reports orphaned and stale schedules from bounded inventory without mutating the target", async () => {
    const client = new SchedulerClient({});
    let observed: CreateScheduleCommandInput | undefined;
    vi.spyOn(client,"send").mockImplementation(async command => {
      if (command instanceof ListSchedulesCommand) {
        expect(command.input).toMatchObject({ GroupName: config.group,MaxResults: 1,NextToken: "prior-page" });
        return { Schedules: [{ Name: observed!.Name }],NextToken: "next-page" };
      }
      if (command instanceof CreateScheduleCommand) { observed = command.input; return {}; }
      if (!(command instanceof GetScheduleCommand)) throw Error("Unexpected mutation");
      if (!observed) throw Object.assign(Error(),{ name: "ResourceNotFoundException" });
      return { ...observed, Arn: "arn:aws:scheduler:eu-west-1:123456789012:schedule/acceptance/" + observed.Name };
    });
    const scheduler = new EventBridgeSchedules(config,client);
    try {
      const { name } = await scheduler.reconcile(task);
      expect(await scheduler.inspectInventory(async () => null,"prior-page",1)).toEqual({
        findings: [{ name,reason: "orphan" }],next: "next-page" });
      expect(await scheduler.inspectInventory(async () => ({ ...task,revision: 2 }),"prior-page",1)).toMatchObject({
        findings: [{ name,reason: "stale" }] });
      expect(await scheduler.inspectInventory(async () => task,"prior-page",1)).toMatchObject({ findings: [] });
      observed!.Description = "different owner";
      expect(await scheduler.inspectInventory(async () => task,"prior-page",1)).toMatchObject({
        findings: [{ name,reason: "unrecognized" }] });
    } finally { scheduler.close(); }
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
      expect(command).toBeInstanceOf(GetObjectCommand);
      expect(command.input).toMatchObject({ ExpectedBucketOwner: account, Key: expect.stringContaining(identity.storageRef + "/" + identity.digest) });
      expect(command.input).not.toHaveProperty("VersionId");
      return { Body: Readable.from([stored]), VersionId: "version-1", ContentType: "application/json", ContentLength: stored.length, ServerSideEncryption: "AES256" };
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

  it("uses current-object HEAD for inventory and sends a native S3 version only for cleanup", async () => {
    const client = new S3Client({});
    let error: string | undefined;
    vi.spyOn(client, "send").mockImplementation(async command => {
      if (command instanceof GetPublicAccessBlockCommand) return access;
      if (command instanceof GetBucketVersioningCommand) return { Status: "Enabled" };
      expect(command.input).toMatchObject({ ExpectedBucketOwner: account, Key: expect.stringContaining(identity.storageRef + "/" + identity.digest) });
      if (command instanceof HeadObjectCommand) {
        expect(command.input).not.toHaveProperty("VersionId");
        if (error) throw Object.assign(Error(), { name: error });
        return { VersionId: "native-version", ContentLength: identity.size, ContentType: "application/json" };
      }
      expect(command).toBeInstanceOf(DeleteObjectCommand);
      expect(command.input).toHaveProperty("VersionId", "native-version");
      return {};
    });
    const storage = await S3ArtifactStorage.open({ deployment: config.deployment, region: config.region, scope,
      bucket: "private-bucket", accountId: account }, client);
    try {
      const version = await storage.currentObjectVersion(identity);
      expect(version).toBe("native-version");
      await storage.removeObjectVersion(identity, version!);
      error = "NotFound";
      expect(await storage.currentObjectVersion(identity)).toBeNull();
      error = "AccessDenied";
      await expect(storage.currentObjectVersion(identity)).rejects.toThrow("Artifact object inspection unavailable");
    } finally { storage.close(); }
  });

  it("fails closed when bucket versioning changes or the provider denies a write", async () => {
    const client = new S3Client({});
    let denied = false, reads = 0;
    vi.spyOn(client,"send").mockImplementation(async command => {
      if (command instanceof GetPublicAccessBlockCommand) return access;
      if (command instanceof GetBucketVersioningCommand) return { Status: "Enabled" };
      if (command instanceof PutObjectCommand) {
        if (denied) throw Object.assign(Error(),{ name: "AccessDenied" });
        return { VersionId: "null" };
      }
      reads++;
      return {};
    });
    const storage = await S3ArtifactStorage.open({ deployment: config.deployment,region: config.region,scope,bucket: "private-bucket",accountId: account },client);
    try {
      expect((await storage.prepare(identity,bytes.toString()))(() => true)).toBe("unavailable");
      denied = true;
      expect((await storage.prepare(identity,bytes.toString()))(() => true)).toBe("unavailable");
      expect(reads).toBe(0);
    } finally { storage.close(); }
  });

  it("refuses a bucket with incomplete public-access protection", async () => {
    const client = new S3Client({});
    vi.spyOn(client,"send").mockImplementation(async () => ({ PublicAccessBlockConfiguration: { BlockPublicAcls: true } }));
    await expect(S3ArtifactStorage.open({ deployment: "test", region: config.region, scope, bucket: "test-bucket", accountId: account },client))
      .rejects.toThrow("Private artifact bucket unavailable");
  });
});


describe("terminal schedule ownership", () => {
  it.each(["description","deployment","tenant","generation","role","target","name","group","account","malformed","missing"] as const)(
    "preserves a schedule with unverified %s", async mismatch => {
      const client = new SchedulerClient({});
      let stored: CreateScheduleCommandInput | undefined;
      let deletes = 0;
      vi.spyOn(client, "send").mockImplementation(async command => {
        if (command instanceof CreateScheduleCommand) { stored = command.input; return {}; }
        if (command instanceof DeleteScheduleCommand) { deletes++; return {}; }
        if (!stored) throw Object.assign(Error(), { name: "ResourceNotFoundException" });
        const observed = { ...structuredClone(stored), Arn: "arn:aws:scheduler:eu-west-1:123456789012:schedule/acceptance/" + stored.Name };
        const target = observed.Target!;
        const input = JSON.parse(target.Input!);
        switch (mismatch) {
          case "description": observed.Description = "unknown owner"; break;
          case "deployment": observed.Description = "AgentContext " + createHash("sha256").update(JSON.stringify(
            ["other",task.organisationId,task.workspaceId,task.generation,task.id])).digest("hex"); break;
          case "tenant": target.Input = JSON.stringify({ ...input,workspaceId: "foreign" }); break;
          case "generation": target.Input = JSON.stringify({ ...input,generation: 2 }); break;
          case "role": target.RoleArn += "-foreign"; break;
          case "target": target.Arn += "-foreign"; break;
          case "name": observed.Name += "-foreign"; break;
          case "group": observed.GroupName = "foreign"; break;
          case "account": observed.Arn = observed.Arn.replace(account,"111111111111"); break;
          case "malformed": target.Input = "not JSON"; break;
          case "missing": delete target.Input; break;
        }
        return observed;
      });
      const provider = new EventBridgeSchedules(config,client);
      try {
        await provider.reconcile(task);
        const { schedule: _schedule, firstDue: _firstDue, ...identity } = task;
        await expect(provider.reconcile({ ...identity, state: "absent" })).rejects.toThrow("Schedule reconciliation failed");
        expect(deletes).toBe(0);
      } finally { provider.close(); }
    });
});

async function artifactReader(get: () => Promise<object>, readTimeoutMs = 10_000) {
  const client = new S3Client({});
  vi.spyOn(client, "send").mockImplementation(async command => {
    if (command instanceof GetPublicAccessBlockCommand) return access;
    if (command instanceof GetBucketVersioningCommand) return { Status: "Enabled" };
    return get();
  });
  return S3ArtifactStorage.open({ deployment: config.deployment, region: config.region, scope, bucket: "private-bucket", accountId: account, readTimeoutMs }, client);
}
const headers = { VersionId: "v1", ContentType: "application/json", ContentLength: bytes.length, ServerSideEncryption: "AES256" };

describe("end-to-end artifact read deadline", () => {
  it("honors a shorter configured deadline and skips a request already cancelled", async () => {
    const body = new PassThrough();
    const get = vi.fn(async () => ({ ...headers, Body: body }));
    const storage = await artifactReader(get, 250);
    vi.useFakeTimers({ toFake: ["setTimeout","clearTimeout"] });
    try {
      expect(await storage.read(identity, AbortSignal.abort())).toEqual({ status: "unavailable" });
      expect(get).not.toHaveBeenCalled();
      const result = storage.read(identity);
      await vi.advanceTimersByTimeAsync(250);
      expect(await result).toEqual({ status: "unavailable" });
      expect(body.destroyed).toBe(true);
    } finally { vi.useRealTimers(); storage.close(); }
  });
  it.each(["stalled","partial","slow","cancelled"] as const)("bounds and destroys a %s stream", async mode => {
    const body = new PassThrough();
    const storage = await artifactReader(async () => ({ ...headers, Body: body }));
    vi.useFakeTimers({ toFake: ["setTimeout","clearTimeout"] });
    try {
      const cancellation = new AbortController();
      const result = storage.read(identity,cancellation.signal);
      await vi.advanceTimersByTimeAsync(1);
      if (mode !== "stalled") body.write(bytes.subarray(0,1));
      await vi.advanceTimersByTimeAsync(9998);
      if (mode === "slow") body.write(bytes.subarray(1,2));
      if (mode === "cancelled") cancellation.abort();
      else await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ status: "unavailable" });
      expect(body.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await new Promise<void>(resolve => setImmediate(resolve));
      for (const event of ["end","data","error","close"]) expect(body.listenerCount(event)).toBe(0);
    } finally { vi.useRealTimers(); storage.close(); }
  });

  it.each(["late body","late rejection"] as const)("bounds missing headers and handles %s", async mode => {
    let reply!: (result: object) => void, fail!: (error: Error) => void;
    const pending = new Promise<object>((resolve,reject) => { reply = resolve; fail = reject; });
    const storage = await artifactReader(() => pending);
    const body = new PassThrough();
    vi.useFakeTimers({ toFake: ["setTimeout","clearTimeout"] });
    try {
      const result = storage.read(identity);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await result).toEqual({ status: "unavailable" });
      if (mode === "late body") reply({ ...headers, Body: body });
      else fail(Error("private provider diagnostic"));
      await new Promise<void>(resolve => setImmediate(resolve));
      if (mode === "late body") expect(body.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); body.destroy(); storage.close(); }
  });

  it.each(["oversized","short","length header","digest","stream error","content type","encryption","version","UTF-8","JSON"] as const)(
    "disposes the stream and sanitizes %s failures", async mode => {
      const body = new PassThrough(), metadata = { ...headers };
      let data: Buffer = bytes;
      const ref = { ...identity };
      if (mode === "oversized") data = Buffer.concat([bytes,bytes]);
      if (mode === "short") data = bytes.subarray(1);
      if (mode === "length header") metadata.ContentLength++;
      if (mode === "digest") ref.digest = "0".repeat(64);
      if (mode === "content type") metadata.ContentType = "text/plain";
      if (mode === "encryption") metadata.ServerSideEncryption = "unknown";
      if (mode === "version") metadata.VersionId = "null";
      if (mode === "UTF-8" || mode === "JSON") {
        data = mode === "UTF-8" ? Buffer.from([0xff]) : Buffer.from("not JSON");
        metadata.ContentLength = ref.size = data.length;
        ref.digest = createHash("sha256").update(data).digest("hex");
      }
      const storage = await artifactReader(async () => ({ ...metadata, Body: body }));
      try {
        const result = storage.read(ref);
        await new Promise<void>(resolve => setImmediate(resolve));
        if (mode === "stream error") body.destroy(Error("private provider diagnostic"));
        else body.end(data);
        expect(await result).toEqual({ status: mode === "stream error" ? "unavailable" : "integrity" });
        expect(body.destroyed).toBe(true);
      } finally { storage.close(); }
    });
});
