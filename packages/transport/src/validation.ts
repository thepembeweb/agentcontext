import { fitsUtf8, guardrailLimits } from "@agentcontext/domain";
import type { ApiErrorType } from "@agentcontext/contracts";
import type { AuthenticationService, RequestActor } from "@agentcontext/application";
import type { TransportRequest } from "./index";

export class RequestError extends Error {
  constructor(public readonly status: 400 | 401 | 403 | 413 | 415, public readonly code: ApiErrorType["code"], message: string) {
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

export function parseExecutionBody(body: string | undefined): unknown {
  if (body !== undefined && !fitsUtf8(body, guardrailLimits.admissionBytes)) {
    throw new RequestError(400, "BAD_REQUEST", "Execution input is too large");
  }
  return parseBody(body);
}

export function requireOrigin(request: TransportRequest): void {
  if (!request.trustedOrigin) throw new RequestError(403, "FORBIDDEN", "Untrusted request origin");
}

export async function executionMutationActor(request: TransportRequest, authentication: AuthenticationService) {
  requireOrigin(request);
  const { user, current, sessionId } = await authentication.mutationSession(request.sessionToken ?? "", request.csrfToken ?? "");
  return { actor: {principalId:user.id, organisationId:user.organisationId, requestId:request.requestId}, current, sessionId };
}

export type ActorAuthentication = Pick<AuthenticationService,"authenticate" | "authenticateMutation">;
export async function actor(request: TransportRequest, authentication: ActorAuthentication, mutation: boolean): Promise<RequestActor> {
  if (mutation) requireOrigin(request);
  const user = mutation
    ? await authentication.authenticateMutation(request.sessionToken ?? "", request.csrfToken ?? "")
    : await authentication.authenticate(request.sessionToken ?? "");
  return { principalId: user.id, organisationId: user.organisationId, requestId: request.requestId };
}

export function invalid(): never {
  throw new RequestError(400, "BAD_REQUEST", "Invalid request");
}
