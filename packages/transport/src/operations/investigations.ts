import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { executionMutationActor, invalid, parseExecutionBody } from "../validation";

export function investigationOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  const start = (route: typeof apiContract.startInvestigation | typeof apiContract.startKnowledgeQuestion): Handler => async request => {
      const context = await deps.investigationContext();
      const {actor: user, current: sessionCurrent} = await executionMutationActor(request, context.authentication);
      const params = route.pathParams.safeParse(request.params), input = route.body.safeParse(parseExecutionBody(request.body));
      if (!params.success || !input.success) return invalid();
      const record = await context.service.create(user, params.data.id, input.data, undefined, sessionCurrent);
      await context.processQueued();
      // Session or generation can change while the real graph is running.
      const current = await context.service.get(user, params.data.id, record.id);
      return {
        status: 202, sessionCurrent, body: {
          data: {
            executionId: record.id, status: current.status,
            failureCode: current.terminalOutcome?.status === "failed" ? current.terminalOutcome.code : null
          }
        }
      };
    };
  const result = (kind: "investigation" | "knowledgeQuestion" | "jiraTask" | "monitoring" | "repositoryQuestion"): Handler => async request => {
      const { service, authentication } = await deps.investigationContext();
      const {user,current}=await authentication.observationSession(request.sessionToken ?? "");
      const params = apiContract.getInvestigationResult.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const actor = {principalId:user.id,organisationId:user.organisationId,requestId:request.requestId};
      const disclosure = await service.resultDisclosure(actor,params.data.id,params.data.executionId,kind,current);
      return {status:200,sessionCurrent:current,policyCurrent:disclosure.current,body:{data:disclosure.data}};
    };
  return {getRepositoryInvestigation: result("repositoryQuestion"), getMonitoringResult: result("monitoring"), getJiraTaskResult:result("jiraTask"),startInvestigation:start(apiContract.startInvestigation), getInvestigationResult:result("investigation"),
    startKnowledgeQuestion:start(apiContract.startKnowledgeQuestion), getKnowledgeAnswer:result("knowledgeQuestion")};
}
