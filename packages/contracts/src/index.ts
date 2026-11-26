import { initContract } from "@ts-rest/core";
import { z } from "zod";
import { AgentArchetypes, AgentStatuses, DemoPrincipals } from "@agentcontext/domain";
import {
  AddMemberInput, AddMemberResponse, AuthSessionResponse, ChangePasswordInput, CreateWorkspaceInput,
  AuditEventResponse, AuditEventsResponse, AuditQuery, CreateGrantInput, CurrentUserResponse, DecisionResponse,
  EvaluatePermissionInput, GovernanceOverviewResponse, GrantResponse, GrantsResponse, LoginInput, MembersResponse,
  PermissionsResponse, ResetCredentialResponse, UpdateMemberInput, UpdateUserInput, UpdateWorkspaceInput,
  UsersResponse, WorkspaceResponse, WorkspacesResponse
} from "./identity";

export * from "./identity";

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
  code: z.enum(["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "PAYLOAD_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "TOO_MANY_REQUESTS", "INTERNAL"]),
  message: z.string(),
  requestId: z.string(),
  details: ErrorDetails
}).strict();
export const AgentsResponse = z.object({ data: z.array(AgentDto) }).strict();
export const AgentResponse = z.object({ data: AgentDto }).strict();
export const ResetInput = z.object({}).strict();
export const DemoScenarioId = z.enum([
  "healthy", "new-organisation", "restricted-user", "suspended-account",
  "temporary-password", "cross-workspace-denial", "explicit-resource-denial"
]);
export const DemoScenario = z.object({
  id: DemoScenarioId, name: z.string().min(1), description: z.string().min(1)
}).strict();
export const DemoScenariosResponse = z.object({
  data: z.object({ current: DemoScenarioId, scenarios: z.array(DemoScenario) }).strict()
}).strict();
export const WorkspaceParams = z.object({ id: z.string().min(1) }).strict();
export const AgentParams = WorkspaceParams.extend({ agentId: z.string().min(1) }).strict();
export const MemberParams = WorkspaceParams.extend({ memberId: z.string().min(1) }).strict();
export const GrantParams = WorkspaceParams.extend({ grantId: z.string().min(1) }).strict();

export type Agent = z.infer<typeof AgentDto>;
export type CreateAgentInputType = z.infer<typeof CreateAgentInput>;
export type ApiErrorType = z.infer<typeof ApiError>;
export type HealthResponseType = z.infer<typeof HealthResponse>;

const c = initContract();

