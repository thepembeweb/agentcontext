import { apiContract } from "@agentcontext/contracts";
import type { AgentService } from "@agentcontext/application";
import type { Handler } from "../index";
import { invalid, parseBody, principal } from "../validation";

export function agentOperations(service: AgentService) {
  return {
    listAgents: async (request) => {
      const user = principal(request);
      const params = apiContract.listAgents.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await service.list(params.data.id, user) } };
    },
    createAgent: async (request) => {
      const user = principal(request);
      const params = apiContract.createAgent.pathParams.safeParse(request.params);
      const body = apiContract.createAgent.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await service.create({ workspaceId: params.data.id, principal: user, ...body.data }) } };
    }
  } satisfies Record<"listAgents" | "createAgent", Handler>;
}
