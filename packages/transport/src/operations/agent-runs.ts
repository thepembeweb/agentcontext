import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseBody, parseExecutionBody } from "../validation";

type Dependencies = Pick<TransportDependencies, "investigationContext">;
export async function prepareRunPage(request: TransportRequest, deps: Dependencies) {
  const { authentication, service } = await deps.investigationContext();
  const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
  const params = apiContract.readRunEvents.pathParams.safeParse(request.params),
    query = apiContract.readRunEvents.query.safeParse(request.query ?? {});
  if (!params.success || !query.success) return invalid();
  return service.observation(
    { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId },
    params.data.id,
    params.data.executionId,
    query.data.after,
    current
  );
}
export function runOperations(
  deps: Dependencies
): Record<"readExecutionTrace" | "startAgentRun" | "listAgentRuns" | "readRunEvents" | "getRunQuestion" | "cancelAgentRun", Handler> {
  return {
    startAgentRun: async (request) => {
      const context = await deps.investigationContext(),
        { actor: user, current } = await executionMutationActor(request, context.authentication);
      const params = apiContract.startAgentRun.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const raw = parseExecutionBody(request.body), input = apiContract.startAgentRun.body.safeParse(raw);
      if (!input.success) {
        await context.service.rejectedAdmission(user, params.data.id, raw, current).catch(() => {});
        return invalid();
      }
      const admit = () => context.management.executionAdmission(user, params.data.id, input.data.agentProfileId);
      const record = await context.service.create(user, params.data.id, input.data, admit, current);
      context.wake();
      return { status: 202, sessionCurrent: current, body: { data: context.service.summary(record) } };
    },
    listAgentRuns: async (request) => {
      const context = await deps.investigationContext(),
        { user, current } = await context.authentication.observationSession(request.sessionToken ?? "");
      const params = apiContract.listAgentRuns.pathParams.safeParse(request.params),
        query = apiContract.listAgentRuns.query.safeParse(request.query ?? {});
      if (!params.success || !query.success) return invalid();
      const history = await context.service.historyDisclosure(
        { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId },
        params.data.id, query.data.after, current);
      return { status: 200, body: { data: history.data }, sessionCurrent: current, disclosureCurrent: history.current };
    },
    readExecutionTrace: async request => {
      const { authentication, service } = await deps.investigationContext();
      const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
      const params = apiContract.readExecutionTrace.pathParams.safeParse(request.params);
      const query = apiContract.readExecutionTrace.query.safeParse(request.query ?? {});
      if (!params.success || !query.success) return invalid();
      const page = await service.tracePage({ principalId: user.id, organisationId: user.organisationId, requestId: request.requestId },
        params.data.id, params.data.executionId, query.data.after, current);
      return { status: 200, body: { data: page.data }, sessionCurrent: current, disclosureCurrent: page.current };
    },
    readRunEvents: async (request) => ({ status: 200, body: { data: (await prepareRunPage(request, deps))() } }),
    getRunQuestion: async (request) => {
      const context = await deps.investigationContext(),
        { user, current } = await context.authentication.observationSession(request.sessionToken ?? "");
      const params = apiContract.getRunQuestion.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return {
        status: 200,
        body: {
          data: await context.service.question(
            { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId },
            params.data.id,
            params.data.executionId,
            current
          )
        }
      };
    },
    cancelAgentRun: async (request) => {
      const context = await deps.investigationContext(),
        { actor: user, current } = await executionMutationActor(request, context.authentication);
      const params = apiContract.cancelAgentRun.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.cancelAgentRun.body.safeParse(parseBody(request.body)).success) return invalid();
      await context.service.owned(user, params.data.id, params.data.executionId);
      return {
        status: 200,
        sessionCurrent: current,
        body: { data: context.service.summary(await context.service.cancel(user, params.data.id, params.data.executionId,current)) }
      };
    }
  };
}
