import { apiContract } from "@agentcontext/contracts";
import type { PublicationService } from "@agentcontext/application";
import type { Handler } from "../index";
import { type ActorAuthentication, actor, invalid, parseBody } from "../validation";

export function publicationOperations(service: () => Promise<PublicationService>, authentication: () => Promise<ActorAuthentication>) {
  return {
    listPublicationReviews: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listPublicationReviews.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).list(user, params.data.id) } };
    },
    listDocumentPublications: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listDocumentPublications.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).history(user, params.data.id, params.data.documentId) } };
    },
    submitPublicationReview: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.submitPublicationReview.pathParams.safeParse(request.params);
      const body = apiContract.submitPublicationReview.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).submit(user, params.data.id, params.data.documentId, body.data.expectedRevisionId) } };
    },
    getProtectedPublicationProjection: async (request) => {
      const { pathParams, responses } = apiContract.getProtectedPublicationProjection;
      const params = pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const user = await actor(request, await authentication(), false);
      const projection = await (await service()).projection(user, params.data.id, params.data.reviewId);
      return { status: 200, body: responses[200].parse({ data: projection }) };
    },
    authorizePublicationReviewer: async (request) => {
      const contract = apiContract.authorizePublicationReviewer;
      const user = await actor(request, await authentication(), true);
      const params = contract.pathParams.safeParse(request.params);
      const body = contract.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const data = await (await service()).authorizeReviewer(user, params.data.id, params.data.reviewId, body.data);
      return { status: 200, body: contract.responses[200].parse({ data }) };
    },
    revokePublicationReviewer: async (request) => {
      const contract = apiContract.revokePublicationReviewer;
      const user = await actor(request, await authentication(), true);
      const params = contract.pathParams.safeParse(request.params);
      const body = contract.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const data = await (await service()).revokeReviewer(user, params.data.id, params.data.reviewId, body.data.expectedVersion);
      return { status: 200, body: contract.responses[200].parse({ data }) };
    },
    requestPublicationChanges: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.requestPublicationChanges.pathParams.safeParse(request.params);
      const body = apiContract.requestPublicationChanges.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).requestChanges(user, params.data.id, params.data.reviewId, body.data) } };
    },
    approvePublicationReview: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.approvePublicationReview.pathParams.safeParse(request.params);
      const body = apiContract.approvePublicationReview.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).approve(user, params.data.id, params.data.reviewId, body.data.expectedVersion) } };
    },
    publishReview: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.publishReview.pathParams.safeParse(request.params);
      const body = apiContract.publishReview.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).publish(user, params.data.id, params.data.reviewId, body.data.expectedVersion) } };
    },
    archivePublication: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.archivePublication.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.archivePublication.body.safeParse(parseBody(request.body)).success) return invalid();
      await (await service()).archive(user, params.data.id, params.data.documentId, params.data.publicationId);
      return { status: 204, body: null };
    },
    retryPublicationIndexing: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.retryPublicationIndexing.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.retryPublicationIndexing.body.safeParse(parseBody(request.body)).success) return invalid();
      const publication = await (await service()).retryIndexing(user, params.data.id, params.data.documentId, params.data.publicationId);
      return { status: 200, body: { data: publication } };
    }
  } satisfies Record<"listPublicationReviews" | "listDocumentPublications" | "submitPublicationReview" | "requestPublicationChanges" |
    "approvePublicationReview" | "publishReview" | "archivePublication" | "retryPublicationIndexing" |
    "getProtectedPublicationProjection" | "authorizePublicationReviewer" | "revokePublicationReviewer", Handler>;
}
