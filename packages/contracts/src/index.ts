import { initContract } from "@ts-rest/core";
import { z } from "zod";

export const AgentArchetype = z.enum(["investigator", "knowledge", "interview", "scout", "workflow"]);
export const AgentStatus = z.enum(["draft", "active", "disabled"]);

export const AgentDto = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1).max(100),
  archetype: AgentArchetype,
  status: AgentStatus
});

export const CreateAgentInput = z.object({
  name: z.string().trim().min(1).max(100),
  archetype: AgentArchetype
});

export const HealthResponse = z.object({
  status: z.literal("ok"),
  mode: z.enum(["mock", "simulated"]),
  timestamp: z.string().datetime()
});

export const ErrorDetails = z.record(z.unknown()).optional();
export const ApiError = z.object({
  code: z.enum(["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "INTERNAL"]),
  message: z.string(),
  requestId: z.string(),
  details: ErrorDetails
});

export type Agent = z.infer<typeof AgentDto>;
export type CreateAgentInputType = z.infer<typeof CreateAgentInput>;
export type ApiErrorType = z.infer<typeof ApiError>;
export type HealthResponseType = z.infer<typeof HealthResponse>;

const c = initContract();

export const apiContract = c.router({
  health: {
    method: "GET",
    path: "/api/v1/health",
    responses: { 200: HealthResponse },
    summary: "Health check"
  },
  listAgents: {
    method: "GET",
    path: "/api/v1/workspaces/:id/agents",
    pathParams: z.object({ id: z.string().min(1) }),
    responses: {
      200: z.object({ data: z.array(AgentDto) }),
      400: ApiError,
      403: ApiError,
      404: ApiError
    },
    summary: "List workspace agents"
  },
  createAgent: {
    method: "POST",
    path: "/api/v1/workspaces/:id/agents",
    pathParams: z.object({ id: z.string().min(1) }),
    body: CreateAgentInput,
    responses: {
      201: z.object({ data: AgentDto }),
      400: ApiError,
      403: ApiError,
      404: ApiError,
      409: ApiError
    },
    summary: "Create a workspace agent"
  },
  resetDemo: {
    method: "POST",
    path: "/api/v1/demo/reset",
    body: z.object({}).strict(),
    responses: {
      204: z.null()
    },
    summary: "Reset deterministic demo state"
  }
});
