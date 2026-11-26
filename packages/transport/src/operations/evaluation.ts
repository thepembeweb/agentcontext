import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService, EvaluationService } from "@agentcontext/application";
import type { Handler } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function evaluationOperations(service: () => Promise<EvaluationService>, authentication: () => Promise<AuthenticationService>) {
  return {
    listEvaluationDatasets: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listEvaluationDatasets.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listDatasets(user, params.data.id) } };
    },
    createEvaluationDataset: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.createEvaluationDataset.pathParams.safeParse(request.params);
      const body = apiContract.createEvaluationDataset.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).createDataset(user, params.data.id, body.data) } };
    },
    listEvaluationRuns: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listEvaluationRuns.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).listRuns(user, params.data.id) } };
    },
    runEvaluation: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.runEvaluation.pathParams.safeParse(request.params);
      const body = apiContract.runEvaluation.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return { status: 201, body: { data: await (await service()).run(user, params.data.id, body.data) } };
    }
  } satisfies Record<"listEvaluationDatasets" | "createEvaluationDataset" | "listEvaluationRuns" | "runEvaluation", Handler>;
}
