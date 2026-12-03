import { apiContract } from "@agentcontext/contracts";
import type { KnowledgeFreshnessService, RetrievalService } from "@agentcontext/application";
import type { Handler } from "../index";
import { type ActorAuthentication, actor, invalid, parseBody } from "../validation";

export function retrievalOperations(service: () => Promise<RetrievalService>,
  freshness: () => Promise<KnowledgeFreshnessService>, authentication: () => Promise<ActorAuthentication>) {
  return {
    searchKnowledge: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.searchKnowledge.pathParams.safeParse(request.params);
      const body = apiContract.searchKnowledge.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: await (await service()).searchWithDiagnostics(user, params.data.id, body.data) };
    },
    getCitation: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getCitation.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const citation = await (await service()).getCitation(user, params.data.id, params.data.documentId,
        params.data.revisionId, params.data.chunkId);
      return { status: 200, body: { data: citation } };
    },
    getKnowledgeFreshness: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getKnowledgeFreshness.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await freshness()).overview(user, params.data.id) } };
    }
  } satisfies Record<"searchKnowledge" | "getCitation" | "getKnowledgeFreshness", Handler>;
}
