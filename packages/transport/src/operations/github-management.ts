import { apiContract, ApiError, githubProtectedBodyLimit, type GitHubManagement, type GitHubManagementScope } from "@agentcontext/contracts";
import { PlatformNotFoundError } from "@agentcontext/application";
import { fitsUtf8 } from "@agentcontext/domain";
import type { z } from "zod";
import type { Handler, TransportRequest } from "../index";
import { invalid, parseBody, RequestError, requireOrigin } from "../validation";

export type GitHubManagementContext = (request: TransportRequest, write: boolean) => Promise<{
  service: GitHubManagement; current?: () => boolean
}>;

function capture<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : invalid();
}

export function githubManagementOperations(resolve?: GitHubManagementContext) {
  const operation = <T extends GitHubManagementScope>(status: number, write: boolean, parse: (request: TransportRequest) => T,
    execute: (service: GitHubManagement, input: T) => Promise<unknown>): Handler => async request => {
    if (!resolve) throw new PlatformNotFoundError("GitHub management is unavailable");
    requireOrigin(request);
    if (request.bodyTooLarge || (request.body !== undefined && !fitsUtf8(request.body, githubProtectedBodyLimit))) {
      throw new RequestError(413, "PAYLOAD_TOO_LARGE", "GitHub setup request is too large");
    }
    if (write && request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new RequestError(415, "UNSUPPORTED_MEDIA_TYPE", "Content type must be application/json");
    }
    const input = parse(request);
    const { service, current } = await resolve(request, write);
    return { status, body: { data: await execute(service, input) }, ...(current && { sessionCurrent: current }) };
  };
  const scope = (request: TransportRequest) => capture(apiContract.inspectGitHubSetup.query, request.query ?? {});
  const connectorId = (request: TransportRequest) => capture(apiContract.inspectGitHubSetup.pathParams, request.params).connectorId;
  return {
    listGitHubSetups: operation(200, false, request => capture(apiContract.listGitHubSetups.query, request.query ?? {}),
      (service, query) => service.list(query)),
    createGitHubSetup: operation(201, true, request => ({ ...scope(request),
      body: capture(apiContract.createGitHubSetup.body, parseBody(request.body)) }),
    (service, { body, ...query }) => service.create(query, body)),
    inspectGitHubSetup: operation(200, false, request => ({ ...scope(request), id: connectorId(request) }),
      (service, { id, ...query }) => service.inspect(query, id)),
    operateGitHubSetup: operation(200, true, request => ({ ...scope(request), id: connectorId(request),
      body: capture(apiContract.operateGitHubSetup.body, parseBody(request.body)) }),
    (service, { id, body, ...query }) => service.operate(query, id, body)),
    submitGitHubPat: operation(200, true, request => ({
      ...capture(apiContract.submitGitHubPat.query, request.query ?? {}), id: connectorId(request),
      body: capture(apiContract.submitGitHubPat.body, parseBody(request.body))
    }), (service, input) => service.submitPat(input.workspaceId, input.id, input.body))
  };
}

/** Protected request failures may carry credentials in validator or provider error objects. */
export function githubManagementUnexpected(requestId: string) {
  return { status: 500, body: ApiError.parse({ code: "INTERNAL", message: "GitHub management failed", requestId }) };
}

const githubManagementOperationNames = new Set(Object.keys(githubManagementOperations()));
export const isGitHubManagementOperation = (operation: string) => githubManagementOperationNames.has(operation);
