import { initClient, type ApiFetcher } from "@ts-rest/core";
import { z } from "zod";
import {
  apiContract, AddMemberInput, AddMemberResponse, AgentResponse, AgentsResponse, ApiError, AuditEventResponse,
  AuditEventsResponse, AuthSessionResponse, CreateGrantInput, CreateWorkspaceInput, CurrentUserResponse,
  DecisionResponse, DemoScenariosResponse, EvaluatePermissionInput, GovernanceOverviewResponse, GrantResponse, GrantsResponse, HealthResponse,
  MembersResponse, PermissionsResponse, ResetCredentialResponse, UpdateMemberInput, UpdateUserInput,
  UpdateWorkspaceInput, UsersResponse, WorkspaceResponse, WorkspacesResponse,
  type Agent, type ApiErrorType, type CreateAgentInputType, type HealthResponseType
} from "@agentcontext/contracts";

export interface ApiClientOptions {
  baseUrl?: string;
}

export class AgentContextApiError extends Error {
  constructor(public readonly details: ApiErrorType) {
    super(details.message);
  }
}

export class AgentContextApiClient {
  private readonly client;
  private readonly controller = new AbortController();
  private authenticated = false;
  onSessionInvalidated: (() => void) | undefined;

  constructor(options: ApiClientOptions = {}) {
    const contractFetch: ApiFetcher = async ({ route, path, method, headers, body }) => {
      const csrf = typeof document === "undefined" ? undefined : document.cookie.split("; ")
        .find((cookie) => cookie.startsWith("agentcontext_csrf="))?.slice("agentcontext_csrf=".length);
      const response = await fetch(path, {
        method, credentials: "same-origin", signal: this.controller.signal,
        headers: { ...headers, ...(csrf ? { "x-csrf-token": csrf } : {}) },
        ...(body == null ? {} : { body })
      });
      const schema = route.responses[response.status];
      if (!(schema instanceof z.ZodType)) throw new Error(`Undeclared or unsupported API response status ${response.status}`);
      const data: unknown = response.status === 204 ? null : await response.json();
      const parsed = schema.parse(data);
      if (this.controller.signal.aborted) throw new DOMException("Session changed", "AbortError");
      if (response.status === 200 && (route.path === apiContract.currentUser.path ||
          route.path === apiContract.login.path || route.path === apiContract.changePassword.path)) {
        this.authenticated = true;
      }
      if (response.status === 401 && this.authenticated && route.path !== apiContract.login.path) {
        let invalid = true;
        if (route.path === apiContract.changePassword.path) {
          const current = await fetch(`${options.baseUrl ?? ""}${apiContract.currentUser.path}`, {
            credentials: "same-origin", signal: this.controller.signal
          });
          if (current.status !== 200 && current.status !== 401) {
            throw new Error(`Unable to verify session: HTTP ${current.status}`);
          }
          invalid = current.status === 401;
        }
        if (invalid && !this.controller.signal.aborted) this.onSessionInvalidated?.();
      }
      return { status: response.status, body: parsed, headers: response.headers };
    };
    this.client = initClient(apiContract, {
      baseUrl: options.baseUrl ?? "",
      baseHeaders: {},
      api: contractFetch,
      throwOnUnknownStatus: true
    });
  }

  dispose(): void {
    this.onSessionInvalidated = undefined;
    this.controller.abort();
  }

