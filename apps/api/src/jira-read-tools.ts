import type { AtlassianOperationalBinding } from "@agentcontext/contracts/atlassian-onboarding";
import { atlassianJiraEvidence, atlassianJiraRead, atlassianJiraReadResult, jiraReadCapability, jiraReadCatalogue, jiraReadLimits,
  jiraReadId, jiraReadVersion, type JiraReadId } from "@agentcontext/contracts/jira-reads";
import { ToolGatewayError } from "@agentcontext/domain/tool-gateway";
import type { ToolDefinition } from "@agentcontext/domain";
import type { ExecutableTool, ReadToolAdapter } from "@agentcontext/ports/execution";
import type { Clock } from "@agentcontext/ports";
import { CheckpointJsonDto, ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import type { MongoExecutionTools } from "@agentcontext/adapters-mongodb";
import type { DurableToolEffects } from "@agentcontext/ports/execution";

type JiraReadWorkload = {
  binding(input: { id: string }): Promise<AtlassianOperationalBinding>;
  readJira(input: unknown, cancellation: AbortSignal): Promise<unknown>;
  retrieveJira(input: unknown, cancellation: AbortSignal): Promise<unknown>;
};

/** Used only when the protected offline Atlassian credential workload is explicitly configured. */
export function jiraReadRegistrations(attribution: Pick<ToolDefinition, "createdAt" | "createdBy">,
  workload: JiraReadWorkload, clock: Clock) {
  return (Object.keys(jiraReadCatalogue) as JiraReadId[]).map(id => {
    const tool = { id, version: jiraReadVersion }, { args, result } = jiraReadCatalogue[id];
    const definition: ToolDefinition = {
      ...tool, ...attribution, status: "active", sideEffect: "read-only", timeoutMs: 30_000, maxAttempts: 1,
      name: id, description: "Read authorized Jira Cloud resources in the protected deterministic workload.",
      inputSchema: { id: id + ".input", version: jiraReadVersion },
      outputSchema: { id: id + ".output", version: jiraReadVersion },
      capabilities: ["external-read"], connectorRequirement: { providerId: "jira", capabilities: [jiraReadCapability] }
    };
    const entry: ExecutableTool = {
      tool, inputSchema: definition.inputSchema, outputSchema: definition.outputSchema, adapterId: id,
      provider: "jira", capability: jiraReadCapability, capabilities: definition.capabilities,
      accepts: value => args.safeParse(value).success,
      resource(value) {
        const parsed = args.safeParse(value);
        if (!parsed.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
        return "projectId" in parsed.data && typeof parsed.data.projectId === "string"
          ? { kind: "single", target: { id: parsed.data.projectId } }
          : { kind: "inventory" };
      },
      rawOutput: result, project: value => value
    };
    const adapter: ReadToolAdapter = {
      id, capability: jiraReadCapability,
      async prepare() { throw new ToolGatewayError("INVALID_RECEIPT"); },
      async executeAdmitted(request, receipt, timeoutMs, signal) {
        const deadline = clock.now().getTime() + Math.min(timeoutMs, definition.timeoutMs);
        const projects = (request.resource.members ?? [request.resource]).map(row => row.id).sort();
        const binding = await workload.binding({ id: request.connectorId });
        if (binding.id !== request.connectorId || signal.aborted || clock.now().getTime() >= deadline) {
          throw new ToolGatewayError("CONNECTOR_PERMISSION");
        }
        const derived = atlassianJiraRead.safeParse({ ...binding, operation: id, args: request.arguments,
          projects, receipt, deadline, requestBudget: jiraReadLimits.requests });
        if (!derived.success) throw new ToolGatewayError("INVALID_ARGUMENTS");
        const observed = atlassianJiraReadResult.safeParse(await workload.readJira(derived.data, signal));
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


/** Only the protected worker can issue, settle, or reauthorize a Jira result. */
export function jiraReadEffects(ledger: Pick<MongoExecutionTools, "find" | "retrieve">,
  workload: JiraReadWorkload, clock: Clock, signal: AbortSignal): DurableToolEffects {
  const refuse = async (): Promise<never> => { throw new ToolGatewayError("INVALID_RECEIPT"); };
  return {
    markIssue: refuse,
    publish: refuse,
    async retrieve(invocationId, ref) {
      if (signal.aborted) return null;
      const invocation = await ledger.find(invocationId);
      const attempt = invocation?.attempts.at(-1);
      if (invocation?.status !== "succeeded" || !invocation.connectorId || !attempt || ref !== "tool:" + attempt.attemptId ||
          !jiraReadId(invocation.tool.id) || invocation.tool.version !== jiraReadVersion) return null;

      const filled = await ledger.retrieve(invocationId, ref);
      const evidence = atlassianJiraEvidence.safeParse(filled?.value);
      if (!filled || !evidence.success || evidence.data.binding.id !== invocation.connectorId) return null;
      // A replay compares current provider evidence against this exact stored result in the protected worker.
      const receipt = ToolAttemptReceiptDto.parse({ invocationId, attemptId: attempt.attemptId,
        ordinal: attempt.ordinal, fence: attempt.fence });
      const raw = await workload.retrieveJira({ ...evidence.data.binding, operation: invocation.tool.id,
        args: evidence.data.args, projects: evidence.data.projects, receipt,
        deadline: clock.now().getTime() + 30_000, requestBudget: jiraReadLimits.requests }, signal).catch(() => null);
      const verified = atlassianJiraReadResult.safeParse(raw);
      if (signal.aborted || !verified.success || !jiraReadCatalogue[invocation.tool.id].result.safeParse(verified.data.result).success) return null;
      return { ...filled, value: CheckpointJsonDto.parse(verified.data.result) };
    }
  };
}
