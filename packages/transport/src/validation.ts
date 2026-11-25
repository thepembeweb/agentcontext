import { DemoPrincipalSchema, type ApiErrorType } from "@agentcontext/contracts";
import type { TransportRequest } from "./index";

export class RequestError extends Error {
  constructor(public readonly status: 400 | 401 | 403, public readonly code: ApiErrorType["code"], message: string) {
    super(message);
  }
}

export function parseBody(body: string | undefined): unknown {
  if (body === undefined || body.length === 0) throw new RequestError(400, "BAD_REQUEST", "Request body must be valid JSON");
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError(400, "BAD_REQUEST", "Request body must be valid JSON");
    throw error;
  }
}

export function principal(request: TransportRequest) {
  const parsed = DemoPrincipalSchema.safeParse(request.principal);
  if (!parsed.success) throw new RequestError(401, "UNAUTHORIZED", "A valid demo principal is required");
  return parsed.data;
}

export function invalid(): never {
  throw new RequestError(400, "BAD_REQUEST", "Invalid request");
}
