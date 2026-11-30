import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function toolPolicyOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  const list = (operation: "listToolPolicies" | "listJiraPolicyScopes" | "listToolPolicyLifecycle"): Handler => async request => {
    const { authentication, toolPolicies } = await deps.investigationContext();
    const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
    const route = apiContract[operation];
    const path = route.pathParams.safeParse(request.params);
    if (!path.success || !route.query.safeParse(request.query ?? {}).success) return invalid();
    const actor = { organisationId: user.organisationId, principalId: user.id, requestId: request.requestId };
    const result = operation === "listToolPolicyLifecycle"
      ? await toolPolicies.listLifecycle(actor, path.data.id, current)
      : operation === "listJiraPolicyScopes" ? await toolPolicies.listJiraScopes(actor, path.data.id, current)
      : await toolPolicies.list(actor, path.data.id, current);
    return { status: 200, sessionCurrent: current, policyCurrent: result.current, body: { data: result.data } };
  };
  return {
    listJiraPolicyScopes: list("listJiraPolicyScopes"),
    listToolPolicies: list("listToolPolicies"),
    listToolPolicyLifecycle: list("listToolPolicyLifecycle"),
    retireToolPolicy: async request => {
      const { authentication, toolPolicies } = await deps.investigationContext();
      const { actor, current } = await executionMutationActor(request, authentication);
      const path = apiContract.retireToolPolicy.pathParams.safeParse(request.params);
      const input = apiContract.retireToolPolicy.body.safeParse(parseBody(request.body));
      if (!path.success || !input.success) return invalid();
      const result = await toolPolicies.retire(actor, path.data.id, path.data.policyId, input.data.expectedRevision, current);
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
  } satisfies Record<"listJiraPolicyScopes" | "listToolPolicies" | "listToolPolicyLifecycle" | "retireToolPolicy" | "createToolPolicy" | "updateToolPolicy", Handler>;
}
