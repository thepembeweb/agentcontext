import { afterEach,expect,it,vi } from "vitest";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { STSClient } from "@aws-sdk/client-sts";
import { resolve } from "node:path";
import { open, type FileHandle } from "node:fs/promises";
vi.mock("node:fs/promises",async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs,open: vi.fn(fs.open) };
});
import { verificationSdk } from "../src/aws-verification-sdk";
import { fixedClock } from "./verification-fixture";
import { deferred } from "./deferred";

const sdk = verificationSdk(resolve("unavailable-controlled-test-mount")), region = "af-south-1", signal = new AbortController().signal;
const name = "checkout",arn = "arn:aws:lambda:af-south-1:123456789012:function:checkout";
const keys = { accessKeyId: "synthetic-key",secretAccessKey: "synthetic-secret",sessionToken: "synthetic-token",expiration: new Date(1800000000000) };
afterEach(() => vi.restoreAllMocks());
it("discards SDK configuration and log content before returning from the transport",async () => {
  const lambda = vi.spyOn(LambdaClient.prototype,"send");
  lambda.mockImplementationOnce(async () => ({ Functions: [{ FunctionArn: arn,FunctionName: name,Environment: { Variables: { value: "canary" } } }] }));
  await expect(sdk.list(keys,region,undefined,signal)).resolves.toEqual({ functions: [{ arn,name }],next: undefined });
  expect(lambda.mock.calls[0]?.[0].input).toMatchObject({ MaxItems: 4 });
  lambda.mockImplementationOnce(async () => ({ FunctionArn: arn,Environment: { Variables: { value: "canary" } } }));
  await expect(sdk.configuration(keys,region,arn,signal)).resolves.toBe(arn);
  const logs = vi.spyOn(CloudWatchLogsClient.prototype,"send").mockImplementationOnce(async () => ({ events: [{ message: "sensitive-content" }] }));
  await expect(sdk.logs(keys,region,name,fixedClock.now(),signal)).resolves.toBeUndefined();
  expect(logs.mock.calls[0]?.[0].input).toMatchObject({ logGroupName: "/aws/lambda/checkout",limit: 1 });
  const metrics = vi.spyOn(CloudWatchClient.prototype,"send").mockImplementationOnce(async () => ({ Datapoints: [] }));
  await expect(sdk.metric(keys,region,name,fixedClock.now(),signal)).resolves.toBe(0);
  expect(metrics.mock.calls[0]?.[0].input).toMatchObject({ Namespace: "AWS/Lambda",MetricName: "Invocations",Period: 60,
    Dimensions: [{ Name: "FunctionName",Value: name }] });
});
it("closes a file handle that arrives after workload acquisition timed out",async () => {
  let release!: (file: FileHandle) => void;
  vi.mocked(open).mockImplementationOnce(() => new Promise<FileHandle>(resolve => { release = resolve; }));
  const controller = new AbortController(), close = vi.fn(async () => {}), stat = vi.fn();
  const request = sdk.workload(controller.signal);
  controller.abort(new DOMException("private-source","TimeoutError"));
  await expect(request).rejects.toMatchObject({ finding: "timeout",message: "timeout" });
  release({ close,stat } as unknown as FileHandle);
  await new Promise(resolve => setImmediate(resolve));
  expect(close).toHaveBeenCalledOnce();
  expect(stat).not.toHaveBeenCalled();
});
it("destroys a stalled SDK client on abort and observes its late rejection",async () => {
  let reject!: (reason: Error) => void;
  const held = new Promise<never>((_,rejectPromise) => { reject = rejectPromise; });
  const destroy = vi.spyOn(STSClient.prototype,"destroy");
  vi.spyOn(STSClient.prototype,"send").mockImplementationOnce(() => held);
  const controller = new AbortController();
  const request = sdk.caller(keys,region,controller.signal);
  controller.abort(new DOMException("cancelled","AbortError"));
  await expect(request).rejects.toMatchObject({ finding: "cancelled" });
  expect(destroy).toHaveBeenCalledTimes(1);
  reject(new Error("late synthetic failure"));
  await new Promise(resolve => setImmediate(resolve));
});
it("retires a cancelled runtime SDK client while retaining the acquisition until the underlying request settles",async () => {
  const settled = deferred<never>(), controller = new AbortController();
  const destroy = vi.spyOn(STSClient.prototype,"destroy");
  vi.spyOn(STSClient.prototype,"send").mockImplementationOnce(() => settled.promise);
  const runtime = verificationSdk(resolve("unavailable-controlled-test-mount"),true);
  const request = runtime.caller(keys,region,controller.signal);
  const finished = vi.fn();
  void request.then(finished,finished);
  controller.abort(new DOMException("cancelled","AbortError"));
  await new Promise(resolve => setImmediate(resolve));
  expect(destroy).toHaveBeenCalledOnce();
  expect(finished).not.toHaveBeenCalled();
  settled.reject(Error("late provider failure"));
  await expect(request).rejects.toMatchObject({ finding: "cancelled" });
});

it("requests only the minimum STS duration and fails closed on malformed responses and missing credentials",async () => {
  const sts = vi.spyOn(STSClient.prototype,"send").mockImplementationOnce(async () => ({ Credentials: {} }));
  const role = "arn:aws:iam::123456789012:role/agentcontext/fixture";
  await expect(sdk.assume(keys,{ role,session: "test",externalId: "exact-fixture",policy: "fixed-policy" },region,signal)).rejects.toThrow("invalid_response");
  expect(sts.mock.calls[0]?.[0].input).toEqual({ RoleArn: role,RoleSessionName: "test",ExternalId: "exact-fixture",Policy: "fixed-policy",DurationSeconds: 900 });
  await expect(sdk.workload(signal)).rejects.toThrow();
  expect(sts).toHaveBeenCalledTimes(1);
});
