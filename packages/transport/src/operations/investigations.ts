import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function investigationOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  return {
    startInvestigation: async request => {
      const context = await deps.investigationContext();
      const user = await actor(request, context.authentication, true);
      const route = apiContract.startInvestigation;
      const params = route.pathParams.safeParse(request.params), input = route.body.safeParse(parseBody(request.body));
      if (!params.success || !input.success) return invalid();
      const record = await context.service.create(user, params.data.id, input.data);
      await context.processQueued();
      // Session or generation can change while the real graph is running.
      const currentUser = await actor(request, context.authentication, true);
      const current = await context.service.get(currentUser, params.data.id, record.id);
      return {
        status: 202, body: {
          data: {
            executionId: record.id, status: current.status,
            failureCode: current.terminalOutcome?.status === "failed" ? current.terminalOutcome.code : null
          }
        }
      };
    },
    getInvestigationResult: async request => {
      const { service, authentication } = await deps.investigationContext();
      const user = await actor(request, authentication, false);
      const params = apiContract.getInvestigationResult.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await service.getResult(user, params.data.id, params.data.executionId) } };
    }
  } satisfies Record<"startInvestigation" | "getInvestigationResult", Handler>;
}
