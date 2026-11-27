import { ProtectedToolGateway, ToolRegistry, type ToolGatewayDependencies } from "@agentcontext/application/execution";
import { SyntheticMetricsAdapter } from "@agentcontext/adapters-mock/execution";
import { ToolArgumentsDto, CheckpointJsonDto } from "@agentcontext/contracts/execution";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";

import { SyntheticMetricsEnvelopeDto } from "@agentcontext/contracts/model-gateway-fixtures";
import type { ExecutableTool } from "@agentcontext/ports/execution";
import { modelFixtureSchemas } from "./model-gateway";

export const metricsRegistration: ExecutableTool = {
  tool: { id: "lambda-metrics", version: 1 },
  inputSchema: { id: "schema-lambda-metrics-input", version: 1 }, outputSchema: { id: "schema-lambda-metrics-output", version: 1 },
  adapterId: "synthetic-checkout-metrics", provider: "aws", capability: "cloudwatch:metrics", capabilities: ["external-read", "monitoring"],
  resource: { id: "arn:aws:lambda:eu-west-1:000000000000:function:checkout", region: "eu-west-1" },
  accepts: args => args.functionName === "checkout",
  rawOutput: SyntheticMetricsEnvelopeDto,
  project: value => {
    const { synthetic, p95Ms, minutes } = SyntheticMetricsEnvelopeDto.parse(value);
    return { synthetic, p95Ms, minutes };
  }
};
export function createToolGateway(deps: Omit<ToolGatewayDependencies, "registry" | "codecs">, adapter: SyntheticMetricsAdapter) {
  return new ProtectedToolGateway({ ...deps, registry: new ToolRegistry([metricsRegistration], [adapter], modelFixtureSchemas),
    codecs: { definition: ToolDefinitionDto, args: ToolArgumentsDto, bounded: CheckpointJsonDto } });
}
