import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService, RefineryExecution, RefineryService, RequestActor } from "@agentcontext/application";
import type { RefineryRecord } from "@agentcontext/domain";
import type { Handler } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function refineryOperations(service: () => Promise<RefineryService>, authentication: () => Promise<AuthenticationService>,
  run: (workspaceId: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>,
    prepare: (service: RefineryService, user: RequestActor) => Promise<RefineryExecution>) => Promise<RefineryRecord>) {
  return {
    listRefinementSessions: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listRefinementSessions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).list(user, params.data.id) } };
    },
    createRefinementSession: async (request) => {
      const params = apiContract.createRefinementSession.pathParams.safeParse(request.params);
      const body = apiContract.createRefinementSession.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await run(params.data.id, (auth) => actor(request, auth, true),
        (refinery, user) => refinery.prepareCreate(user, params.data.id, body.data)) } };
    },
    getRefinementSession: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getRefinementSession.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).get(user, params.data.id, params.data.sessionId) } };
    },
    answerRefinementQuestion: async (request) => {
      const params = apiContract.answerRefinementQuestion.pathParams.safeParse(request.params);
      const body = apiContract.answerRefinementQuestion.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await run(params.data.id, (auth) => actor(request, auth, true),
        (refinery, user) => refinery.prepareAnswer(user, params.data.id, params.data.sessionId, body.data)) } };
    },
    assessRefinementEvidence: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.assessRefinementEvidence.pathParams.safeParse(request.params);
      const body = apiContract.assessRefinementEvidence.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).assess(user, params.data.id, params.data.sessionId, body.data) } };
    },
    generateRefinementDraft: async (request) => {
      const params = apiContract.generateRefinementDraft.pathParams.safeParse(request.params);
      const body = apiContract.generateRefinementDraft.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await run(params.data.id, (auth) => actor(request, auth, true),
        (refinery, user) => refinery.prepareGenerate(user, params.data.id, params.data.sessionId, body.data.expectedVersion)) } };
    },
    editRefinementDraft: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.editRefinementDraft.pathParams.safeParse(request.params);
      const body = apiContract.editRefinementDraft.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).edit(user, params.data.id, params.data.sessionId, body.data.markdown, body.data.expectedVersion) } };
    },
    reviewRefinementDraft: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.reviewRefinementDraft.pathParams.safeParse(request.params);
      const body = apiContract.reviewRefinementDraft.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).review(user, params.data.id, params.data.sessionId, body.data.expectedVersion) } };
    },
    convertRefinementSession: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.convertRefinementSession.pathParams.safeParse(request.params);
      const body = apiContract.convertRefinementSession.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).convert(user, params.data.id, params.data.sessionId, body.data) } };
    },
    cancelRefinementSession: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.cancelRefinementSession.pathParams.safeParse(request.params);
      const body = apiContract.cancelRefinementSession.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 200, body: { data: await (await service()).cancel(user, params.data.id, params.data.sessionId, body.data.expectedVersion) } };
    }
  } satisfies Record<"listRefinementSessions" | "createRefinementSession" | "getRefinementSession" |
    "answerRefinementQuestion" | "assessRefinementEvidence" | "generateRefinementDraft" | "editRefinementDraft" |
    "reviewRefinementDraft" | "convertRefinementSession" | "cancelRefinementSession", Handler>;
}
