import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function agentEvaluationOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  async function context(request: TransportRequest, mutation: boolean) {
    const { authentication, agentEvaluation: service } = await deps.investigationContext();
    if (mutation) return { ...await executionMutationActor(request, authentication), service };
    const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
    return { service, current, actor: { organisationId: user.organisationId, principalId: user.id, requestId: request.requestId } };
  }
  return {
    listAgentDatasets: async request => {
      const { actor, current, service } = await context(request, false);
      const params = apiContract.listAgentDatasets.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.datasets(actor, ws, current));
      return { status: 200, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    createAgentDataset: async request => {
      const { actor, current, service } = await context(request, true);
      const params = apiContract.createAgentDataset.pathParams.safeParse(request.params);
      const body = apiContract.createAgentDataset.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.save(actor, ws, body.data, current));
      return { status: 201, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    listAgentDatasetVersions: async request => {
      const { actor, current, service } = await context(request, false);
      const params = apiContract.listAgentDatasetVersions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.datasets(actor, ws, current, params.data.datasetId));
      return { status: 200, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    createAgentDatasetVersion: async request => {
      const { actor, current, service } = await context(request, true);
      const params = apiContract.createAgentDatasetVersion.pathParams.safeParse(request.params);
      const body = apiContract.createAgentDatasetVersion.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const ws = params.data.id;
      const { expectedVersion, ...input } = body.data;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.save(actor, ws, input, current, { id: params.data.datasetId, version: expectedVersion }));
      return { status: 201, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    submitAgentEvaluation: async request => {
      const { actor, current, service } = await context(request, true);
      const params = apiContract.submitAgentEvaluation.pathParams.safeParse(request.params);
      const body = apiContract.submitAgentEvaluation.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.submit(actor, ws, body.data, current));
      return { status: 201, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    listAgentEvaluations: async request => {
      const { actor, current, service } = await context(request, false);
      const params = apiContract.listAgentEvaluations.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.history(actor, ws, current));
      return { status: 200, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    getAgentEvaluation: async request => {
      const { actor, current, service } = await context(request, false);
      const params = apiContract.getAgentEvaluation.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.get(actor, ws, params.data.evaluationId, current));
      return { status: 200, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    },
    compareAgentEvaluations: async request => {
      const { actor, current, service } = await context(request, false);
      const route = apiContract.compareAgentEvaluations;
      const params = route.pathParams.safeParse(request.params), query = route.query.safeParse(request.query ?? {});
      if (!params.success || !query.success) return invalid();
      const ws = params.data.id;
      const result = await service.auditedReadOrWrite(actor, ws, () => service.compare(actor, ws, params.data.evaluationId, params.data.candidateId, current, query.data.mode));
      return { status: 200, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.current };
    }
  } satisfies Record<"listAgentDatasets" | "createAgentDataset" | "listAgentDatasetVersions" | "createAgentDatasetVersion" | "submitAgentEvaluation" | "listAgentEvaluations" | "getAgentEvaluation" | "compareAgentEvaluations", Handler>;
}
