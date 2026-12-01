import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService } from "@agentcontext/application";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

async function observe(request: TransportRequest, auth: AuthenticationService) {
  const { user, current, sessionId } = await auth.observationSession(request.sessionToken ?? "");
  return { actor: { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId }, current, sessionId };
}
export function connectorManagementOperations(deps: Pick<TransportDependencies, "awsContext">) {
  return {
    resourceLibrary: async request => {
      const { resourceGroups, authentication } = await deps.awsContext();
      const { actor, current } = await observe(request, authentication);
      const params = apiContract.resourceLibrary.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const result = await resourceGroups.library(actor, params.data.id, current);
      return { status: 200, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
    },
    changeResourceGroup: async request => {
      const { resourceGroups, authentication } = await deps.awsContext();
      const { actor, current } = await executionMutationActor(request, authentication);
      const params = apiContract.changeResourceGroup.pathParams.safeParse(request.params);
      const body = apiContract.changeResourceGroup.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const result = await resourceGroups.change(actor, params.data.id, body.data, current);
      return { status: 200, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
    },
    assessMigration: async request => {
      const { migrations, authentication } = await deps.awsContext();
      const { actor, current, sessionId } = await executionMutationActor(request, authentication);
      const params = apiContract.assessMigration.pathParams.safeParse(request.params);
      const body = apiContract.assessMigration.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const result = await migrations.assess(actor, params.data.id, body.data, sessionId, current);
      return { status: 201, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
    },
    inspectMigration: async request => {
      const { migrations, authentication } = await deps.awsContext();
      const { actor, current, sessionId } = await observe(request, authentication);
      const params = apiContract.inspectMigration.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const result = await migrations.inspect(actor, params.data.id, params.data.planId, sessionId, current);
      return { status: 200, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
    },
    decideMigration: async request => {
      const { migrations, authentication } = await deps.awsContext();
      const { actor, current, sessionId } = await executionMutationActor(request, authentication);
      const params = apiContract.decideMigration.pathParams.safeParse(request.params);
      const body = apiContract.decideMigration.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const result = await migrations.decide(actor, params.data.id, params.data.planId, body.data, sessionId, current);
      return { status: 200, body: { data: result.data }, policyCurrent: result.current, sessionCurrent: current };
    }
  } satisfies Record<"resourceLibrary" | "changeResourceGroup" | "assessMigration" | "inspectMigration" | "decideMigration", Handler>;
}
