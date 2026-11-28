import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function approvalOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  const read = (operation: "listHumanApprovals" | "getHumanApproval"): Handler => async request => {
    const { authentication, approvals } = await deps.investigationContext();
    const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
    const route = apiContract[operation], path = route.pathParams.safeParse(request.params);
    if (!path.success || !route.query.safeParse(request.query ?? {}).success) return invalid();
    const actor = { organisationId: user.organisationId, principalId: user.id, requestId: request.requestId };
    const result = "approvalId" in path.data && typeof path.data.approvalId === "string" ? await approvals.detail(actor, path.data.id, path.data.approvalId, current) :
      await approvals.list(actor, path.data.id, current);
    return { status: 200, sessionCurrent: current, policyCurrent: result.current, body: { data: result.data } };
  };
  return {
    listHumanApprovals: read("listHumanApprovals"), getHumanApproval: read("getHumanApproval"),
    resolveHumanApproval: async request => {
      const { authentication, approvals, wake } = await deps.investigationContext();
      const { actor, current } = await executionMutationActor(request, authentication);
      const route = apiContract.resolveHumanApproval, path = route.pathParams.safeParse(request.params);
      const input = route.body.safeParse(parseBody(request.body));
      if (!path.success || !input.success) return invalid();
      const result = await approvals.resolve(actor, path.data.id, path.data.approvalId, input.data, current);
      wake();
      return { status: 200, sessionCurrent: current, policyCurrent: result.current, body: { data: result.data } };
    }
  } satisfies Record<"listHumanApprovals" | "getHumanApproval" | "resolveHumanApproval", Handler>;
}