  async login(email: string, password: string) {
    const response = await this.client.login({ body: { email, password } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuthSessionResponse.parse(response.body).data;
  }

  async currentUser() {
    const response = await this.client.currentUser();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return CurrentUserResponse.parse(response.body).data;
  }

  async logout(): Promise<void> {
    const response = await this.client.logout({ body: {} });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async changePassword(currentPassword: string, newPassword: string) {
    const response = await this.client.changePassword({ body: { currentPassword, newPassword } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuthSessionResponse.parse(response.body).data;
  }

  async health(): Promise<HealthResponseType> {
    const response = await this.client.health();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return HealthResponse.parse(response.body);
  }

  async listWorkspaces() {
    const response = await this.client.listWorkspaces();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return WorkspacesResponse.parse(response.body).data;
  }

  async createWorkspace(input: z.infer<typeof CreateWorkspaceInput>) {
    const response = await this.client.createWorkspace({ body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return WorkspaceResponse.parse(response.body).data;
  }

  async updateWorkspace(id: string, input: z.infer<typeof UpdateWorkspaceInput>) {
    const response = await this.client.updateWorkspace({ params: { id }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return WorkspaceResponse.parse(response.body).data;
  }

  async archiveWorkspace(id: string): Promise<void> {
    const response = await this.client.archiveWorkspace({ params: { id }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async listMembers(id: string) {
    const response = await this.client.listMembers({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return MembersResponse.parse(response.body).data;
  }

  async addMember(id: string, input: z.infer<typeof AddMemberInput>) {
    const response = await this.client.addMember({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return AddMemberResponse.parse(response.body).data;
  }

  async updateMember(id: string, memberId: string, input: z.infer<typeof UpdateMemberInput>): Promise<void> {
    const response = await this.client.updateMember({ params: { id, memberId }, body: input });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async removeMember(id: string, memberId: string): Promise<void> {
    const response = await this.client.removeMember({ params: { id, memberId } });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async listUsers() {
    const response = await this.client.listUsers();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return UsersResponse.parse(response.body).data;
  }

  async updateUser(id: string, input: z.infer<typeof UpdateUserInput>) {
    const response = await this.client.updateUser({ params: { id }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return CurrentUserResponse.parse(response.body).data;
  }

  async revokeUserSessions(id: string): Promise<void> {
    const response = await this.client.revokeUserSessions({ params: { id }, body: {} });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async resetUserCredentials(id: string) {
    const response = await this.client.resetUserCredentials({ params: { id }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return ResetCredentialResponse.parse(response.body).data;
  }

  async getPermissions(id: string) {
    const response = await this.client.getPermissions({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PermissionsResponse.parse(response.body).data;
  }

  async listResourceGrants(id: string) {
    const response = await this.client.listResourceGrants({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return GrantsResponse.parse(response.body).data;
  }

  async createResourceGrant(id: string, input: z.infer<typeof CreateGrantInput>) {
    const response = await this.client.createResourceGrant({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return GrantResponse.parse(response.body).data;
  }

  async deleteResourceGrant(id: string, grantId: string): Promise<void> {
    const response = await this.client.deleteResourceGrant({ params: { id, grantId } });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async evaluatePermission(id: string, input: z.infer<typeof EvaluatePermissionInput>) {
    const response = await this.client.evaluatePermission({ params: { id }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DecisionResponse.parse(response.body).data;
  }

  async governanceOverview() {
    const response = await this.client.governanceOverview();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return GovernanceOverviewResponse.parse(response.body).data;
  }

  async listAuditEvents(query: { offset: number; limit: number; workspaceId?: string; action?: string }) {
    const response = await this.client.listAuditEvents({ query });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuditEventsResponse.parse(response.body).data;
  }

  async getAuditEvent(id: string, workspaceId?: string) {
    const response = await this.client.getAuditEvent({ params: { id }, query: workspaceId ? { workspaceId } : {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuditEventResponse.parse(response.body).data;
  }

  async listAgents(workspaceId: string): Promise<Agent[]> {
    const response = await this.client.listAgents({ params: { id: workspaceId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AgentsResponse.parse(response.body).data;
  }

  async createAgent(workspaceId: string, input: CreateAgentInputType): Promise<Agent> {
    const response = await this.client.createAgent({ params: { id: workspaceId }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return AgentResponse.parse(response.body).data;
  }

  async reset(): Promise<void> {
    const response = await this.client.resetDemo({ body: {} });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async listDemoScenarios() {
    const response = await this.client.listDemoScenarios();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DemoScenariosResponse.parse(response.body).data;
  }

  async loadDemoScenario(id: string): Promise<void> {
    const response = await this.client.loadDemoScenario({ params: { id }, body: {} });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }
}
