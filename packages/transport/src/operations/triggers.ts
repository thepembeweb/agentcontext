import { apiContract } from "@agentcontext/contracts";
import { redactScoutHandoffs } from "@agentcontext/application";
import { fitsUtf8 } from "@agentcontext/domain";
import type { Handler, TransportRequest, TransportDependencies } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

export function triggerOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  async function context(request: TransportRequest, mutation: boolean) {
    const { triggers, scouts, authentication } = await deps.investigationContext();
    if (mutation) return { triggers, scouts, ...await executionMutationActor(request, authentication) };
    const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
    return { triggers, scouts, current, actor: { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId } };
  }
  function reply(status: number, result: { data: unknown; current(): boolean }, sessionCurrent: () => boolean) {
    return { status, body: { data: result.data }, sessionCurrent, disclosureCurrent: result.current };
  }
  return {
    configureScout: async request => {
      const { scouts, actor, current } = await context(request, true), route = apiContract.configureScout;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(201, await scouts.configure(actor, params.data.id, params.data.triggerId, body.data, current), current);
    },
    inspectScout: async request => {
      const { scouts, actor, current } = await context(request, false);
      const params = apiContract.inspectScout.pathParams.safeParse(request.params);
      const query = apiContract.inspectScout.query.safeParse(request.query ?? {});
      if (!params.success || !query.success) return invalid();
      const result = await scouts.inspect(actor, params.data.id, params.data.triggerId, current, query.data.scope);
      return { status: 200, body: { data: result.data }, sessionCurrent: current, disclosureCurrent: result.sourceCurrent,
        redactBody(body: unknown) {
          if (!result.unavailable().size) return body;
          const response = apiContract.inspectScout.responses[200].parse(body);
          redactScoutHandoffs(response.data, result.unavailable());
          return response;
        } };
    },
    listTriggers: async request => {
      const { triggers, actor, current } = await context(request, false);
      const route = apiContract.listTriggers;
      const params = route.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const { id } = params.data;
      return reply(200, await triggers.list(actor, id, current), current);
    },
    getTriggerOptions: async request => {
      const { triggers, actor, current } = await context(request, false);
      const route = apiContract.getTriggerOptions;
      const params = route.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const { id } = params.data;
      return reply(200, await triggers.options(actor, id), current);
    },
    createTrigger: async request => {
      const { triggers, actor, current } = await context(request, true);
      const route = apiContract.createTrigger;
      const params = route.pathParams.safeParse(request.params);
      const body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const { id } = params.data;
      return reply(201, await triggers.create(actor, id, body.data.input, current, body.data.generation), current);
    },
    getTrigger: async request => {
      const { triggers, actor, current } = await context(request, false);
      const route = apiContract.getTrigger;
      const params = route.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const { id, triggerId } = params.data;
      return reply(200, await triggers.inspect(actor, id, triggerId, current), current);
    },
    versionTrigger: async request => {
      const { triggers, actor, current } = await context(request, true);
      const route = apiContract.versionTrigger;
      const params = route.pathParams.safeParse(request.params);
      const body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const { id, triggerId } = params.data;
      await triggers.change(actor, id, triggerId, "version", body.data.expectedRevision, body.data.generation, current, body.data.input);
      return reply(200, { data: { changed: true }, current }, current);
    },
    changeTriggerLifecycle: async request => {
      const { triggers, actor, current } = await context(request, true);
      const route = apiContract.changeTriggerLifecycle;
      const params = route.pathParams.safeParse(request.params);
      const body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const { id, triggerId } = params.data;
      await triggers.change(actor, id, triggerId, body.data.action, body.data.expectedRevision, body.data.generation, current);
      return reply(200, { data: { changed: true }, current }, current);
    },
    listTriggerOccurrences: async request => {
      const { triggers, actor, current } = await context(request, false);
      const route = apiContract.listTriggerOccurrences;
      const params = route.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      const { id, triggerId } = params.data;
      return reply(200, await triggers.history(actor, id, triggerId, current), current);
    },
    simulateTriggerWebhook: async request => {
      const { triggers, actor, current } = await context(request, true);
      const route = apiContract.simulateTriggerWebhook;
      const params = route.pathParams.safeParse(request.params);
      if (!fitsUtf8(request.body ?? "", 1024)) return invalid();
      const body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      const { id, triggerId } = params.data;
      if (body.data.triggerId !== triggerId) return invalid();
      return reply(202, await triggers.webhook(actor, id, triggerId, body.data, current), current);
    }
  } satisfies Record<"configureScout" | "inspectScout" | "listTriggers" | "getTriggerOptions" | "createTrigger" | "getTrigger" | "versionTrigger" | "changeTriggerLifecycle" | "listTriggerOccurrences" | "simulateTriggerWebhook", Handler>;
}
