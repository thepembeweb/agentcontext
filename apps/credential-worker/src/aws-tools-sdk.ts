import { Readable } from "node:stream";
import { GetFunctionConfigurationCommand, LambdaClient, ListFunctionsCommand, type GetFunctionConfigurationCommandOutput,
  type LambdaClientConfig, type ListFunctionsCommandOutput } from "@aws-sdk/client-lambda";
import { CloudWatchClient, GetMetricStatisticsCommand, type GetMetricStatisticsCommandOutput } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, FilterLogEventsCommand, type FilterLogEventsCommandOutput } from "@aws-sdk/client-cloudwatch-logs";
import { awsSetupRegions, type LambdaResource } from "@agentcontext/domain";
import type { SessionKeys } from "./aws-verification";
import { AwsToolFailure } from "./aws-tools-policy";

type Region = LambdaResource["region"];
type TransportInput = [keys: SessionKeys, region: Region];
type MetricInput = Omit<GetMetricStatisticsCommand["input"], "Namespace" | "Dimensions">;
type LogsInput = Pick<FilterLogEventsCommand["input"], "startTime" | "endTime" | "limit" | "nextToken">;
export const inventoryPageSize = 50;
const maximumResponseBytes = 2 * 1024 * 1024;

export interface AwsToolTransport {
  list(...args: [...TransportInput, marker: string | undefined, signal: AbortSignal]): Promise<ListFunctionsCommandOutput>;
  configuration(...args: [...TransportInput, arn: string, signal: AbortSignal]): Promise<GetFunctionConfigurationCommandOutput>;
  metrics(...args: [...TransportInput, name: string, input: MetricInput, signal: AbortSignal]): Promise<GetMetricStatisticsCommandOutput>;
  logs(...args: [...TransportInput, logGroupName: string, input: LogsInput, signal: AbortSignal]): Promise<FilterLogEventsCommandOutput>;
}

function config(credentials: SessionKeys, region: Region, service: "lambda" | "logs" | "monitoring",
  handler?: LambdaClientConfig["requestHandler"]) {
  if (!awsSetupRegions.includes(region)) throw new AwsToolFailure("unsupported-region");
  return {
    credentials, region, endpoint: `https://${service}.${region}.amazonaws.com`, maxAttempts: 1,
    defaultsMode: "standard" as const, ignoreConfiguredEndpointUrls: true,
    useFipsEndpoint: false, useDualstackEndpoint: false, ...(handler && { requestHandler: handler })
  };
}

async function* boundedBody(body: Readable, signal: AbortSignal) {
  let bytes = 0;
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (bytes > maximumResponseBytes) throw new AwsToolFailure("response-limit");
      yield chunk;
    }
  } finally { body.destroy(); }
}

export function awsToolSdk(handler?: () => LambdaClientConfig["requestHandler"]): AwsToolTransport {
  async function use<R>(client: { destroy(): void; config: Pick<LambdaClient["config"],"requestHandler"> },
    signal: AbortSignal, send: () => Promise<R>): Promise<R> {
    const requestHandler = client.config.requestHandler;
    const handle = requestHandler.handle.bind(requestHandler);
    requestHandler.handle = async (request, options) => {
      const result = await handle(request, options);
      if (Number(result.response.headers["content-length"]) > maximumResponseBytes) {
        if (result.response.body instanceof Readable) result.response.body.destroy();
        throw new AwsToolFailure("response-limit");
      }
      if (result.response.body instanceof Readable) result.response.body = Readable.from(boundedBody(result.response.body, signal));
      return result;
    };
    let destroyed = false;
    const abort = () => {
      if (destroyed) return;
      destroyed = true;
      client.destroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      return await send();
    } finally {
      signal.removeEventListener("abort", abort);
      abort();
    }
  }
  return {
    list(keys, region, Marker, signal) {
      const client = new LambdaClient(config(keys, region, "lambda", handler?.()));
      return use(client, signal, () => client.send(new ListFunctionsCommand({ MaxItems: inventoryPageSize, Marker }), { abortSignal: signal }));
    },
    configuration(keys, region, FunctionName, signal) {
      const client = new LambdaClient(config(keys, region, "lambda", handler?.()));
      return use(client, signal, () => client.send(new GetFunctionConfigurationCommand({ FunctionName }), { abortSignal: signal }));
    },
    metrics(keys, region, name, input, signal) {
      const client = new CloudWatchClient(config(keys, region, "monitoring", handler?.()));
      return use(client, signal, () => client.send(new GetMetricStatisticsCommand({
        ...input, Namespace: "AWS/Lambda", Dimensions: [{ Name: "FunctionName", Value: name }]
      }), { abortSignal: signal }));
    },
    logs(keys, region, logGroupName, { startTime, endTime, limit, nextToken }, signal) {
      const client = new CloudWatchLogsClient(config(keys, region, "logs", handler?.()));
      return use(client, signal, () => client.send(new FilterLogEventsCommand({
        logGroupName, startTime, endTime, limit, nextToken, unmask: false
      }), { abortSignal: signal }));
    }
  };
}
