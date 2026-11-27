import { canonicalJson, sha256, type ModelJson, type ToolDefinition } from "@agentcontext/domain";
import { GraphExecutionError, type ToolAttemptOutcome } from "@agentcontext/domain/execution";
import type { ModelSchema } from "@agentcontext/ports";
import type { ToolGateway, ToolGatewayContext } from "@agentcontext/ports/execution";

/** One offline fixture. The trusted mapping is a single connector/resource/region tuple. */
export class SyntheticMetricsGateway implements ToolGateway {
  private readonly results = new Map<string, ModelJson>();
  private readonly resource = { id: "arn:aws:lambda:eu-west-1:000000000000:function:checkout", region: "eu-west-1" };
  private readonly issued = new Set<string>();
  dispatchCount = 0;

  constructor(private readonly inputSchema: ModelSchema, private readonly outputSchema: ModelSchema) {}

  supports(tool: ToolDefinition): boolean {
    return tool.id === "lambda-metrics" && tool.version === 1 && tool.sideEffect === "read-only" &&
      tool.status === "active" && tool.inputSchema.id === "schema-lambda-metrics-input" && tool.inputSchema.version === 1 &&
      tool.outputSchema.id === "schema-lambda-metrics-output" && tool.outputSchema.version === 1;
  }

  selectResource(execution: ToolGatewayContext["execution"]) {
    const snapshot = execution.compositionSnapshot;
    const binding = snapshot.tools.find(({ tool }) => tool.id === "lambda-metrics" && tool.version === 1);
    const connector = snapshot.connectorBindings.find((item) => item.connectorId === binding?.connectorId);
    return connector?.connectorId === "connector-northstar-aws" && connector.resourceIds.includes(this.resource.id) &&
      connector.regions?.includes(this.resource.region) ? { ...this.resource } : null;
  }

  async dispatch(context: ToolGatewayContext, request: Parameters<ToolGateway["dispatch"]>[1]): Promise<ToolAttemptOutcome> {
    const { receipt, tool, resource } = request;
    const expected = this.selectResource(context.execution);
    context.check();
    if (context.signal.aborted || !expected || resource?.id !== expected.id || resource.region !== expected.region ||
        receipt.fence.executionId !== context.execution.id || receipt.fence.simulationGeneration !== context.execution.simulationGeneration ||
        receipt.attemptId !== receipt.invocationId + ":a" + receipt.ordinal || !/^[a-f0-9]{64}$/u.test(request.idempotencyKey) ||
        tool.id !== "lambda-metrics" || tool.version !== 1 || !this.inputSchema.safeParse(request.arguments).success || typeof request.arguments.minutes !== "number" ||
        request.arguments.functionName !== "checkout") return { effect: "not-executed", code: "rejected" };
    const value = { synthetic: true, p95Ms: 620, minutes: request.arguments.minutes };
    if (!this.outputSchema.safeParse(value).success) return { effect: "not-executed", code: "rejected" };
    const hash = await sha256(canonicalJson(request.arguments));
    context.checkAdmission(receipt, request.idempotencyKey, tool, resource, hash);
    const dispatchKey = this.key(context, receipt.invocationId, receipt.attemptId);
    if (this.issued.has(dispatchKey)) return { effect: "unknown", code: "unobserved" };
    this.issued.add(dispatchKey);
    this.dispatchCount++;
    const ref = "synthetic:" + receipt.attemptId;
    this.results.set(this.key(context, receipt.invocationId, ref), value);
    return { effect: "completed", resultRef: ref };
  }

  retrieve(context: ToolGatewayContext, invocationId: string, resultRef: string) {
    context.checkResult(invocationId, resultRef);
    const value = this.results.get(this.key(context, invocationId, resultRef));
    if (!this.outputSchema.safeParse(value).success || value === undefined) throw new GraphExecutionError("INVALID_TOOL_RESPONSE");
    return structuredClone(value);
  }

  private key({ execution }: ToolGatewayContext, invocationId: string, ref: string) {
    return JSON.stringify([execution.organisationId, execution.workspaceId, execution.id, execution.simulationGeneration, invocationId, ref]);
  }
}
