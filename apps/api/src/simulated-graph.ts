import { LangGraphExecutionHandler } from "@agentcontext/agent-framework";
import { SyntheticMetricsGateway } from "@agentcontext/adapters-mock/execution";
import { LambdaMetricsInputDto, SyntheticMetricsOutputDto } from "@agentcontext/contracts/model-gateway-fixtures";
import { createScriptedModelGateway, demoModelScenario } from "@agentcontext/demo-runtime/model-gateway";
import type { Clock, CompositionDefinitions, ModelGateway, ModelScheduler } from "@agentcontext/ports";

/** Server-only synthetic workload. Each provider assignment is bound to this exact logical request. */
export function simulatedGraphHandler(clock: Clock, catalog: CompositionDefinitions, scheduler?: ModelScheduler) {
  const tools = new SyntheticMetricsGateway(LambdaMetricsInputDto, SyntheticMetricsOutputDto);
  const model: ModelGateway = { invoke(request, controls) {
    const scenario = request.tools.length && request.modelCallId === "turn-1" ? "single-tool" :
      request.composition.modelConfiguration.outputSchema ? "structured" : "text";
    const { assignment } = demoModelScenario(scenario, request.executionId, request.modelCallId);
    const scripted = createScriptedModelGateway({ clock, catalog, ...(scheduler && { scheduler }), assignments: [{
      ...assignment, identity: { ...assignment.identity, organisationId: request.composition.organisationId,
        workspaceId: request.composition.workspaceId }
    }] });
    return scripted.invoke(request, controls);
  } };
  return new LangGraphExecutionHandler({ model, tools, catalog });
}
