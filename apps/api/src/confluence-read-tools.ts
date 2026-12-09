import type { AtlassianOperationalBinding } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianConfluenceEvidence, atlassianConfluenceRead, atlassianConfluenceReadResult, confluenceReadCapability, confluenceReadCatalogue, confluenceReadLimits,
  confluenceReadId, confluenceReadVersion, confluenceReadResource, type ConfluenceReadId } from "@agentcontext/contracts/confluence-reads";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { ToolDefinition } from "@agentcontext/domain";
import type { ExecutableTool, ReadToolAdapter } from "@agentcontext/ports/execution";
import type { Clock } from "@agentcontext/ports";
import { CheckpointJsonDto, ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import type { MongoExecutionTools } from "@agentcontext/adapters-mongodb";
import type { DurableToolEffects } from "@agentcontext/ports/execution";

type ConfluenceReadWorkload = {
  binding(input: { id: string }): Promise<AtlassianOperationalBinding>;
  readConfluence(input: unknown, cancellation: AbortSignal): Promise<unknown>;
  retrieveConfluence(input: unknown, cancellation: AbortSignal): Promise<unknown>;
};

/** Used only when the protected offline Atlassian credential workload is explicitly configured. */
export function confluenceReadRegistrations(attribution: Pick<ToolDefinition, "createdAt" | "createdBy">,
  workload: ConfluenceReadWorkload, clock: Clock) {
  return (Object.keys(confluenceReadCatalogue) as ConfluenceReadId[]).map(id => {
    const tool = { id, version: confluenceReadVersion }, { args, result } = confluenceReadCatalogue[id];
    const definition: ToolDefinition = {
      ...tool, ...attribution, status: "active", sideEffect: "read-only", timeoutMs: 30_000, maxAttempts: 1,
      name: id, description: "Read authorized Confluence Cloud resources in the protected deterministic workload.",
      inputSchema: { id: id + ".input", version: confluenceReadVersion },
      outputSchema: { id: id + ".output", version: confluenceReadVersion },
      capabilities: ["external-read"], connectorRequirement: { providerId: "confluence", capabilities: [confluenceReadCapability] }
    };
    const entry: ExecutableTool = {
      tool, inputSchema: definition.inputSchema, outputSchema: definition.outputSchema, adapterId: id,
      provider: "confluence", capability: confluenceReadCapability, capabilities: definition.capabilities,
      accepts: value => args.safeParse(value).success,
      resource(value) {
        const parsed = args.safeParse(value);
        if (!parsed.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
        const target = confluenceReadResource({ args: parsed.data });
        return target ? { kind: "single", target: { id: target } } : { kind: "inventory" };
      },
      rawOutput: result, project: value => value
    };
    const adapter: ReadToolAdapter = {
      id, capability: confluenceReadCapability,
      async prepare() { throw new ToolGatewayError("INVALID_RECEIPT"); },
      async executeAdmitted(request, receipt, timeoutMs, signal) {
        const deadline = clock.now().getTime() + Math.min(timeoutMs, definition.timeoutMs);
        const resources = (request.resource.members ?? [request.resource]).map(row => row.id).sort();
        const binding = await workload.binding({ id: request.connectorId });
        if (binding.id !== request.connectorId || signal.aborted || clock.now().getTime() >= deadline) {
          throw new ToolGatewayError("CONNECTOR_PERMISSION");
        }
        const derived = atlassianConfluenceRead.safeParse({ ...binding, operation: id, args: request.arguments,
          resources, receipt, deadline, requestBudget: confluenceReadLimits.requests });
        if (!derived.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
        const observed = atlassianConfluenceReadResult.safeParse(await workload.readConfluence(derived.data, signal));
        if (!observed.success || !result.safeParse(observed.data.result).success ||
            observed.data.binding.id !== binding.id || observed.data.binding.grantGeneration !== binding.grantGeneration) {
          throw new ToolGatewayError("INVALID_OUTPUT");
        }
        return { effect: "completed", resultRef: "tool:" + receipt.attemptId };
      }
    };
    return { definition, entry, adapter, schemas: [{ reference: definition.inputSchema, schema: args },
      { reference: definition.outputSchema, schema: result }] };
  });
}


/** Only the protected worker can issue, settle, or reauthorize a Confluence result. */
export function confluenceReadEffects(ledger: Pick<MongoExecutionTools, "find" | "retrieve">,
  workload: ConfluenceReadWorkload, clock: Clock, signal: AbortSignal): DurableToolEffects {
  const refuse = async (): Promise<never> => { throw new ToolGatewayError("INVALID_RECEIPT"); };
  return {
    markIssue: refuse,
    publish: refuse,
    async retrieve(invocationId, ref) {
      if (signal.aborted) return null;
      const invocation = await ledger.find(invocationId);
      const attempt = invocation?.attempts.at(-1);
      if (invocation?.status !== "succeeded" || !invocation.connectorId || !attempt || ref !== "tool:" + attempt.attemptId ||
          !confluenceReadId(invocation.tool.id) || invocation.tool.version !== confluenceReadVersion) return null;

      const filled = await ledger.retrieve(invocationId, ref);
      const evidence = atlassianConfluenceEvidence.safeParse(filled?.value);
      if (!filled || !evidence.success || evidence.data.binding.id !== invocation.connectorId) return null;
      // A replay compares current provider evidence against this exact stored result in the protected worker.
      const receipt = ToolAttemptReceiptDto.parse({ invocationId, attemptId: attempt.attemptId,
        ordinal: attempt.ordinal, fence: attempt.fence });
      const raw = await workload.retrieveConfluence({ ...evidence.data.binding, operation: invocation.tool.id,
        args: evidence.data.args, resources: evidence.data.resources, receipt,
        deadline: clock.now().getTime() + 30_000, requestBudget: confluenceReadLimits.requests }, signal).catch(() => null);
      const verified = atlassianConfluenceReadResult.safeParse(raw);
      if (signal.aborted || !verified.success || !confluenceReadCatalogue[invocation.tool.id].result.safeParse(verified.data.result).success) return null;
      return { ...filled, value: CheckpointJsonDto.parse(verified.data.result) };
    }
  };
}
