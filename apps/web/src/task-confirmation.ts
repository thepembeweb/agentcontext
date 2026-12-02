import type { AgentContextApiClient } from "@agentcontext/api-client";
import { TaskCreateDto } from "@agentcontext/contracts";
import type { TaskReviewRequest } from "./task-review";

export type CreationRequest = Parameters<AgentContextApiClient["createTask"]>[1];
export type ReviewedOperation = { seed: string; generation: number; fingerprint: string };

export async function reviewedTaskOperation(request: TaskReviewRequest, scope: string, previous?: ReviewedOperation) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([scope, request])));
  const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return previous?.generation === request.generation && previous.fingerprint === fingerprint ? previous :
    { seed: crypto.randomUUID(), generation: request.generation, fingerprint };
}

export function taskConfirmationRequest(request: TaskReviewRequest, operation: ReviewedOperation, activate: boolean): CreationRequest {
  return TaskCreateDto.parse({ ...request, operationId: `${operation.seed}-${activate ? "activate" : "draft"}`, confirmed: true, activate });
}
