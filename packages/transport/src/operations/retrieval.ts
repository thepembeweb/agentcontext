import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService, RetrievalService } from "@agentcontext/application";
import type { Handler } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function retrievalOperations(service: () => Promise<RetrievalService>, authentication: () => Promise<AuthenticationService>) {
  return {
    searchKnowledge: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.searchKnowledge.pathParams.safeParse(request.params);
      const body = apiContract.searchKnowledge.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).search(user, params.data.id, body.data) } };
    }
  } satisfies Record<"searchKnowledge", Handler>;
}
