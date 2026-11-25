import { z } from "zod";
import { apiContract, ApiError, DemoPrincipalSchema, type ApiErrorType } from "@agentcontext/contracts";
import {
  AgentService, DuplicateAgentError, InvalidAgentError, WorkspaceAccessDeniedError, WorkspaceNotFoundError
} from "@agentcontext/application";
import type { Clock } from "@agentcontext/ports";

export type Operation = keyof typeof apiContract;
export interface TransportRequest {
  params: unknown;
  principal: string | null;
  body: string | undefined;
  requestId: string;
}
export interface TransportResponse {
  status: number;
  body: unknown;
}
export interface TransportDependencies {
  service: AgentService;
  clock: Clock;
  mode: "mock" | "simulated";
  reset: () => Promise<void>;
}

class RequestError extends Error {
  constructor(public readonly status: 400 | 401 | 403, public readonly code: ApiErrorType["code"], message: string) {
    super(message);
  }
}

function parseBody(body: string | undefined): unknown {
  if (body === undefined || body.length === 0) throw new RequestError(400, "BAD_REQUEST", "Request body must be valid JSON");
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError(400, "BAD_REQUEST", "Request body must be valid JSON");
    throw error;
  }
}

function principal(request: TransportRequest) {
  const parsed = DemoPrincipalSchema.safeParse(request.principal);
  if (!parsed.success) throw new RequestError(401, "UNAUTHORIZED", "A valid demo principal is required");
  return parsed.data;
}

function invalid(): never {
  throw new RequestError(400, "BAD_REQUEST", "Invalid request");
}

type Handler = (request: TransportRequest, deps: TransportDependencies) => Promise<TransportResponse>;

const operations = {
  health: async (_request, deps) => ({
    status: 200, body: { status: "ok", mode: deps.mode, timestamp: deps.clock.now().toISOString() }
  }),
  listAgents: async (request, deps) => {
    const user = principal(request);
    const params = apiContract.listAgents.pathParams.safeParse(request.params);
    if (!params.success) return invalid();
    return { status: 200, body: { data: await deps.service.list(params.data.id, user) } };
  },
  createAgent: async (request, deps) => {
    const user = principal(request);
    const params = apiContract.createAgent.pathParams.safeParse(request.params);
    const body = apiContract.createAgent.body.safeParse(parseBody(request.body));
    if (!params.success || !body.success) return invalid();
    return { status: 201, body: { data: await deps.service.create({ workspaceId: params.data.id, principal: user, ...body.data }) } };
  },
  resetDemo: async (request, deps) => {
    const user = principal(request);
    if (user !== "owner") throw new RequestError(403, "FORBIDDEN", "Only the demo owner can reset the scenario");
    if (!apiContract.resetDemo.body.safeParse(parseBody(request.body)).success) return invalid();
    await deps.reset();
    return { status: 204, body: null };
  }
} satisfies Record<Operation, Handler>;

function validate(operation: Operation, response: TransportResponse): TransportResponse {
  const schemas: Record<number, z.ZodTypeAny> = apiContract[operation].responses;
  const schema = schemas[response.status];
  if (!schema) throw new Error(`Undeclared response ${response.status} for ${operation}`);
  return { status: response.status, body: schema.parse(response.body) };
}

export async function executeOperation(operation: Operation, request: TransportRequest, deps: TransportDependencies): Promise<TransportResponse> {
  try {
    return validate(operation, await operations[operation](request, deps));
  } catch (caught) {
    let status: number;
    let code: ApiErrorType["code"];
    let message: string;
    if (caught instanceof RequestError) {
      ({ status, code, message } = caught);
    } else if (caught instanceof WorkspaceNotFoundError) {
      status = 404; code = "NOT_FOUND"; message = caught.message;
    } else if (caught instanceof WorkspaceAccessDeniedError) {
      status = 403; code = "FORBIDDEN"; message = caught.message;
    } else if (caught instanceof DuplicateAgentError) {
      status = 409; code = "CONFLICT"; message = caught.message;
    } else if (caught instanceof InvalidAgentError) {
      status = 400; code = "BAD_REQUEST"; message = caught.message;
    } else {
      console.error("Unexpected transport error", request.requestId, caught);
      status = 500; code = "INTERNAL"; message = "Unexpected server error";
    }
    return validate(operation, { status, body: ApiError.parse({ code, message, requestId: request.requestId }) });
  }
}
