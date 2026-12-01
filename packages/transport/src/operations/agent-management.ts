import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { actor, executionMutationActor, invalid, parseBody } from "../validation";

export function managementOperations(deps: Pick<TransportDependencies, "managementContext">) {
  async function observe(request: TransportRequest) {
    const { service, authentication } = await deps.managementContext();
    const { user, current, sessionId } = await authentication.observationSession(request.sessionToken ?? "");
    return { service, current, sessionId, caller: { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId } };
  }
  const protectedRead = (result: { data: unknown; current(): boolean }, sessionCurrent: () => boolean) =>
    ({ status: 200, body: { data: result.data }, sessionCurrent, disclosureCurrent: result.current });
  return {
    startSkillAuthoring: async request => {
      const { service, authentication } = await deps.managementContext();
      const { actor, current, sessionId } = await executionMutationActor(request, authentication);
      const route = apiContract.startSkillAuthoring, params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return protectedRead(await service.authoring.start(actor, params.data.id, body.data, current, sessionId), current);
    },
    getSkillAuthoring: async request => {
      const { service, caller, current, sessionId } = await observe(request);
      const params = apiContract.getSkillAuthoring.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return protectedRead(await service.authoring.read(caller, params.data.id, params.data.sessionId, current, sessionId), current);
    },
    changeSkillAuthoring: async request => {
      const { service, authentication } = await deps.managementContext();
      const { actor, current, sessionId } = await executionMutationActor(request, authentication);
      const route = apiContract.changeSkillAuthoring, params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return protectedRead(await service.authoring.change(actor, params.data.id, params.data.sessionId, body.data, current, sessionId), current);
    },
    listAgentTemplates: async request => {
      const { service, caller, current } = await observe(request);
      const params = apiContract.listAgentTemplates.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return protectedRead(await service.templates(caller, params.data.id, current), current);
    },
    getAgentTemplateVersion: async request => {
      const { service, caller, current } = await observe(request);
      const params = apiContract.getAgentTemplateVersion.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const { id, templateId, version } = params.data;
      return protectedRead(await service.templateVersion(caller, id, { id: templateId, version: Number(version) }, current), current);
    },
    validateAgentTemplate: async request => {
      const { service, authentication } = await deps.managementContext();
      const { actor: user, current } = await executionMutationActor(request, authentication);
      const route = apiContract.validateAgentTemplate, params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const result = await service.validateTemplate(user, params.data.id, body.data, current);
      return protectedRead(result, current);
    },
    getAgentCatalog: async (request) => {
      const { service, caller, current } = await observe(request);
      const params = apiContract.getAgentCatalog.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return protectedRead(await service.catalogRead(caller, params.data.id), current);
    },
    getBindingOptions: async (request) => {
      const { service, caller, current } = await observe(request);
      const params = apiContract.getBindingOptions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return protectedRead(await service.bindingRead(caller, params.data.id), current);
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
      const { actor: user, current } = await executionMutationActor(request, authentication);
      const params = apiContract.publishAgentProfile.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.publishAgentProfile.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, sessionCurrent: current, body: { data: await service.publish(user, params.data.id, body.data, current) } };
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
      const { actor: user, current } = await executionMutationActor(request, authentication);
      const params = apiContract.selectPrivateSkill.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const body = apiContract.selectPrivateSkill.body.safeParse(parseBody(request.body));
      if (!body.success) return invalid();
      return { status: 200, sessionCurrent: current, body: { data: await service.select(user, params.data.id, params.data.agentId, body.data, current) } };
    }
  } satisfies Record<
    | "startSkillAuthoring" | "getSkillAuthoring" | "changeSkillAuthoring"
    | "listAgentTemplates" | "getAgentTemplateVersion" | "validateAgentTemplate"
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
