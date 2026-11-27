import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function awsOperations(deps: Pick<TransportDependencies, "awsContext">) {
  return {
    listIndependentAwsConfigurations: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, false);
      const parsed = apiContract.listIndependentAwsConfigurations.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      return { status: 200, body: { data: await service.listIndependent(user, parsed.data.id) } };
    },
    listManagedAwsConnectors: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, false);
      return { status: 200, body: { data: await service.listManaged(user) } };
    },
    createManagedAwsConnector: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, true);
      const body = parseBody(request.body);
      return { status: 201, body: { data: await service.create(user, null, body) } };
    },
    inspectManagedAwsConnector: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, false);
      const parsed = apiContract.inspectManagedAwsConnector.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      return { status: 200, body: { data: await service.inspect(user, null, params.connectorId) } };
    },
    operateManagedAwsConnector: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, true);
      const parsed = apiContract.operateManagedAwsConnector.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      const body = parseBody(request.body);
      return { status: 200, body: { data: await service.operate(user, null, params.connectorId, body) } };
    },
    saveAwsWorkspaceShare: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, true);
      const parsed = apiContract.saveAwsWorkspaceShare.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      const body = parseBody(request.body);
      return { status: 200, body: { data: await service.share(user, params.connectorId, body) } };
    },
    discoverAwsConnectors: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, false);
      const parsed = apiContract.discoverAwsConnectors.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      return { status: 200, body: { data: await service.discover(user, params.id) } };
    },
    createIndependentAwsConnector: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, true);
      const parsed = apiContract.createIndependentAwsConnector.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      const body = parseBody(request.body);
      return { status: 201, body: { data: await service.create(user, params.id, body) } };
    },
    inspectIndependentAwsConnector: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, false);
      const parsed = apiContract.inspectIndependentAwsConnector.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      return { status: 200, body: { data: await service.inspect(user, params.id, params.connectorId) } };
    },
    operateIndependentAwsConnector: async request => {
      const { authentication, service } = await deps.awsContext();
      const user = await actor(request, authentication, true);
      const parsed = apiContract.operateIndependentAwsConnector.pathParams.safeParse(request.params);
      if (!parsed.success) return invalid();
      const params = parsed.data;
      const body = parseBody(request.body);
      return { status: 200, body: { data: await service.operate(user, params.id, params.connectorId, body) } };
    }
  } satisfies Record<"listIndependentAwsConfigurations" | "listManagedAwsConnectors" | "createManagedAwsConnector" | "inspectManagedAwsConnector" | "operateManagedAwsConnector" | "saveAwsWorkspaceShare" | "discoverAwsConnectors" | "createIndependentAwsConnector" | "inspectIndependentAwsConnector" | "operateIndependentAwsConnector", Handler>;
}
