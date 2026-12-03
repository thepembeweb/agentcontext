import { knowledgeDecision } from "./scripted-knowledge";
import { LambdaListOutputDto } from "@agentcontext/contracts/lambda-tools";
import type { ModelRequest, ProviderModelOutcome } from "@agentcontext/domain";
import { investigationDecision } from "./scripted-investigation";
import { LangGraphExecutionHandler } from "@agentcontext/agent-framework";
import type { ToolGateway } from "@agentcontext/ports/execution";
import { createScriptedModelGateway, demoModelScenario } from "@agentcontext/demo-runtime/model-gateway";
import type { Clock, CompositionDefinitions, ModelGateway, ModelScheduler } from "@agentcontext/ports";

const demoTools = [
  { id: "lambda-list", version: 2 }, { id: "lambda-config", version: 2 },
  { id: "lambda-metrics", version: 2 }, { id: "lambda-logs", version: 1 }
] as const;

function libraryDemonstration(request: ModelRequest): ProviderModelOutcome | null {
  const output = request.composition.modelConfiguration.outputSchema;
  if (output?.id !== "schema-lambda-library-ack" || output.version !== 1) return null;
  const turn = Number(request.modelCallId.split("-")[1]), tool = demoTools[turn - 1];
  if (!tool) return { kind: "structured", value: { complete: true } };
  if (!request.tools.some(ref => ref.id === tool.id && ref.version === tool.version)) return { kind: "failure", code: "permanent_provider_failure" };
  if (turn === 1) return { kind: "tool-calls", calls: [{ id: "inventory", tool, arguments: {} }] };
  const message = request.messages.find(m => m.role === "tool" && m.toolCallId === "inventory");
  const list = LambdaListOutputDto.safeParse(message?.role === "tool" ? message.value : undefined);
  const target = list.success && list.data.functions[0]?.resource;
  if (!target) return { kind: "failure", code: "permanent_provider_failure" };
  const { resourceId, region } = target;
  return { kind: "tool-calls", calls: [{ id: "library-" + turn, tool, arguments: { resourceId, region,
    ...(turn === 3 && { window: { minutes: 15 }, metric: "Duration", statistic: "p95", periodSeconds: 300 }),
    ...(turn === 4 && { window: { minutes: 15 }, limit: 4 }) } }] };
}

/** Server-only synthetic workload. Each provider assignment is bound to this exact logical request. */
export function simulatedGraphHandler(clock: Clock, catalog: CompositionDefinitions, tools: ToolGateway, scheduler?: ModelScheduler, approvals?: import("@agentcontext/ports").RuntimeApprovals, barrier?: (stage:string)=>Promise<void>, consume?: (id: import("@agentcontext/contracts").FaultName) => boolean) {
  const model = simulatedGraphModel(clock,catalog,scheduler,consume);
  return new LangGraphExecutionHandler({ model, tools, catalog, approvals, ...(barrier && {barrier}) });
}

export function simulatedGraphModel(clock: Clock,catalog: CompositionDefinitions,scheduler?: ModelScheduler,
  consume?: (id: import("@agentcontext/contracts").FaultName) => boolean): ModelGateway {
  return { invoke(request, controls) {
    const scenario = request.tools.length && request.modelCallId === "turn-1" ? "single-tool" :
      request.composition.modelConfiguration.outputSchema ? "structured" : "text";
    const { assignment } = demoModelScenario(scenario, request.executionId, request.modelCallId);
    const schema = request.composition.modelConfiguration.outputSchema;
    const knowledge = schema?.id === "schema-knowledge-decision" && schema.version === 1;
    const investigation = schema?.id === "schema-investigation-decision" && schema.version === 1;
    // The scripted turn incurs its assigned usage. Leave enough of this grant for the same
    // assignment's input exposure and four output tokens at the following model turn.
    const usage = assignment.steps[0]?.result.usage;
    const exposure = assignment.exposure;
    const canFundNextTurn = !!usage &&
      (controls.remaining.maxTotalTokens ?? Infinity) >= usage.totalTokens + exposure.maxInputTokens + usage.outputTokens &&
      (controls.remaining.maxCostUsdMicros ?? Infinity) >= (usage.costUsdMicros ?? 0) +
        (exposure.maxBaseCostUsdMicros ?? 0) + usage.outputTokens * (exposure.maxOutputTokenCostUsdMicros ?? 0);
    const jira = request.composition.graph.id === "graph-workflow" && request.composition.graph.version === 1 &&
      schema?.id === "schema-jira-follow-up-ack" && schema.version === 1;
    const demo: ProviderModelOutcome | null = jira ? request.modelCallId === "turn-1" ?
      {kind:"tool-calls",calls:[{id:"checkout-follow-up", tool:{id:"jira-create-issue",version:1},arguments:{
        projectKey:"CHECKOUT",summary:"Investigate checkout latency",description:"Review the synthetic checkout investigation and verify the latency regression."}}]} :
      {kind:"structured",value:{complete:true}} : investigation ? null : libraryDemonstration(request);
    const scripted = createScriptedModelGateway({ clock, catalog, consume,
      ...((investigation || knowledge) && { decide: provider => (knowledge ? knowledgeDecision : investigationDecision)({ modelCallId: provider.identity.modelCallId,
        messages: provider.messages, tools: provider.tools.map(t => t.tool) }, canFundNextTurn) }), ...(scheduler && { scheduler }), assignments: [{
      ...assignment, ...(demo && { steps: [{ result: { outcome: demo,
        usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10, costUsdMicros: 9, provenance: "scripted" as const } } }] }), identity: { ...assignment.identity, organisationId: request.composition.organisationId,
        workspaceId: request.composition.workspaceId }
    }] });
    return scripted.invoke(request, controls);
  } };
}
