import { apiContract } from "@agentcontext/contracts";
import type { AuthenticationService, IngestionService, RequestActor } from "@agentcontext/application";
import type { IngestionJob } from "@agentcontext/domain";
import type { Handler } from "../index";
import { actor, invalid, parseBody } from "../validation";

export function ingestionOperations(service: () => Promise<IngestionService>, authentication: () => Promise<AuthenticationService>,
  run: (workspaceId: string, id: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>) => Promise<IngestionJob>) {
  return {
    listIngestionJobs: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.listIngestionJobs.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).list(user, params.data.id) } };
    },
    getIngestionJob: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getIngestionJob.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).get(user, params.data.id, params.data.jobId) } };
    },
    getIngestionOutput: async (request) => {
      const user = await actor(request, await authentication(), false);
      const params = apiContract.getIngestionOutput.pathParams.safeParse(request.params);
      if (!params.success) return invalid();
      return { status: 200, body: { data: await (await service()).output(user, params.data.id, params.data.jobId) } };
    },
    runIngestionJob: async (request) => {
      const params = apiContract.runIngestionJob.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.runIngestionJob.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await run(params.data.id, params.data.jobId, (auth) => actor(request, auth, true)) } };
    },
    retryIngestionJob: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.retryIngestionJob.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.retryIngestionJob.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).retry(user, params.data.id, params.data.jobId) } };
    },
    cancelIngestionJob: async (request) => {
      const user = await actor(request, await authentication(), true);
      const params = apiContract.cancelIngestionJob.pathParams.safeParse(request.params);
      if (!params.success || !apiContract.cancelIngestionJob.body.safeParse(parseBody(request.body)).success) return invalid();
      return { status: 200, body: { data: await (await service()).cancel(user, params.data.id, params.data.jobId) } };
    }
  } satisfies Record<"listIngestionJobs" | "getIngestionJob" | "getIngestionOutput" | "runIngestionJob" |
    "retryIngestionJob" | "cancelIngestionJob", Handler>;
}
