import {
  LambdaListInputDto, LambdaListOutputDto, LambdaConfigInputDto, LambdaConfigOutputDto, LambdaConfigPayloadDto,
  LambdaMetricsV2InputDto, LambdaMetricsV2OutputDto, LambdaMetricsPayloadDto, LambdaLogsInputDto, LambdaLogsOutputDto, LambdaLogsPayloadDto
} from "@agentcontext/contracts/lambda-tools";
import { anchoredLambdaWindow, lambdaDataset, lambdaResource, type ToolDefinition } from "@agentcontext/domain";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { LambdaDataProvider, LambdaReadContext, ModelSchema } from "@agentcontext/ports";
import type { ExecutableTool, ReadToolAdapter, ToolAdapterRequest } from "@agentcontext/ports/execution";

const specs = {
  inventory: { id: "lambda-list", version: 2, capability: "lambda:inventory", input: LambdaListInputDto, output: LambdaListOutputDto,
    name: "List authorised Lambda functions", description: "List eligible pinned Lambda functions. An optional region narrows the inventory." },
  configuration: { id: "lambda-config", version: 2, capability: "lambda:configuration", input: LambdaConfigInputDto, output: LambdaConfigOutputDto,
    name: "Read Lambda configuration", description: "Read bounded configuration metadata by stable function ARN and its region." },
  metrics: { id: "lambda-metrics", version: 2, capability: "cloudwatch:metrics", input: LambdaMetricsV2InputDto, output: LambdaMetricsV2OutputDto,
    name: "Read Lambda metric evidence", description: "Read one supported metric and statistic for the selected resource and bounded window." },
  logs: { id: "lambda-logs", version: 1, capability: "cloudwatch:logs", input: LambdaLogsInputDto, output: LambdaLogsOutputDto,
    name: "Read redacted Lambda log events", description: "Read scoped structured log events for the selected resource and bounded window." }
} as const;
type Operation = keyof typeof specs;
const operations = Object.keys(specs) as Operation[];
const ref = (operation: Operation) => ({ id: specs[operation].id, version: specs[operation].version });
const schemaRef = (operation: Operation, direction: "input" | "output") => ({
  id: `schema-${specs[operation].id}-${direction}`, version: specs[operation].version
});
export const lambdaLibraryTools = (createdBy: string, createdAt: string): ToolDefinition[] => operations.map(operation => ({
  ...ref(operation), createdBy, createdAt, status: "active", name: specs[operation].name, description: specs[operation].description,
  inputSchema: schemaRef(operation, "input"), outputSchema: schemaRef(operation, "output"),
  sideEffect: "read-only", timeoutMs: 5_000, maxAttempts: 2,
  capabilities: operation === "metrics" ? ["external-read", "monitoring"] : ["external-read"],
  connectorRequirement: { providerId: "aws", capabilities: [specs[operation].capability] }
}));

export function lambdaToolSchema(id: string, version: number): ModelSchema | null {
  for (const operation of operations) {
    if (specs[operation].version !== version) continue;
    if (schemaRef(operation, "input").id === id) return specs[operation].input;
    if (schemaRef(operation, "output").id === id) return specs[operation].output;
  }
  return null;
}
function identity(id: string, region: string | undefined) {
  const resource = lambdaResource(id, region);
  if (!resource) throw new ToolGatewayError("RESOURCE_SCOPE");
  return resource;
}

function evidence(operation: Operation, request: ToolAdapterRequest) {
  return { synthetic: true as const, tool: ref(operation), dataset: lambdaDataset, observedAt: request.observedAt };
}
function adapterId(operation: Operation) { return "synthetic-lambda-" + operation; }

