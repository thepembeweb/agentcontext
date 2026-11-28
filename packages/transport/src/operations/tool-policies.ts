import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function toolPolicyOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  return {
    listToolPolicies: async request => {
      const { authentication, toolPolicies } = await deps.investigationContext();
      const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
      const path = apiContract.listToolPolicies.pathParams.safeParse(request.params);
      if (!path.success || !apiContract.listToolPolicies.query.safeParse(request.query ?? {}).success) return invalid();
      const result = await toolPolicies.list({ organisationId: user.organisationId, principalId: user.id, requestId: request.requestId }, path.data.id, current);
      return { status: 200, sessionCurrent: current, policyCurrent: result.current, body: { data: result.data } };
    },
    createToolPolicy: async request => {
      const { authentication, toolPolicies } = await deps.investigationContext();
      const { actor, current } = await executionMutationActor(request, authentication);
      const path = apiContract.createToolPolicy.pathParams.safeParse(request.params);
      const input = apiContract.createToolPolicy.body.safeParse(parseBody(request.body));
      if (!path.success || !input.success) return invalid();
      const result = await toolPolicies.save(actor, path.data.id, input.data, current);
      return { status: 201, sessionCurrent: current, policyCurrent: result.current, body: { data: result.data } };
    },
    updateToolPolicy: async request => {
      const { authentication, toolPolicies } = await deps.investigationContext();
      const { actor, current } = await executionMutationActor(request, authentication);
      const path = apiContract.updateToolPolicy.pathParams.safeParse(request.params);
      const input = apiContract.updateToolPolicy.body.safeParse(parseBody(request.body));
      if (!path.success || !input.success) return invalid();
      const result = await toolPolicies.save(actor, path.data.id, input.data.policy, current,
        { id: path.data.policyId, expectedRevision: input.data.expectedRevision });
      return { status: 200, sessionCurrent: current, policyCurrent: result.current, body: { data: result.data } };
    }
  } satisfies Record<"listToolPolicies" | "createToolPolicy" | "updateToolPolicy", Handler>;
}
