import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function connectorGovernanceOperations(deps: Pick<TransportDependencies, "awsContext">) {
  const mutate = (name: "createConnectorGrant" | "revokeConnectorGrant" | "revokeConnectorCredential"): Handler => async request => {
    const { governance, authentication } = await deps.awsContext();
    const { actor, current } = await executionMutationActor(request, authentication);
    let result;
    if (name === "createConnectorGrant") {
      const params = apiContract.createConnectorGrant.pathParams.safeParse(request.params);
      const input = apiContract.createConnectorGrant.body.safeParse(parseBody(request.body));
      if (!params.success || !input.success) return invalid();
      result = await governance.create(actor, params.data.id, params.data.connectorId, input.data, current);
    } else {
      const params = name === "revokeConnectorGrant" ? apiContract.revokeConnectorGrant.pathParams.safeParse(request.params) :
        apiContract.revokeConnectorCredential.pathParams.safeParse(request.params);
      const input = apiContract[name].body.safeParse(parseBody(request.body));
      if (!params.success || !input.success) return invalid();
      const grantId = "grantId" in params.data && typeof params.data.grantId === "string" ? params.data.grantId : null;
      if (name === "revokeConnectorGrant" && !grantId) return invalid();
      result = await governance.revoke(actor, params.data.id, params.data.connectorId, grantId, input.data.expectedRevision, current);
    }
    return { status: name === "createConnectorGrant" ? 201 : 200, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
  };
  return {
    inspectConnectorGovernance: async request => {
      const { governance, authentication } = await deps.awsContext();
      const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
      const params = apiContract.inspectConnectorGovernance.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const result = await governance.inspect({ principalId: user.id, organisationId: user.organisationId, requestId: request.requestId },
        params.data.id, params.data.connectorId, current);
      return { status: 200, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
    },
    createConnectorGrant: mutate("createConnectorGrant"), revokeConnectorGrant: mutate("revokeConnectorGrant"),
    revokeConnectorCredential: mutate("revokeConnectorCredential")
  } satisfies Record<"inspectConnectorGovernance" | "createConnectorGrant" | "revokeConnectorGrant" | "revokeConnectorCredential", Handler>;
}