export function lambdaExecutables(provider: LambdaDataProvider) {
  function inventory(request: ToolAdapterRequest) {
    return {
      ...evidence("inventory", request), complete: true,
      functions: request.inventory.map(row => ({ resource: identity(row.id, row.region), kind: "lambda-function",
        eligibleCapabilities: ["lambda:inventory"], inventoryRevision: row.inventoryRevision }))
    };
  }
  const configuration = {
    raw: LambdaConfigPayloadDto,
    project(raw: unknown, request: ToolAdapterRequest) {
      return { ...evidence("configuration", request), resource: identity(request.resource.id, request.resource.region), configuration: raw };
    }
  };
  const metrics = {
    raw: LambdaMetricsPayloadDto,
    project(raw: unknown, request: ToolAdapterRequest) {
      const { metric, statistic, periodSeconds, window } = LambdaMetricsV2InputDto.parse(request.arguments);
      return { ...evidence("metrics", request), ...LambdaMetricsPayloadDto.parse(raw), resource: identity(request.resource.id, request.resource.region),
        metric, statistic, periodSeconds, window: anchoredLambdaWindow(window, request.observedAt, periodSeconds),
        unit: metric === "Duration" ? "Milliseconds" : "Count" };
    }
  };
  const logs = {
    raw: LambdaLogsPayloadDto,
    project(raw: unknown, request: ToolAdapterRequest) {
      const { window: input, limit, category } = LambdaLogsInputDto.parse(request.arguments);
      const { events, truncated, coverage } = LambdaLogsPayloadDto.parse(raw);
      if (events.length > limit || (truncated && events.length !== limit) || events.some(event => category && event.category !== category)) {
        throw new ToolGatewayError("INVALID_OUTPUT");
      }
      return { ...evidence("logs", request), resource: identity(request.resource.id, request.resource.region),
        window: anchoredLambdaWindow(input, request.observedAt), truncated, coverage,
        events: events.map(({ eventId, timestamp, category, durationMs, initializationMs, memoryUsedMb }) =>
          ({ eventId, timestamp, category, durationMs, initializationMs, memoryUsedMb })) };
    }
  };
  const projectors = { inventory: { raw: LambdaListOutputDto, project: (_raw: unknown, request: ToolAdapterRequest) => inventory(request) },
    configuration, metrics, logs };
  const registrations: ExecutableTool[] = operations.map(operation => ({
    tool: ref(operation), inputSchema: schemaRef(operation, "input"), outputSchema: schemaRef(operation, "output"),
    adapterId: adapterId(operation), provider: "aws", capability: specs[operation].capability,
    capabilities: operation === "metrics" ? ["external-read", "monitoring"] : ["external-read"],
    accepts: () => true, rawOutput: projectors[operation].raw, project: projectors[operation].project,
    resource: args => {
      if (operation === "inventory") return { kind: "inventory", region: LambdaListInputDto.parse(args).region };
      const { resourceId, region } = specs[operation].input.parse(args);
      return { kind: "single", target: { id: resourceId, region } };
    }
  }));
  const adapters: ReadToolAdapter[] = operations.map(operation => ({
    id: adapterId(operation), capability: specs[operation].capability,
    async prepare(request) {
      if (operation === "inventory") return async (_timeout, signal) => { signal.throwIfAborted(); return inventory(request); };
      const capability = specs[operation].capability;
      const resource = identity(request.resource.id, request.resource.region);
      const { connectorId, observedAt, attemptId, operationKey } = request;
      const context = (timeoutMs: number, signal: AbortSignal): LambdaReadContext =>
        ({ connectorId, observedAt, attemptId, operationKey, resource, capability, timeoutMs, signal });
      if (operation === "configuration") return (timeout, signal) => provider.configuration(context(timeout, signal));
      if (operation === "metrics") {
        const { window: input, periodSeconds, metric, statistic } = LambdaMetricsV2InputDto.parse(request.arguments);
        const window = anchoredLambdaWindow(input, observedAt, periodSeconds);
        if (window.end > observedAt) throw new ToolGatewayError("INVALID_ARGUMENTS");
        return (timeout, signal) => provider.metrics(context(timeout, signal), { window, metric, statistic, periodSeconds });
      }
      const { window: input, limit, category } = LambdaLogsInputDto.parse(request.arguments);
      const window = anchoredLambdaWindow(input, observedAt);
      if (window.end > observedAt) throw new ToolGatewayError("INVALID_ARGUMENTS");
      return (timeout, signal) => provider.logs(context(timeout, signal), { window, limit, category });
    }
  }));
  return { registrations, adapters };
}
