import { z } from "zod";
import { apiContract, ApiError, DemoScenarioId, DemoScenariosResponse, type ApiErrorType } from "@agentcontext/contracts";
import {
  AgentConflictError, AgentNotFoundError, AgentService, AuthenticationError, AuthenticationService, AuthorisationDeniedError,
  AuthorisationStateChangedError, CsrfError, DuplicateAgentError, InvalidAgentError, LoginThrottledError,
  PasswordPolicyError, PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, WorkspaceNotFoundError,
  GovernanceService, ResourceGrantService, UserService, WorkspaceService, type RequestActor
} from "@agentcontext/application";
import type { Clock } from "@agentcontext/ports";
import { agentOperations } from "./operations/agents";
import { systemOperations } from "./operations/system";
import { authenticationOperations } from "./operations/authentication";
import { workspaceOperations } from "./operations/workspaces";
import { governanceOperations } from "./operations/governance";
import { RequestError } from "./validation";

export * from "./cookies";

export type Operation = keyof typeof apiContract;
export const MAX_BODY_BYTES = 1024 * 1024;
export interface TransportRequest {
  params: unknown;
  query: unknown;
  contentType: string | null;
  sessionToken: string | null;
  csrfToken: string | null;
  clientKey: string;
  trustedOrigin: boolean;
  body: string | undefined;
  requestId: string;
}
export interface TransportResponse {
  status: number;
  body: unknown;
  cookies?: { sessionToken: string; csrfToken: string } | { clear: true };
}
export interface TransportDependencies {
  service: () => Promise<AgentService>;
  clock: Clock;
  mode: "mock" | "simulated";
  reset: (actor: RequestActor) => Promise<void>;
  listDemoScenarios: (actor: RequestActor) => Promise<z.infer<typeof DemoScenariosResponse>["data"]>;
  loadDemoScenario: (actor: RequestActor, id: z.infer<typeof DemoScenarioId>) => Promise<void>;
  authentication: () => Promise<AuthenticationService>;
  workspaces: () => Promise<WorkspaceService>;
  users: () => Promise<UserService>;
  governance: () => Promise<GovernanceService>;
  grants: () => Promise<ResourceGrantService>;
}

export type Handler = (request: TransportRequest) => Promise<TransportResponse>;

function validate(operation: Operation, response: TransportResponse): TransportResponse {
  const schemas: Record<number, z.ZodTypeAny> = apiContract[operation].responses;
  const schema = schemas[response.status];
  if (!schema) throw new Error(`Undeclared response ${response.status} for ${operation}`);
  return { ...response, body: schema.parse(response.body) };
}

export async function executeOperation(operation: Operation, request: TransportRequest, deps: TransportDependencies): Promise<TransportResponse> {
  try {
    if (request.body !== undefined && new TextEncoder().encode(request.body).byteLength > MAX_BODY_BYTES) {
      throw new RequestError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
    }
    if (request.body !== undefined && request.body.length > 0 &&
        request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new RequestError(415, "UNSUPPORTED_MEDIA_TYPE", "Content type must be application/json");
    }
    const operations = {
      ...agentOperations(deps.service, deps.authentication),
      ...systemOperations(deps),
      ...authenticationOperations(deps.authentication),
      ...workspaceOperations(deps.workspaces, deps.authentication),
      ...governanceOperations(deps)
    } satisfies Record<Operation, Handler>;
    return validate(operation, await operations[operation](request));
  } catch (caught) {
    let status: number;
    let code: ApiErrorType["code"];
    let message: string;
    if (caught instanceof RequestError) {
      ({ status, code, message } = caught);
    } else if (caught instanceof AuthenticationError) {
      status = 401; code = "UNAUTHORIZED"; message = caught.message;
    } else if (caught instanceof CsrfError) {
      status = 403; code = "FORBIDDEN"; message = caught.message;
    } else if (caught instanceof LoginThrottledError) {
      status = 429; code = "TOO_MANY_REQUESTS"; message = caught.message;
    } else if (caught instanceof PasswordPolicyError) {
      status = 400; code = "BAD_REQUEST"; message = caught.message;
    } else if (caught instanceof WorkspaceNotFoundError || caught instanceof AgentNotFoundError || caught instanceof PlatformNotFoundError) {
      status = 404; code = "NOT_FOUND"; message = caught.message;
    } else if (caught instanceof AuthorisationDeniedError) {
      status = 403; code = "FORBIDDEN"; message = caught.message;
    } else if (caught instanceof DuplicateAgentError || caught instanceof AgentConflictError ||
        caught instanceof AuthorisationStateChangedError || caught instanceof PlatformConflictError) {
      status = 409; code = "CONFLICT"; message = caught.message;
    } else if (caught instanceof InvalidAgentError || caught instanceof PlatformInvalidInputError) {
      status = 400; code = "BAD_REQUEST"; message = caught.message;
    } else {
      console.error("Unexpected transport error", request.requestId, caught);
      status = 500; code = "INTERNAL"; message = "Unexpected server error";
    }
    return validate(operation, { status, body: ApiError.parse({ code, message, requestId: request.requestId }) });
  }
}
