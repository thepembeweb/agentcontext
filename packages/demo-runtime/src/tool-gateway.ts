import { ProtectedToolGateway, ToolRegistry, type ToolGatewayDependencies } from "@agentcontext/application/execution";
import { SyntheticMetricsAdapter, syntheticCheckoutResource } from "@agentcontext/adapters-mock/execution";
import { ToolArgumentsDto, CheckpointJsonDto } from "@agentcontext/contracts/execution";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";

import { jiraRegistration } from "./jira-task";
import type { SyntheticJira } from "@agentcontext/adapters-mock/execution";
import { approvalPreview } from "./approval-preview";
import { SyntheticMetricsEnvelopeDto } from "@agentcontext/contracts/model-gateway-fixtures";
import type { LambdaDataProvider } from "@agentcontext/ports";
import { lambdaExecutables } from "./lambda-tools";
import type { ExecutableTool, ProtectedKnowledgeTool } from "@agentcontext/ports/execution";
import { githubFixtureTools } from "./github-repository-tools";
import { modelFixtureSchemas } from "./model-gateway";

export const metricsRegistration = {
  tool: { id: "lambda-metrics", version: 1 },
  inputSchema: { id: "schema-lambda-metrics-input", version: 1 }, outputSchema: { id: "schema-lambda-metrics-output", version: 1 },
  adapterId: "synthetic-checkout-metrics", provider: "aws", capability: "cloudwatch:metrics", capabilities: ["external-read", "monitoring"],
  resource: syntheticCheckoutResource,
  accepts: args => args.functionName === "checkout",
  rawOutput: SyntheticMetricsEnvelopeDto,
  project: value => {
    const { synthetic, p95Ms, minutes } = SyntheticMetricsEnvelopeDto.parse(value);
    return { synthetic, p95Ms, minutes };
  }
} satisfies ExecutableTool;
export function createToolGateway(deps: Omit<ToolGatewayDependencies, "registry" | "codecs" | "approvalPreview"> & { knowledge?: readonly ProtectedKnowledgeTool[] }, adapter: SyntheticMetricsAdapter, data: LambdaDataProvider, jira?: SyntheticJira) {
  const { registrations, adapters } = lambdaExecutables(data);
  return new ProtectedToolGateway({ ...deps, approvalPreview, registry: new ToolRegistry([metricsRegistration, ...registrations, ...githubFixtureTools.map(tool => tool.entry), ...(jira ? [jiraRegistration] : [])], [adapter, ...adapters, ...githubFixtureTools.map(tool => tool.adapter), ...(jira ? [jira] : [])], modelFixtureSchemas, deps.knowledge),
    codecs: { definition: ToolDefinitionDto, args: ToolArgumentsDto, bounded: CheckpointJsonDto } });
}
