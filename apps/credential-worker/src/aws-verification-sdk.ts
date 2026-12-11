import { TimestampDto } from "@agentcontext/contracts/timestamp";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { GetFunctionConfigurationCommand, LambdaClient, ListFunctionsCommand } from "@aws-sdk/client-lambda";
import { CloudWatchClient, GetMetricStatisticsCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { awsSetupRegions } from "@agentcontext/domain";
import { interruptible, materialSchema } from "@agentcontext/credential-management";
import { interruption, VerificationFailure, type SessionKeys, type VerificationTransport } from "./aws-verification";

const bootstrap = materialSchema.options[2].pick({ accessKeyId: true,secretAccessKey: true,sessionToken: true })
  .extend({ expiration: TimestampDto });
export function verificationSdk(file: string, awaitSettlement = false): VerificationTransport {
  if (!isAbsolute(file)) throw new VerificationFailure("workload_identity");
  function config(credentials: SessionKeys, region: string, service: string) {
    if (!awsSetupRegions.some(approved => approved === region)) throw new VerificationFailure("region_unavailable");
    return { credentials, region, defaultsMode: "standard" as const, maxAttempts: 1, endpoint: `https://${service}.${region}.amazonaws.com` };
  }
  async function use<T extends { destroy(): void },R>(client: T, signal: AbortSignal, send: (client: T) => Promise<R>) {
    let closed = false;
    const destroy = () => { if (!closed) { closed = true; client.destroy(); } };
    signal.addEventListener("abort",destroy,{ once: true });
    try {
      signal.throwIfAborted();
      const pending = send(client);
      return await (awaitSettlement ? pending : interruptible(pending,signal));
    } catch (error) {
      if (signal.aborted) throw new VerificationFailure(interruption(signal));
      throw error;
    } finally { signal.removeEventListener("abort",destroy); destroy(); }
  }
  async function readWorkload(signal: AbortSignal) {
    signal.throwIfAborted();
    const handle = await open(file,constants.O_RDONLY | constants.O_NONBLOCK);
    let closing: Promise<void> | undefined;
    const close = () => closing ??= handle.close();
    const abort = () => { void close().catch(() => {}); };
    signal.addEventListener("abort",abort,{ once: true });
    try {
      signal.throwIfAborted();
      const stat = await interruptible(handle.stat(),signal);
      if (!stat.isFile() || stat.size > 24576) throw new VerificationFailure("workload_identity");
      const bytes = Buffer.alloc(24577);
      try {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes,0,bytes.length,0);
        signal.throwIfAborted();
        if (bytesRead !== stat.size) throw new VerificationFailure("workload_identity");
        const input = bootstrap.parse(JSON.parse(bytes.toString("utf8",0,bytesRead)));
        return { ...input,expiration: new Date(input.expiration) };
      } finally { bytes.fill(0); }
    } finally {
      signal.removeEventListener("abort",abort);
      await close();
    }
  }
  return {
    async workload(signal) {
      try {
        const pending = readWorkload(signal);
        return await (awaitSettlement ? pending : interruptible(pending,signal));
      }
      catch (error) {
        if (signal.aborted) throw new VerificationFailure(interruption(signal));
        throw error;
      }
    },
    caller(keys,region,signal) {
      return use(new STSClient(config(keys,region,"sts")),signal,async client => {
        const result = await client.send(new GetCallerIdentityCommand({}),{ abortSignal: signal });
        return { account: result.Account,arn: result.Arn,userId: result.UserId };
      });
    },
    assume(keys,input,region,signal) {
      return use(new STSClient(config(keys,region,"sts")),signal,async client => {
        const result = await client.send(new AssumeRoleCommand({ RoleArn: input.role, RoleSessionName: input.session,
          DurationSeconds: 900, Policy: input.policy, ...(input.externalId && { ExternalId: input.externalId }) }),{ abortSignal: signal });
        const c = result.Credentials, user = result.AssumedRoleUser;
        if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration || !user?.Arn || !user.AssumedRoleId)
          throw new VerificationFailure("invalid_response");
        return { arn: user.Arn,userId: user.AssumedRoleId, keys: { accessKeyId: c.AccessKeyId,secretAccessKey: c.SecretAccessKey,
          sessionToken: c.SessionToken, expiration: c.Expiration } };
      });
    },
    list(keys,region,marker,signal) {
      return use(new LambdaClient(config(keys,region,"lambda")),signal,async client => {
        const result = await client.send(new ListFunctionsCommand({ MaxItems: 4, Marker: marker }),{ abortSignal: signal });
        if (!Array.isArray(result.Functions)) throw new VerificationFailure("invalid_response");
        return { functions: result.Functions.map(f => ({ arn: f.FunctionArn,name: f.FunctionName })),next: result.NextMarker };
      });
    },
    configuration(keys,region,arn,signal) {
      return use(new LambdaClient(config(keys,region,"lambda")),signal,async client =>
        (await client.send(new GetFunctionConfigurationCommand({ FunctionName: arn }),{ abortSignal: signal })).FunctionArn);
    },
    metric(keys,region,name,now,signal) {
      const end = new Date(Math.floor(now.getTime()/60000)*60000);
      return use(new CloudWatchClient(config(keys,region,"monitoring")),signal,async client => {
        const result = await client.send(new GetMetricStatisticsCommand({ Namespace: "AWS/Lambda", MetricName: "Invocations",
          Dimensions: [{ Name: "FunctionName",Value: name }], StartTime: new Date(end.getTime()-300000),EndTime: end,
          Statistics: ["Sum"],Period: 60 }),{ abortSignal: signal });
        if (!Array.isArray(result.Datapoints)) throw new VerificationFailure("invalid_response");
        return result.Datapoints.length;
      });
    },
    logs(keys,region,name,now,signal) {
      return use(new CloudWatchLogsClient(config(keys,region,"logs")),signal,async client => {
        const result = await client.send(new FilterLogEventsCommand({ logGroupName: "/aws/lambda/"+name,
          startTime: now.getTime()-60000,endTime: now.getTime(),limit: 1 }),{ abortSignal: signal });
        if (!Array.isArray(result.events)) throw new VerificationFailure("invalid_response");
      });
    }
  };
}
