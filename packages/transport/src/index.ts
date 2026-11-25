import { z } from "zod";
import { apiContract, ApiError, type ApiErrorType } from "@agentcontext/contracts";
import {
  AgentService, DuplicateAgentError, InvalidAgentError, WorkspaceAccessDeniedError, WorkspaceNotFoundError
} from "@agentcontext/application";
import type { Clock } from "@agentcontext/ports";
import { agentOperations } from "./operations/agents";
import { systemOperations } from "./operations/system";
import { RequestError } from "./validation";

export type Operation = keyof typeof apiContract;
export interface TransportRequest {
  params: unknown;
  query: unknown;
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

export type Handler = (request: TransportRequest) => Promise<TransportResponse>;

function validate(operation: Operation, response: TransportResponse): TransportResponse {
  const schemas: Record<number, z.ZodTypeAny> = apiContract[operation].responses;
  const schema = schemas[response.status];
  if (!schema) throw new Error(`Undeclared response ${response.status} for ${operation}`);
  return { status: response.status, body: schema.parse(response.body) };
}

export async function executeOperation(operation: Operation, request: TransportRequest, deps: TransportDependencies): Promise<TransportResponse> {
  try {
    const operations = {
      ...agentOperations(deps.service),
      ...systemOperations(deps.clock, deps.mode, deps.reset)
    } satisfies Record<Operation, Handler>;
    return validate(operation, await operations[operation](request));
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
