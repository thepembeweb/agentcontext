import { initContract } from "@ts-rest/core";
import { z } from "zod";
import { AgentArchetypes, AgentStatuses, DemoPrincipals } from "@agentcontext/domain";

export const AgentArchetype = z.enum(AgentArchetypes);
export const AgentStatus = z.enum(AgentStatuses);
export const DemoPrincipalSchema = z.enum(DemoPrincipals);

export const AgentDto = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1).max(100),
  archetype: AgentArchetype,
  status: AgentStatus
}).strict();

export const CreateAgentInput = z.object({
  name: z.string().trim().min(1).max(100),
  archetype: AgentArchetype
}).strict();

export const HealthResponse = z.object({
  status: z.literal("ok"),
  mode: z.enum(["mock", "simulated"]),
  timestamp: z.string().datetime()
}).strict();

export const ErrorDetails = z.record(z.unknown()).optional();
export const ApiError = z.object({
  code: z.enum(["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "INTERNAL"]),
  message: z.string(),
  requestId: z.string(),
  details: ErrorDetails
}).strict();
export const AgentsResponse = z.object({ data: z.array(AgentDto) }).strict();
export const AgentResponse = z.object({ data: AgentDto }).strict();
export const ResetInput = z.object({}).strict();
export const WorkspaceParams = z.object({ id: z.string().min(1) }).strict();

export type Agent = z.infer<typeof AgentDto>;
export type CreateAgentInputType = z.infer<typeof CreateAgentInput>;
export type ApiErrorType = z.infer<typeof ApiError>;
export type HealthResponseType = z.infer<typeof HealthResponse>;

const c = initContract();

export const apiContract = c.router({
  health: {
    method: "GET",
    path: "/api/v1/health",
    responses: { 200: HealthResponse, 400: ApiError, 500: ApiError },
    summary: "Health check"
  },
  listAgents: {
    method: "GET",
    path: "/api/v1/workspaces/:id/agents",
    pathParams: WorkspaceParams,
    responses: {
      200: AgentsResponse,
      400: ApiError,
      401: ApiError,
      403: ApiError,
      404: ApiError,
      500: ApiError
    },
    summary: "List workspace agents"
  },
  createAgent: {
    method: "POST",
    path: "/api/v1/workspaces/:id/agents",
    pathParams: WorkspaceParams,
    body: CreateAgentInput,
    responses: {
      201: AgentResponse,
      400: ApiError,
      401: ApiError,
      403: ApiError,
      404: ApiError,
      409: ApiError,
      500: ApiError
    },
    summary: "Create a workspace agent"
  },
  resetDemo: {
    method: "POST",
    path: "/api/v1/demo/reset",
    body: ResetInput,
    responses: {
      204: z.null(),
      400: ApiError,
      401: ApiError,
      403: ApiError,
      500: ApiError
    },
    summary: "Reset deterministic demo state"
  }
});