export const apiContract = c.router({
  health: {
    method: "GET",
    path: "/api/v1/health",
    responses: { 200: HealthResponse, 400: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Health check"
  },
  login: {
    method: "POST",
    path: "/api/v1/auth/login",
    body: LoginInput,
    responses: { 200: AuthSessionResponse, 400: ApiError, 401: ApiError, 403: ApiError, 413: ApiError, 415: ApiError, 429: ApiError, 500: ApiError },
    summary: "Authenticate and create a session"
  },
  logout: {
    method: "POST",
    path: "/api/v1/auth/logout",
    body: ResetInput,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Revoke the current session"
  },
  currentUser: {
    method: "GET",
    path: "/api/v1/auth/me",
    responses: { 200: CurrentUserResponse, 400: ApiError, 401: ApiError, 403: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Retrieve the authenticated user"
  },
  changePassword: {
    method: "POST",
    path: "/api/v1/auth/change-password",
    body: ChangePasswordInput,
    responses: { 200: AuthSessionResponse, 400: ApiError, 401: ApiError, 403: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Change credentials and rotate the session"
  },
  listUsers: {
    method: "GET", path: "/api/v1/users",
    responses: { 200: UsersResponse, 400: ApiError, 401: ApiError, 403: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List organisation users"
  },
  getUser: {
    method: "GET", path: "/api/v1/users/:id", pathParams: WorkspaceParams,
    responses: { 200: CurrentUserResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Retrieve an organisation user"
  },
  updateUser: {
    method: "PATCH", path: "/api/v1/users/:id", pathParams: WorkspaceParams, body: UpdateUserInput,
    responses: { 200: CurrentUserResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Update an organisation user"
  },
  revokeUserSessions: {
    method: "POST", path: "/api/v1/users/:id/revoke-sessions", pathParams: WorkspaceParams, body: ResetInput,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Revoke a user's sessions"
  },
  resetUserCredentials: {
    method: "POST", path: "/api/v1/users/:id/reset-credentials", pathParams: WorkspaceParams, body: ResetInput,
    responses: { 200: ResetCredentialResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Issue a one-time temporary password"
  },
  getPermissions: {
    method: "GET", path: "/api/v1/workspaces/:id/permissions", pathParams: WorkspaceParams,
    responses: { 200: PermissionsResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Retrieve workspace role permissions"
  },
  listResourceGrants: {
    method: "GET", path: "/api/v1/workspaces/:id/resource-grants", pathParams: WorkspaceParams,
    responses: { 200: GrantsResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List workspace resource grants"
  },
  createResourceGrant: {
    method: "POST", path: "/api/v1/workspaces/:id/resource-grants", pathParams: WorkspaceParams, body: CreateGrantInput,
    responses: { 201: GrantResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Create a resource grant"
  },
  deleteResourceGrant: {
    method: "DELETE", path: "/api/v1/workspaces/:id/resource-grants/:grantId", pathParams: GrantParams,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Remove a resource grant"
  },
  evaluatePermission: {
    method: "POST", path: "/api/v1/workspaces/:id/permissions/evaluate", pathParams: WorkspaceParams, body: EvaluatePermissionInput,
    responses: { 200: DecisionResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Evaluate resource access"
  },
  governanceOverview: {
    method: "GET", path: "/api/v1/governance/overview",
    responses: { 200: GovernanceOverviewResponse, 400: ApiError, 401: ApiError, 403: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Retrieve organisation governance counts"
  },
  listAuditEvents: {
    method: "GET", path: "/api/v1/audit/events", query: AuditQuery,
    responses: { 200: AuditEventsResponse, 400: ApiError, 401: ApiError, 403: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List organisation audit events"
  },
  getAuditEvent: {
    method: "GET", path: "/api/v1/audit/events/:id", pathParams: WorkspaceParams,
    query: z.object({ workspaceId: z.string().min(1).max(128).optional() }).strict(),
    responses: { 200: AuditEventResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Retrieve an organisation audit event"
  },
  listWorkspaces: {
    method: "GET", path: "/api/v1/workspaces",
    responses: { 200: WorkspacesResponse, 400: ApiError, 401: ApiError, 403: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List accessible workspaces"
  },
  createWorkspace: {
    method: "POST", path: "/api/v1/workspaces", body: CreateWorkspaceInput,
    responses: { 201: WorkspaceResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Create a workspace with an initial owner"
  },
  getWorkspace: {
    method: "GET", path: "/api/v1/workspaces/:id", pathParams: WorkspaceParams,
    responses: { 200: WorkspaceResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Retrieve workspace metadata"
  },
  updateWorkspace: {
    method: "PATCH", path: "/api/v1/workspaces/:id", pathParams: WorkspaceParams, body: UpdateWorkspaceInput,
    responses: { 200: WorkspaceResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Update workspace metadata"
  },
  archiveWorkspace: {
    method: "POST", path: "/api/v1/workspaces/:id/archive", pathParams: WorkspaceParams, body: ResetInput,
    responses: { 200: WorkspaceResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Archive a workspace"
  },
  listMembers: {
    method: "GET", path: "/api/v1/workspaces/:id/members", pathParams: WorkspaceParams,
    responses: { 200: MembersResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List workspace members"
  },
  addMember: {
    method: "POST", path: "/api/v1/workspaces/:id/members", pathParams: WorkspaceParams, body: AddMemberInput,
    responses: { 201: AddMemberResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Add an existing user or provision a new user"
  },
  updateMember: {
    method: "PATCH", path: "/api/v1/workspaces/:id/members/:memberId", pathParams: MemberParams, body: UpdateMemberInput,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Change a workspace membership role"
  },
  removeMember: {
    method: "DELETE", path: "/api/v1/workspaces/:id/members/:memberId", pathParams: MemberParams,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Remove a workspace membership"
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
      409: ApiError,
      413: ApiError,
      415: ApiError,
      500: ApiError
    },
    summary: "List workspace agents"
  },
  getAgent: {
    method: "GET",
    path: "/api/v1/workspaces/:id/agents/:agentId",
    pathParams: AgentParams,
    responses: {
      200: AgentResponse, 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError,
      409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError
    },
    summary: "Retrieve an authorised workspace agent"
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
      413: ApiError,
      415: ApiError,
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
      409: ApiError,
      413: ApiError,
      415: ApiError,
      500: ApiError
    },
    summary: "Reset deterministic demo state"
  },
  listDemoScenarios: {
    method: "GET", path: "/api/v1/demo/scenarios",
    responses: { 200: DemoScenariosResponse, 400: ApiError, 401: ApiError, 403: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List available demo scenarios"
  },
  loadDemoScenario: {
    method: "POST", path: "/api/v1/demo/scenarios/:id/load", pathParams: WorkspaceParams, body: ResetInput,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Load a demo scenario and revoke sessions"
  }
});
