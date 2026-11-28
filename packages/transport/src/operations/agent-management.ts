import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function managementOperations(deps: Pick<TransportDependencies, "managementContext">) {
  return {
    getAgentCatalog: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, false);
      const params = apiContract.getAgentCatalog.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await service.catalog(user, params.data.id) } };
    },
    getBindingOptions: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, false);
      const params = apiContract.getBindingOptions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await service.bindings(user, params.data.id) } };
    },
    getProfileConfiguration: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, false);
      const params = apiContract.getProfileConfiguration.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await service.detail(user, params.data.id, params.data.agentId) } };
    },
    validateAgentProfile: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, true);
      const params = apiContract.validateAgentProfile.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.validateAgentProfile.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, body: { data: await service.validate(user, params.data.id, body.data) } };
    },
    publishAgentProfile: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, true);
      const params = apiContract.publishAgentProfile.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.publishAgentProfile.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, body: { data: await service.publish(user, params.data.id, body.data) } };
    },
    changeAgentLifecycle: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, true);
      const params = apiContract.changeAgentLifecycle.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.changeAgentLifecycle.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, body: { data: await service.lifecycle(user, params.data.id, params.data.agentId, body.data) } };
    },
    publishAgentSkill: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, true);
      const params = apiContract.publishAgentSkill.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.publishAgentSkill.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, body: { data: await service.saveSkill(user, params.data.id, body.data) } };
    },
    selectPrivateSkill: async (request) => {
      const { service, authentication } = await deps.managementContext();
      const user = await actor(request, authentication, true);
      const params = apiContract.selectPrivateSkill.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.selectPrivateSkill.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, body: { data: await service.select(user, params.data.id, params.data.agentId, body.data) } };
    }
  } satisfies Record<
    | "getAgentCatalog"
    | "getBindingOptions"
    | "getProfileConfiguration"
    | "validateAgentProfile"
    | "publishAgentProfile"
    | "changeAgentLifecycle"
    | "publishAgentSkill"
    | "selectPrivateSkill",
    Handler
  >;
}
