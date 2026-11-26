import { apiContract } from "@agentcontext/contracts";
import type { AgentService, AuthenticationService } from "@agentcontext/application";
import type { Handler } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function agentOperations(service: () => Promise<AgentService>, authentication: () => Promise<AuthenticationService>) {
  return {
    listAgents: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listAgents.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).list(params.data.id, user) } };
    },
    getAgent: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getAgent.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).get(params.data.id, params.data.agentId, user) } };
    },
    createAgent: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createAgent.pathParams.safeParse(request.params);
      const body = apiContract.createAgent.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).create({ workspaceId: params.data.id, actor: user, ...body.data }) } };
    }
  } satisfies Record<"listAgents" | "getAgent" | "createAgent", Handler>;
}
