import { afterEach,expect,it,vi } from "vitest";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { STSClient } from "@aws-sdk/client-sts";
import { resolve } from "node:path";
import { verificationSdk } from "../src/aws-verification-sdk";
import { fixedClock } from "./verification-fixture";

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
it("requests only the minimum STS duration and fails closed on malformed responses and missing credentials",async () => {
  const sts = vi.spyOn(STSClient.prototype,"send").mockImplementationOnce(async () => ({ Credentials: {} }));
  const role = "arn:aws:iam::123456789012:role/agentcontext/fixture";
  await expect(sdk.assume(keys,{ role,session: "test",externalId: "exact-fixture",policy: "fixed-policy" },region,signal)).rejects.toThrow("invalid_response");
  expect(sts.mock.calls[0]?.[0].input).toEqual({ RoleArn: role,RoleSessionName: "test",ExternalId: "exact-fixture",Policy: "fixed-policy",DurationSeconds: 900 });
  await expect(sdk.workload()).rejects.toThrow();
  expect(sts).toHaveBeenCalledTimes(1);
});
