import { PlatformNotFoundError } from "@agentcontext/application";
import { apiContract } from "@agentcontext/contracts";
import type { Handler, TransportDependencies, TransportRequest } from "../index";
import { executionMutationActor, invalid, parseBody } from "../validation";

const durableConsentUnavailable: Handler = async () => {
  throw new PlatformNotFoundError("Durable background task authority unavailable");
};

export function notificationOperations(context: (request: TransportRequest, mutation: boolean) =>
  Promise<{ notifications: Awaited<ReturnType<TransportDependencies["investigationContext"]>>["notifications"];
    actor: { principalId: string; organisationId: string; requestId: string }; current(): boolean }>) {
  const reply = taskReply;
  return {
    listTaskNotifications: async request => {
      const { notifications, actor, current } = await context(request, false), route = apiContract.listTaskNotifications;
      const params = route.pathParams.safeParse(request.params), query = route.query.safeParse(request.query ?? {});
      if (!params.success || !query.success) return invalid();
      return reply(200, await notifications.list(actor, params.data.id, query.data, current), current);
    },
    getTaskNotification: async request => {
      const { notifications, actor, current } = await context(request, false);
      const params = apiContract.getTaskNotification.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await notifications.read(actor, params.data.id, params.data.notificationId, current), current);
    },
    markTaskNotificationRead: async request => {
      const { notifications, actor, current } = await context(request, true), route = apiContract.markTaskNotificationRead;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(200, await notifications.read(actor, params.data.id, params.data.notificationId, current, true), current);
    },
    getInteractionDestination: async request => {
      const { notifications, actor, current } = await context(request, false);
      const params = apiContract.getInteractionDestination.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await notifications.interactionDestination(actor, params.data.id, params.data.agentId, current), current);
    },
    createNotificationConversation: async request => {
      const { notifications, actor, current } = await context(request, true), route = apiContract.createNotificationConversation;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(201, await notifications.createConversation(actor, params.data.id, current, body.data.origin), current);
    },
    listConversationNotifications: async request => {
      const { notifications, actor, current } = await context(request, false), route = apiContract.listConversationNotifications;
      const params = route.pathParams.safeParse(request.params), query = route.query.safeParse(request.query ?? {});
      if (!params.success || !query.success) return invalid();
      return reply(200, await notifications.conversationMessages(actor, params.data.id, params.data.conversationId, query.data.after, current), current);
    },
    deleteNotificationConversation: async request => {
      const { notifications, actor, current } = await context(request, true);
      const params = apiContract.deleteNotificationConversation.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await notifications.deleteConversation(actor, params.data.id, params.data.conversationId, current), current);
    },
  } satisfies Record<string, Handler>;
}

function taskReply(status: number, result: { data: unknown; current(): boolean }, sessionCurrent: () => boolean) {
  return { status, body: { data: result.data }, sessionCurrent, disclosureCurrent: result.current };
}

export function taskOperations(deps: Pick<TransportDependencies, "investigationContext">) {
  async function context(request: TransportRequest, mutation: boolean) {
    const { tasks, notifications, authentication } = await deps.investigationContext();
    if (mutation) return { tasks, notifications, ...await executionMutationActor(request, authentication) };
    const { user, current } = await authentication.observationSession(request.sessionToken ?? "");
    return { tasks, notifications, current, actor: { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId } };
  }
  const reply = taskReply;
  return {
    ...notificationOperations(context),
    reviewTaskBackground: durableConsentUnavailable,
    confirmTaskBackground: durableConsentUnavailable,
    revokeTaskBackground: durableConsentUnavailable,
    getTaskOptions: async request => {
      const { tasks, actor, current } = await context(request, false);
      const params = apiContract.getTaskOptions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await tasks.options(actor, params.data.id, current), current);
    },
    recoverTaskCreation: async request => {
      const { tasks, actor, current } = await context(request, false);
      const params = apiContract.recoverTaskCreation.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await tasks.recoverCreation(actor, params.data.id, params.data.operationId, current), current);
    },
    listTasks: async request => {
      const { tasks, actor, current } = await context(request, false);
      const params = apiContract.listTasks.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await tasks.list(actor, params.data.id, current), current);
    },
    reviewTask: async request => {
      const { tasks, actor, current } = await context(request, true), route = apiContract.reviewTask;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(200, await tasks.review(actor, params.data.id, body.data, current), current);
    },
    createTask: async request => {
      const { tasks, actor, current } = await context(request, true), route = apiContract.createTask;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(201, await tasks.create(actor, params.data.id, body.data, current), current);
    },
    getTask: async request => {
      const { tasks, actor, current } = await context(request, false);
      const params = apiContract.getTask.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await tasks.inspect(actor, params.data.id, params.data.taskId, current), current);
    },
    listTaskVersions: async request => {
      const { tasks, actor, current } = await context(request, false);
      const params = apiContract.listTaskVersions.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await tasks.versions(actor, params.data.id, params.data.taskId, current), current);
    },
    versionTask: async request => {
      const { tasks, actor, current } = await context(request, true), route = apiContract.versionTask;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(200, await tasks.change(actor, params.data.id, params.data.taskId, { action: "version", ...body.data }, current), current);
    },
    changeTaskLifecycle: async request => {
      const { tasks, actor, current } = await context(request, true), route = apiContract.changeTaskLifecycle;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(200, await tasks.change(actor, params.data.id, params.data.taskId, body.data, current), current);
    },
    runTaskNow: async request => {
      const { tasks, actor, current } = await context(request, true), route = apiContract.runTaskNow;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(202, await tasks.runNow(actor, params.data.id, params.data.taskId, body.data, current), current);
    },
    listTaskRuns: async request => {
      const { tasks, actor, current } = await context(request, false);
      const params = apiContract.listTaskRuns.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return reply(200, await tasks.runs(actor, params.data.id, params.data.taskId, current), current);
    },
    simulateTaskWebhook: async request => {
      const { tasks, actor, current } = await context(request, true), route = apiContract.simulateTaskWebhook;
      const params = route.pathParams.safeParse(request.params), body = route.body.safeParse(parseBody(request.body));
      if (!params.success || !body.success) return invalid();
      return reply(202, await tasks.webhook(actor, params.data.id, params.data.taskId, body.data, current), current);
    }
  } satisfies Record<"getTaskOptions" | "recoverTaskCreation" | "listTasks" | "reviewTask" | "createTask" | "getTask" | "listTaskVersions" | "versionTask" | "changeTaskLifecycle" |
    "reviewTaskBackground" | "confirmTaskBackground" | "revokeTaskBackground" | "runTaskNow" | "listTaskRuns" | "simulateTaskWebhook" | "listTaskNotifications" | "getTaskNotification" | "markTaskNotificationRead" |
    "getInteractionDestination" | "createNotificationConversation" | "listConversationNotifications" | "deleteNotificationConversation", Handler>;
}
