import { AgentDatasetInputDto, AgentDatasetVersionInputDto, AgentEvalSubmitDto, type AgentComparisonQuery } from "@agentcontext/contracts";
import {consumeRunStream, RunAccessLost} from "./execution-stream";
export {RunAccessLost} from "./execution-stream";
import {RunStartDto,type RunPage} from "@agentcontext/contracts";
import { initClient, type ApiFetcher } from "@agentcontext/rest-core";
import { z } from "zod";
import {
  applicationContract as apiContract, AddMemberInput, AddMemberResponse, AgentResponse, AgentsResponse, ApiError, AuditEventResponse,
  AuditEventsResponse, AuthSessionResponse, CreateGrantInput, CreateWorkspaceInput, CurrentUserResponse,
  DecisionResponse, DemoScenariosResponse, EvaluatePermissionInput, GovernanceOverviewResponse, GrantResponse, GrantsResponse, HealthResponse,
  MembersResponse, PermissionsResponse, ResetCredentialResponse, UpdateMemberInput, UpdateUserInput, OrganisationConnectorPolicyResponse,
  UpdateWorkspaceInput, UsersResponse, WorkspaceResponse, WorkspacesResponse, OrganisationPublicationPolicyResponse,
  UpdateWorkspacePublicationPolicyInput, WorkspacePublicationPolicyResponse,
  ArchiveDocumentInput, CollectionInput, CollectionResponse, CollectionsResponse, CreateDocumentInput, DocumentResponse,
  DocumentsResponse, RestoreDocumentInput, RevisionsResponse, SaveDocumentInput,
  ArchiveQuickNoteInput, PromoteQuickNoteInput, QuickNoteInput, QuickNoteResponse, QuickNotesResponse, UpdateQuickNoteInput,
  ConnectorCreateInput, ConnectorUpdateInput, ConnectorResponse, ConnectorsResponse, ConnectorTestResponse,
  OrganisationConnectorResponse, OrganisationConnectorsResponse, ConnectorShareInput, ConnectorShareResponse,
  KnowledgeSourceInput, KnowledgeSourceResponse, KnowledgeSourcesResponse, SourcePreviewResponse, SourceSnapshotsResponse, SourceSyncResponse,
  IngestionJobResponse, IngestionJobsResponse, IngestionOutputResponse,
  RefineryCreateInput, RefineryAnswerInput, RefineryAssessmentInput, RefineryConversionInput, RefineryResponse, RefineriesResponse,
  PublicationResponse, PublicationReviewResponse, PublicationReviewsResponse, PublicationsResponse, RetrievalInput, RetrievalResponse,
  KnowledgeCitationResponse,
  KnowledgeFreshnessResponse,
  EvaluationDatasetInput, EvaluationDatasetResponse, EvaluationDatasetsResponse, EvaluationDatasetUpdateInput,
  EvaluationRunInput, EvaluationRunResponse, EvaluationRunsResponse,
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
  private sessionMarker: string | undefined;
  onSessionInvalidated: (() => void) | undefined;

  constructor(private readonly options: ApiClientOptions = {}) {
    const contractFetch: ApiFetcher = async ({ route, path, method, headers, body, fetchOptions }) => {
      const signal = fetchOptions?.signal ? AbortSignal.any([this.controller.signal, fetchOptions.signal]) : this.controller.signal;
      const sessionMarker = () => typeof document === "undefined" ? undefined : document.cookie.split("; ")
        .find(cookie => cookie.startsWith("agentcontext_csrf="))?.slice("agentcontext_csrf=".length);
      const csrf = sessionMarker();
      const invalidate = () => {
        if (!this.controller.signal.aborted) this.onSessionInvalidated?.();
        throw new DOMException("Session changed", "AbortError");
      };
      if (this.authenticated && csrf !== this.sessionMarker) invalidate();
      const response = await fetch(path, {
        method, credentials: "same-origin", signal,
        headers: { ...headers, ...(csrf ? { "x-csrf-token": csrf } : {}) },
        ...(body == null ? {} : { body })
      });
      const schema = route.responses[response.status];
      if (!(schema instanceof z.ZodType)) throw new Error(`Undeclared or unsupported API response status ${response.status}`);
      const data: unknown = response.status === 204 ? null : await response.json();
      const parsed = schema.parse(data);
      if (signal.aborted) throw new DOMException("Session changed", "AbortError");
      const changesSession = route.path === apiContract.login.path || route.path === apiContract.logout.path ||
        route.path === apiContract.changePassword.path;
      if (!changesSession && csrf !== sessionMarker()) invalidate();
      if (response.status === 200 && (route.path === apiContract.currentUser.path ||
          route.path === apiContract.login.path || route.path === apiContract.changePassword.path)) {
        this.authenticated = true;
        this.sessionMarker = sessionMarker();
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

  async listAtlassianSetups(id: string, after?: string, signal?: AbortSignal) {
    const response = await this.client.listAtlassianSetups({ params: { id }, query: { after },
      ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async operateAtlassianSetup(id: string, body: import("@agentcontext/contracts").AtlassianManagementCommand) {
    const response = await this.client.operateAtlassianSetup({ params: { id }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async listGitHubSetups(query: import("@agentcontext/contracts").GitHubManagementListQuery, signal?: AbortSignal) {
    const response = await this.client.listGitHubSetups({ query, fetchOptions: signal ? { signal } : {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async createGitHubSetup(query: import("@agentcontext/contracts").GitHubManagementScope,
    body: z.input<typeof apiContract.createGitHubSetup.body>) {
    const response = await this.client.createGitHubSetup({ query, body });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async inspectGitHubSetup(query: import("@agentcontext/contracts").GitHubManagementScope, connectorId: string, signal?: AbortSignal) {
    const response = await this.client.inspectGitHubSetup({ query, params: { connectorId }, fetchOptions: signal ? { signal } : {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async operateGitHubSetup(query: import("@agentcontext/contracts").GitHubManagementScope, connectorId: string,
    body: import("@agentcontext/contracts").GitHubManagementCommand) {
    const response = await this.client.operateGitHubSetup({ query, params: { connectorId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async submitGitHubPat(workspaceId: string, connectorId: string, body: import("@agentcontext/contracts").GitHubPatSubmission) {
    const response = await this.client.submitGitHubPat({ query: { workspaceId }, params: { connectorId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async login(email: string, password: string) {
    const response = await this.client.login({ body: { email, password } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuthSessionResponse.parse(response.body).data;
  }

  async getOrganisationConnectorPolicy(signal?: AbortSignal) {
    const response = await this.client.getOrganisationConnectorPolicy(signal ? { fetchOptions: { signal } } : {});
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return OrganisationConnectorPolicyResponse.parse(response.body).data;
  }

  async getOrganisationPublicationPolicy() {
    const response = await this.client.getOrganisationPublicationPolicy();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return OrganisationPublicationPolicyResponse.parse(response.body).data;
  }

  async updateOrganisationPublicationPolicy(requireIndependentReview: boolean, expectedRequireIndependentReview: boolean) {
    const response = await this.client.updateOrganisationPublicationPolicy({ body: { requireIndependentReview, expectedRequireIndependentReview } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return OrganisationPublicationPolicyResponse.parse(response.body).data;
  }

  async updateWorkspacePublicationPolicy(id: string, input: z.infer<typeof UpdateWorkspacePublicationPolicyInput>) {
    const response = await this.client.updateWorkspacePublicationPolicy({ params: { id }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return WorkspacePublicationPolicyResponse.parse(response.body).data;
  }

  async updateOrganisationConnectorPolicy(allowIndependentConnectors: boolean, expectedAllowIndependentConnectors: boolean,
    change?: Pick<z.infer<typeof apiContract.updateOrganisationConnectorPolicy.body>, "expectedRevision" | "restrictions" | "allowIndependentJiraTaskCreation">, signal?: AbortSignal) {
    const response = await this.client.updateOrganisationConnectorPolicy({ body: { allowIndependentConnectors, expectedAllowIndependentConnectors, ...change }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return OrganisationConnectorPolicyResponse.parse(response.body).data;
  }

  async currentUser(signal?: AbortSignal) {
    const response = await this.client.currentUser(signal ? { fetchOptions: { signal } } : {});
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

  async health(signal?: AbortSignal): Promise<HealthResponseType> {
    const response = await this.client.health(signal ? { fetchOptions: { signal } } : {});
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return HealthResponse.parse(response.body);
  }

  async listWorkspaces(signal?: AbortSignal) {
    const response = await this.client.listWorkspaces({ ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return WorkspacesResponse.parse(response.body).data;
  }

  async listCollections(id: string) {
    const response = await this.client.listCollections({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return CollectionsResponse.parse(response.body).data;
  }

  async listPublicationReviews(id: string) {
    const response = await this.client.listPublicationReviews({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewsResponse.parse(response.body).data;
  }
  async listDocumentPublications(id: string, documentId: string) {
    const response = await this.client.listDocumentPublications({ params: { id, documentId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationsResponse.parse(response.body).data;
  }
  async searchKnowledge(id: string, input: z.infer<typeof RetrievalInput>, signal?: AbortSignal) {
    const response = await this.client.searchKnowledge({ params: { id }, body: input, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RetrievalResponse.parse(response.body);
  }
  async getCitation(id: string, documentId: string, revisionId: string, chunkId: string, signal?: AbortSignal) {
    const response = await this.client.getCitation({ params: { id, documentId, revisionId, chunkId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return KnowledgeCitationResponse.parse(response.body).data;
  }
  async getKnowledgeFreshness(id: string) {
    const response = await this.client.getKnowledgeFreshness({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return KnowledgeFreshnessResponse.parse(response.body).data;
  }
  async listTriggers(id: string, signal?: AbortSignal) {
    const response = await this.client.listTriggers({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async getTriggerOptions(id: string, signal?: AbortSignal) {
    const response = await this.client.getTriggerOptions({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listTasks(id: string, signal?: AbortSignal) {
    const response = await this.client.listTasks({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async listTaskVersions(id: string, taskId: string, signal?: AbortSignal) {
    const response = await this.client.listTaskVersions({ params: { id, taskId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async listTaskNotifications(id: string, query: z.infer<typeof apiContract.listTaskNotifications.query>, signal?: AbortSignal) {
    const response = await this.client.listTaskNotifications({ params: { id }, query, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async getTaskNotification(id: string, notificationId: string, signal?: AbortSignal) {
    const response = await this.client.getTaskNotification({ params: { id, notificationId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async markTaskNotificationRead(id: string, notificationId: string, signal?: AbortSignal) {
    const response = await this.client.markTaskNotificationRead({ params: { id, notificationId }, body: {}, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async getInteractionDestination(id: string, agentId: string, signal?: AbortSignal) {
    const response = await this.client.getInteractionDestination({ params: { id, agentId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async createNotificationConversation(id: string, signal?: AbortSignal, origin?: z.infer<typeof apiContract.createNotificationConversation.body>["origin"]) {
    const response = await this.client.createNotificationConversation({ params: { id }, body: { origin }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }

  async listConversationNotifications(id: string, conversationId: string, query: z.infer<typeof apiContract.listConversationNotifications.query>, signal?: AbortSignal) {
    const response = await this.client.listConversationNotifications({ params: { id, conversationId }, query, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async getTaskOptions(id: string, signal?: AbortSignal) {
    const response = await this.client.getTaskOptions({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async recoverTaskCreation(id: string, operationId: string, signal?: AbortSignal) {
    const response = await this.client.recoverTaskCreation({ params: { id, operationId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async reviewTask(id: string, body: z.infer<typeof apiContract.reviewTask.body>, signal?: AbortSignal) {
    const response = await this.client.reviewTask({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createTask(id: string, body: z.infer<typeof apiContract.createTask.body>, signal?: AbortSignal) {
    const response = await this.client.createTask({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async reviewTaskBackground(id: string, taskId: string, body: z.infer<typeof apiContract.reviewTaskBackground.body>, signal?: AbortSignal) {
    const response = await this.client.reviewTaskBackground({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async confirmTaskBackground(id: string, taskId: string, body: z.infer<typeof apiContract.confirmTaskBackground.body>, signal?: AbortSignal) {
    const response = await this.client.confirmTaskBackground({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async revokeTaskBackground(id: string, taskId: string, body: z.infer<typeof apiContract.revokeTaskBackground.body>, signal?: AbortSignal) {
    const response = await this.client.revokeTaskBackground({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async getTask(id: string, taskId: string, signal?: AbortSignal) {
    const response = await this.client.getTask({ params: { id, taskId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async versionTask(id: string, taskId: string, body: z.infer<typeof apiContract.versionTask.body>, signal?: AbortSignal) {
    const response = await this.client.versionTask({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async changeTaskLifecycle(id: string, taskId: string, body: z.infer<typeof apiContract.changeTaskLifecycle.body>, signal?: AbortSignal) {
    const response = await this.client.changeTaskLifecycle({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async runTaskNow(id: string, taskId: string, body: z.infer<typeof apiContract.runTaskNow.body>, signal?: AbortSignal) {
    const response = await this.client.runTaskNow({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 202) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listTaskRuns(id: string, taskId: string, signal?: AbortSignal) {
    const response = await this.client.listTaskRuns({ params: { id, taskId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async simulateTaskWebhook(id: string, taskId: string, body: z.infer<typeof apiContract.simulateTaskWebhook.body>, signal?: AbortSignal) {
    const response = await this.client.simulateTaskWebhook({ params: { id, taskId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 202) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listArtifacts(id: string, after?: string, signal?: AbortSignal) {
    const response = await this.client.listArtifacts({ params: { id }, query: { after }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async captureArtifact(id: string, body: z.infer<typeof apiContract.captureArtifact.body>, signal?: AbortSignal) {
    const response = await this.client.captureArtifact({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectArtifact(id: string, artifactId: string, signal?: AbortSignal) {
    const response = await this.client.inspectArtifact({ params: { id, artifactId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listArtifactVersions(id: string, artifactId: string, signal?: AbortSignal) {
    const response = await this.client.listArtifactVersions({ params: { id, artifactId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async readArtifactVersion(id: string, artifactId: string, version: number, signal?: AbortSignal) {
    const response = await this.client.readArtifactVersion({ params: { id, artifactId, version: String(version) }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async exportArtifactVersion(id: string, artifactId: string, version: number, body: z.infer<typeof apiContract.exportArtifactVersion.body>, signal?: AbortSignal) {
    const response = await this.client.exportArtifactVersion({ params: { id, artifactId, version: String(version) }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async archiveArtifact(id: string, artifactId: string, body: z.infer<typeof apiContract.archiveArtifact.body>, signal?: AbortSignal) {
    const response = await this.client.archiveArtifact({ params: { id, artifactId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createTrigger(id: string, body: z.infer<typeof apiContract.createTrigger.body>, signal?: AbortSignal) {
    const response = await this.client.createTrigger({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async getTrigger(id: string, triggerId: string, signal?: AbortSignal) {
    const response = await this.client.getTrigger({ params: { id, triggerId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async configureScout(id: string, triggerId: string, body: z.infer<typeof apiContract.configureScout.body>, signal?: AbortSignal) {
    const response = await this.client.configureScout({ params: { id, triggerId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectScout(id: string, triggerId: string, signal?: AbortSignal, scope?: "current") {
    const response = await this.client.inspectScout({ params: { id, triggerId }, query: { scope }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async versionTrigger(id: string, triggerId: string, body: z.infer<typeof apiContract.versionTrigger.body>, signal?: AbortSignal) {
    const response = await this.client.versionTrigger({ params: { id, triggerId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async changeTriggerLifecycle(id: string, triggerId: string, body: z.infer<typeof apiContract.changeTriggerLifecycle.body>, signal?: AbortSignal) {
    const response = await this.client.changeTriggerLifecycle({ params: { id, triggerId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listTriggerOccurrences(id: string, triggerId: string, signal?: AbortSignal) {
    const response = await this.client.listTriggerOccurrences({ params: { id, triggerId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async simulateTriggerWebhook(id: string, triggerId: string, body: z.infer<typeof apiContract.simulateTriggerWebhook.body>, signal?: AbortSignal) {
    const response = await this.client.simulateTriggerWebhook({ params: { id, triggerId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 202) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listAgentDatasets(id: string, signal?: AbortSignal) {
    const response = await this.client.listAgentDatasets({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createAgentDataset(id: string, input: z.infer<typeof AgentDatasetInputDto>, signal?: AbortSignal) {
    const response = await this.client.createAgentDataset({ params: { id }, body: input, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listAgentDatasetVersions(id: string, datasetId: string, signal?: AbortSignal) {
    const response = await this.client.listAgentDatasetVersions({ params: { id, datasetId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createAgentDatasetVersion(id: string, datasetId: string, input: z.infer<typeof AgentDatasetVersionInputDto>, signal?: AbortSignal) {
    const response = await this.client.createAgentDatasetVersion({ params: { id, datasetId }, body: input, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async submitAgentEvaluation(id: string, input: z.infer<typeof AgentEvalSubmitDto>, signal?: AbortSignal) {
    const response = await this.client.submitAgentEvaluation({ params: { id }, body: input, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listAgentEvaluations(id: string, signal?: AbortSignal) {
    const response = await this.client.listAgentEvaluations({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async getAgentEvaluation(id: string, evaluationId: string, signal?: AbortSignal) {
    const response = await this.client.getAgentEvaluation({ params: { id, evaluationId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async compareAgentEvaluations(id: string, evaluationId: string, candidateId: string, signal?: AbortSignal, mode?: z.infer<typeof AgentComparisonQuery>["mode"]) {
    const response = await this.client.compareAgentEvaluations({ params: { id, evaluationId, candidateId }, query: { mode }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listEvaluationDatasets(id: string) {
    const response = await this.client.listEvaluationDatasets({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return EvaluationDatasetsResponse.parse(response.body).data;
  }
  async createEvaluationDataset(id: string, input: z.infer<typeof EvaluationDatasetInput>) {
    const response = await this.client.createEvaluationDataset({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return EvaluationDatasetResponse.parse(response.body).data;
  }
  async listEvaluationDatasetVersions(id: string, datasetId: string) {
    const response = await this.client.listEvaluationDatasetVersions({ params: { id, datasetId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return EvaluationDatasetsResponse.parse(response.body).data;
  }
  async updateEvaluationDataset(id: string, datasetId: string, input: z.infer<typeof EvaluationDatasetUpdateInput>) {
    const response = await this.client.updateEvaluationDataset({ params: { id, datasetId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return EvaluationDatasetResponse.parse(response.body).data;
  }
  async listEvaluationRuns(id: string) {
    const response = await this.client.listEvaluationRuns({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return EvaluationRunsResponse.parse(response.body).data;
  }
  async runEvaluation(id: string, input: z.infer<typeof EvaluationRunInput>) {
    const response = await this.client.runEvaluation({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return EvaluationRunResponse.parse(response.body).data;
  }
  async submitPublicationReview(id: string, documentId: string, expectedRevisionId: string) {
    const response = await this.client.submitPublicationReview({ params: { id, documentId }, body: { expectedRevisionId } });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewResponse.parse(response.body).data;
  }
  async getProtectedPublicationProjection(id: string, reviewId: string, signal?: AbortSignal) {
    const response = await this.client.getProtectedPublicationProjection({ params: { id, reviewId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return apiContract.getProtectedPublicationProjection.responses[200].parse(response.body).data;
  }
  async authorizePublicationReviewer(id: string, reviewId: string, expectedVersion: number, reviewerId: string, expiresAt: string) {
    const response = await this.client.authorizePublicationReviewer({ params: { id, reviewId }, body: { expectedVersion, reviewerId, expiresAt } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewResponse.parse(response.body).data;
  }
  async revokePublicationReviewer(id: string, reviewId: string, expectedVersion: number) {
    const response = await this.client.revokePublicationReviewer({ params: { id, reviewId }, body: { expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewResponse.parse(response.body).data;
  }
  async requestPublicationChanges(id: string, reviewId: string, expectedVersion: number, message: string) {
    const response = await this.client.requestPublicationChanges({ params: { id, reviewId }, body: { expectedVersion, message } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewResponse.parse(response.body).data;
  }
  async approvePublicationReview(id: string, reviewId: string, expectedVersion: number) {
    const response = await this.client.approvePublicationReview({ params: { id, reviewId }, body: { expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewResponse.parse(response.body).data;
  }
  async publishReview(id: string, reviewId: string, expectedVersion: number) {
    const response = await this.client.publishReview({ params: { id, reviewId }, body: { expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationReviewResponse.parse(response.body).data;
  }
  async retryPublicationIndexing(id: string, documentId: string, publicationId: string) {
    const response = await this.client.retryPublicationIndexing({ params: { id, documentId, publicationId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return PublicationResponse.parse(response.body).data;
  }
  async archivePublication(id: string, documentId: string, publicationId: string) {
    const response = await this.client.archivePublication({ params: { id, documentId, publicationId }, body: {} });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async listConnectors(id: string) {
    const response = await this.client.listConnectors({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return ConnectorsResponse.parse(response.body).data;
  }
  async listAgentTemplates(id: string, signal?: AbortSignal) {
    const r = await this.client.listAgentTemplates({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return apiContract.listAgentTemplates.responses[200].parse(r.body).data;
  }
  async getAgentTemplateVersion(id: string, templateId: string, version: number, signal?: AbortSignal) {
    const r = await this.client.getAgentTemplateVersion({ params: { id, templateId, version: String(version) }, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return apiContract.getAgentTemplateVersion.responses[200].parse(r.body).data;
  }
  async validateAgentTemplate(id: string, body: z.infer<typeof apiContract.validateAgentTemplate.body>, signal?: AbortSignal) {
    const r = await this.client.validateAgentTemplate({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return apiContract.validateAgentTemplate.responses[200].parse(r.body).data;
  }
  async startSkillAuthoring(id: string, body: z.infer<typeof apiContract.startSkillAuthoring.body>, signal?: AbortSignal) {
    const response = await this.client.startSkillAuthoring({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return apiContract.startSkillAuthoring.responses[200].parse(response.body).data;
  }
  async getSkillAuthoring(id: string, sessionId: string, signal?: AbortSignal) {
    const response = await this.client.getSkillAuthoring({ params: { id, sessionId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return apiContract.getSkillAuthoring.responses[200].parse(response.body).data;
  }
  async changeSkillAuthoring(id: string, sessionId: string, body: z.infer<typeof apiContract.changeSkillAuthoring.body>, signal?: AbortSignal) {
    const response = await this.client.changeSkillAuthoring({ params: { id, sessionId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return apiContract.changeSkillAuthoring.responses[200].parse(response.body).data;
  }
  async getAgentCatalog(id: string, signal?: AbortSignal) {
    const response = await this.client.getAgentCatalog({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async getBindingOptions(id: string, signal?: AbortSignal) {
    const response = await this.client.getBindingOptions({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async startAgentRun(id:string,input:z.infer<typeof RunStartDto>, signal?: AbortSignal) {
    const r=await this.client.startAgentRun({params:{id},body:RunStartDto.parse(input), ...(signal && { fetchOptions: { signal } })});
    if(r.status!==202) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async listAgentRuns(id:string,after?:string,signal?:AbortSignal) {
    const r=await this.client.listAgentRuns({params:{id},query:after?{after}:{},...(signal && {fetchOptions:{signal}})});
    if(r.status!==200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async getRunQuestion(id:string,executionId:string,signal?:AbortSignal) {
    const r=await this.client.getRunQuestion({params:{id,executionId},...(signal && {fetchOptions:{signal}})});
    if(r.status!==200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async executionTrace(id: string, executionId: string, after?: string, signal?: AbortSignal) {
    const r = await this.client.readExecutionTrace({ params: { id, executionId }, query: after ? { after } : {}, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async runEvents(id:string,executionId:string,after?:string,signal?:AbortSignal) {
    const r=await this.client.readRunEvents({params:{id,executionId},query:after?{after}:{},...(signal && {fetchOptions:{signal}})});
    if(r.status!==200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async streamRun(id:string,executionId:string,after:string|undefined,signal:AbortSignal,onPage:(p:RunPage)=>void) {
    const path=apiContract.readRunEvents.path.replace(":id",encodeURIComponent(id)).replace(":executionId",encodeURIComponent(executionId));
    const response=await fetch((this.options.baseUrl??"")+path,{credentials:"same-origin",cache:"no-store",
      signal:AbortSignal.any([signal,this.controller.signal]),headers:{Accept:"text/event-stream",...(after?{"Last-Event-ID":after}:{})}});
    if(response.status===401 && this.authenticated && !this.controller.signal.aborted) this.onSessionInvalidated?.();
    if([401,403,404].includes(response.status)) throw new RunAccessLost();
    if(!response.ok) throw new AgentContextApiError(ApiError.parse(await response.json()));
    if(!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error("Execution stream unavailable");
    await consumeRunStream(response.body,onPage);
  }
  async cancelAgentRun(id:string,executionId:string) {
    const r=await this.client.cancelAgentRun({params:{id,executionId},body:{}});
    if(r.status!==200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async runResult(id:string,executionId:string,kind:"investigation"|"knowledgeQuestion"|"jiraTask"|"monitoring"|"repositoryQuestion",signal?:AbortSignal) {
    const request={params:{id,executionId},...(signal && {fetchOptions:{signal}})};
    const r=kind==="repositoryQuestion" ? await this.client.getRepositoryInvestigation(request) : kind==="monitoring" ? await this.client.getMonitoringResult(request) : kind==="jiraTask"?await this.client.getJiraTaskResult(request):kind==="investigation"?await this.client.getInvestigationResult(request):await this.client.getKnowledgeAnswer(request);
    if(r.status!==200) throw new AgentContextApiError(ApiError.parse(r.body));
    if (r.body.data.executionId !== executionId) throw new Error("Execution result scope changed");
    return r.body.data;
  }

  async listHumanApprovals(id: string, signal?: AbortSignal) {
    const started = performance.now();
    const r = await this.client.listHumanApprovals({ params: { id }, query: { includeTiming: "true" }, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    const observed = r.body.observedAt && Date.parse(r.body.observedAt);
    return r.body.data.map(row => ({ ...row, deadline: typeof observed === "number" ? started + Date.parse(row.expiresAt) - observed : started }));
  }
  async getHumanApproval(id: string, approvalId: string, signal?: AbortSignal) {
    const r = await this.client.getHumanApproval({ params: { id, approvalId }, query: {}, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async resolveHumanApproval(id: string, approvalId: string, body: z.infer<typeof apiContract.resolveHumanApproval.body>, signal?: AbortSignal) {
    const r = await this.client.resolveHumanApproval({ params: { id, approvalId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }

  async listJiraPolicyScopes(id: string, signal?: AbortSignal) {
    const response = await this.client.listJiraPolicyScopes({ params: { id }, query: {}, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listToolPolicies(id: string, signal?: AbortSignal) {
    const r = await this.client.listToolPolicies({ params: { id }, query: {}, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async listToolPolicyLifecycle(id: string, signal?: AbortSignal) {
    const r = await this.client.listToolPolicyLifecycle({ params: { id }, query: {}, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async retireToolPolicy(id: string, policyId: string, expectedRevision: number, signal?: AbortSignal) {
    const r = await this.client.retireToolPolicy({ params: { id, policyId }, body: { expectedRevision }, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async createToolPolicy(id: string, body: z.infer<typeof apiContract.createToolPolicy.body>, signal?: AbortSignal) {
    const r = await this.client.createToolPolicy({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 201) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }
  async updateToolPolicy(id: string, policyId: string, body: z.infer<typeof apiContract.updateToolPolicy.body>, signal?: AbortSignal) {
    const r = await this.client.updateToolPolicy({ params: { id, policyId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (r.status !== 200) throw new AgentContextApiError(ApiError.parse(r.body));
    return r.body.data;
  }

  async getProfileConfiguration(id: string, agentId: string, signal?: AbortSignal) {
    const response = await this.client.getProfileConfiguration({ params: { id, agentId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async validateAgentProfile(id: string, body: z.infer<typeof apiContract.validateAgentProfile.body>) {
    const response = await this.client.validateAgentProfile({ params: { id }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async publishAgentProfile(id: string, body: z.infer<typeof apiContract.publishAgentProfile.body>, signal?: AbortSignal) {
    const response = await this.client.publishAgentProfile({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async changeAgentLifecycle(id: string, agentId: string, body: z.infer<typeof apiContract.changeAgentLifecycle.body>) {
    const response = await this.client.changeAgentLifecycle({ params: { id, agentId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async publishAgentSkill(id: string, body: z.infer<typeof apiContract.publishAgentSkill.body>) {
    const response = await this.client.publishAgentSkill({ params: { id }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async selectPrivateSkill(id: string, agentId: string, body: z.infer<typeof apiContract.selectPrivateSkill.body>) {
    const response = await this.client.selectPrivateSkill({ params: { id, agentId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listIndependentAwsConfigurations(id: string) {
    const response = await this.client.listIndependentAwsConfigurations({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listManagedAwsConnectors() {
    const response = await this.client.listManagedAwsConnectors();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listManagedAwsSetups(after?: string) {
    const response = await this.client.listManagedAwsSetups({ query: after ? { after } : {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createManagedAwsSetup(body: z.infer<typeof apiContract.createManagedAwsSetup.body>) {
    const response = await this.client.createManagedAwsSetup({ body });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectManagedAwsSetup(connectorId: string) {
    const response = await this.client.inspectManagedAwsSetup({ params: { connectorId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async changeManagedAwsSetup(connectorId: string,body: z.infer<typeof apiContract.changeManagedAwsSetup.body>) {
    const response = await this.client.changeManagedAwsSetup({ params: { connectorId },body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async readManagedAwsTemplate(connectorId: string,expectedRevision: number) {
    const response = await this.client.readManagedAwsTemplate({ params: { connectorId },body: { expectedRevision } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async readManagedAwsParameters(connectorId: string,expectedRevision: number,signal: AbortSignal) {
    const response = await this.client.readManagedAwsParameters({ params: { connectorId },body: { expectedRevision },
      fetchOptions: { signal,cache: "no-store" } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createManagedAwsConnector(body: z.infer<typeof apiContract.createManagedAwsConnector.body>) {
    const response = await this.client.createManagedAwsConnector({ body });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectManagedAwsConnector(connectorId: string) {
    const response = await this.client.inspectManagedAwsConnector({ params: { connectorId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async operateManagedAwsConnector(connectorId: string, body: z.infer<typeof apiContract.operateManagedAwsConnector.body>) {
    const response = await this.client.operateManagedAwsConnector({ params: { connectorId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async saveAwsWorkspaceShare(connectorId: string, body: z.infer<typeof apiContract.saveAwsWorkspaceShare.body>) {
    const response = await this.client.saveAwsWorkspaceShare({ params: { connectorId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async resourceLibrary(id: string, signal?: AbortSignal) {
    const response = await this.client.resourceLibrary({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async changeResourceGroup(id: string, body: z.infer<typeof apiContract.changeResourceGroup.body>, signal?: AbortSignal) {
    const response = await this.client.changeResourceGroup({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async assessMigration(id: string, body: z.infer<typeof apiContract.assessMigration.body>, signal?: AbortSignal) {
    const response = await this.client.assessMigration({ params: { id }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectMigration(id: string, planId: string, signal?: AbortSignal) {
    const response = await this.client.inspectMigration({ params: { id, planId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async decideMigration(id: string, planId: string, body: z.infer<typeof apiContract.decideMigration.body>, signal?: AbortSignal) {
    const response = await this.client.decideMigration({ params: { id, planId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectConnectorGovernance(id: string, connectorId: string, signal?: AbortSignal) {
    const response = await this.client.inspectConnectorGovernance({ params: { id, connectorId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createConnectorGrant(id: string, connectorId: string, body: z.infer<typeof apiContract.createConnectorGrant.body>, signal?: AbortSignal) {
    const response = await this.client.createConnectorGrant({ params: { id, connectorId }, body, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async revokeConnectorGrant(id: string, connectorId: string, grantId: string, expectedRevision: number, signal?: AbortSignal) {
    const response = await this.client.revokeConnectorGrant({ params: { id, connectorId, grantId }, body: { expectedRevision }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async revokeConnectorCredential(id: string, connectorId: string, expectedRevision: number, signal?: AbortSignal) {
    const response = await this.client.revokeConnectorCredential({ params: { id, connectorId }, body: { expectedRevision }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async discoverAwsConnectors(id: string, signal?: AbortSignal) {
    const response = await this.client.discoverAwsConnectors({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async createIndependentAwsConnector(id: string, body: z.infer<typeof apiContract.createIndependentAwsConnector.body>) {
    const response = await this.client.createIndependentAwsConnector({ params: { id }, body });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async inspectIndependentAwsConnector(id: string, connectorId: string) {
    const response = await this.client.inspectIndependentAwsConnector({ params: { id, connectorId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async operateIndependentAwsConnector(id: string, connectorId: string, body: z.infer<typeof apiContract.operateIndependentAwsConnector.body>) {
    const response = await this.client.operateIndependentAwsConnector({ params: { id, connectorId }, body });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return response.body.data;
  }
  async listOrganisationConnectors() {
    const response = await this.client.listOrganisationConnectors();
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return OrganisationConnectorsResponse.parse(response.body).data;
  }
  async createOrganisationConnector(input: z.infer<typeof ConnectorCreateInput>) {
    const response = await this.client.createOrganisationConnector({ body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return OrganisationConnectorResponse.parse(response.body).data;
  }
  async saveOrganisationConnectorShare(connectorId: string, input: z.infer<typeof ConnectorShareInput>) {
    const response = await this.client.saveOrganisationConnectorShare({ params: { connectorId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return ConnectorShareResponse.parse(response.body).data;
  }
  async createConnector(id: string, input: z.infer<typeof ConnectorCreateInput>) {
    const response = await this.client.createConnector({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return ConnectorResponse.parse(response.body).data;
  }
  async updateConnector(id: string, connectorId: string, input: z.infer<typeof ConnectorUpdateInput>) {
    const response = await this.client.updateConnector({ params: { id, connectorId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return ConnectorResponse.parse(response.body).data;
  }
  async disableConnector(id: string, connectorId: string) {
    const response = await this.client.disableConnector({ params: { id, connectorId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return ConnectorResponse.parse(response.body).data;
  }
  async testConnector(id: string, connectorId: string) {
    const response = await this.client.testConnector({ params: { id, connectorId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return ConnectorTestResponse.parse(response.body).data;
  }
  async listSources(id: string, signal?: AbortSignal) {
    const response = await this.client.listSources({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return KnowledgeSourcesResponse.parse(response.body).data;
  }
  async getSource(id: string, sourceId: string) {
    const response = await this.client.getSource({ params: { id, sourceId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return KnowledgeSourceResponse.parse(response.body).data;
  }
  async createSource(id: string, input: z.infer<typeof KnowledgeSourceInput>) {
    const response = await this.client.createSource({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return KnowledgeSourceResponse.parse(response.body).data;
  }
  async updateSource(id: string, sourceId: string, input: z.infer<typeof KnowledgeSourceInput>) {
    const response = await this.client.updateSource({ params: { id, sourceId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return KnowledgeSourceResponse.parse(response.body).data;
  }
  async previewSource(id: string, input: z.infer<typeof KnowledgeSourceInput>) {
    const response = await this.client.previewSource({ params: { id }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return SourcePreviewResponse.parse(response.body).data;
  }
  async syncSource(id: string, sourceId: string) {
    const response = await this.client.syncSource({ params: { id, sourceId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return SourceSyncResponse.parse(response.body).data;
  }
  async listSourceSnapshots(id: string, sourceId: string) {
    const response = await this.client.listSourceSnapshots({ params: { id, sourceId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return SourceSnapshotsResponse.parse(response.body).data;
  }
  async listIngestionJobs(id: string) {
    const response = await this.client.listIngestionJobs({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return IngestionJobsResponse.parse(response.body).data;
  }
  async listRefinementSessions(id: string) {
    const response = await this.client.listRefinementSessions({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineriesResponse.parse(response.body).data;
  }
  async getRefinementSession(id: string, sessionId: string) {
    const response = await this.client.getRefinementSession({ params: { id, sessionId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async createRefinementSession(id: string, input: z.infer<typeof RefineryCreateInput>) {
    const response = await this.client.createRefinementSession({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async answerRefinementQuestion(id: string, sessionId: string, input: z.infer<typeof RefineryAnswerInput>) {
    const response = await this.client.answerRefinementQuestion({ params: { id, sessionId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async assessRefinementEvidence(id: string, sessionId: string, input: z.infer<typeof RefineryAssessmentInput>) {
    const response = await this.client.assessRefinementEvidence({ params: { id, sessionId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async generateRefinementDraft(id: string, sessionId: string, expectedVersion: number) {
    const response = await this.client.generateRefinementDraft({ params: { id, sessionId }, body: { expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async editRefinementDraft(id: string, sessionId: string, markdown: string, expectedVersion: number) {
    const response = await this.client.editRefinementDraft({ params: { id, sessionId }, body: { markdown, expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async reviewRefinementDraft(id: string, sessionId: string, expectedVersion: number) {
    const response = await this.client.reviewRefinementDraft({ params: { id, sessionId }, body: { expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async convertRefinementSession(id: string, sessionId: string, input: z.infer<typeof RefineryConversionInput>) {
    const response = await this.client.convertRefinementSession({ params: { id, sessionId }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentResponse.parse(response.body).data;
  }
  async cancelRefinementSession(id: string, sessionId: string, expectedVersion: number) {
    const response = await this.client.cancelRefinementSession({ params: { id, sessionId }, body: { expectedVersion } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RefineryResponse.parse(response.body).data;
  }
  async getIngestionJob(id: string, jobId: string) {
    const response = await this.client.getIngestionJob({ params: { id, jobId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return IngestionJobResponse.parse(response.body).data;
  }
  async getIngestionOutput(id: string, jobId: string) {
    const response = await this.client.getIngestionOutput({ params: { id, jobId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return IngestionOutputResponse.parse(response.body).data;
  }
  async runIngestionJob(id: string, jobId: string) {
    const response = await this.client.runIngestionJob({ params: { id, jobId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return IngestionJobResponse.parse(response.body).data;
  }
  async retryIngestionJob(id: string, jobId: string) {
    const response = await this.client.retryIngestionJob({ params: { id, jobId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return IngestionJobResponse.parse(response.body).data;
  }
  async cancelIngestionJob(id: string, jobId: string) {
    const response = await this.client.cancelIngestionJob({ params: { id, jobId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return IngestionJobResponse.parse(response.body).data;
  }

  async listQuickNotes(id: string) {
    const response = await this.client.listQuickNotes({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return QuickNotesResponse.parse(response.body).data;
  }

  async getQuickNote(id: string, noteId: string) {
    const response = await this.client.getQuickNote({ params: { id, noteId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return QuickNoteResponse.parse(response.body).data;
  }

  async createQuickNote(id: string, input: z.infer<typeof QuickNoteInput>) {
    const response = await this.client.createQuickNote({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return QuickNoteResponse.parse(response.body).data;
  }

  async updateQuickNote(id: string, noteId: string, input: z.infer<typeof UpdateQuickNoteInput>) {
    const response = await this.client.updateQuickNote({ params: { id, noteId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return QuickNoteResponse.parse(response.body).data;
  }

  async archiveQuickNote(id: string, noteId: string, input: z.infer<typeof ArchiveQuickNoteInput>) {
    const response = await this.client.archiveQuickNote({ params: { id, noteId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return QuickNoteResponse.parse(response.body).data;
  }

  async promoteQuickNote(id: string, noteId: string, input: z.infer<typeof PromoteQuickNoteInput>) {
    const response = await this.client.promoteQuickNote({ params: { id, noteId }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentResponse.parse(response.body).data;
  }

  async createCollection(id: string, input: z.infer<typeof CollectionInput>) {
    const response = await this.client.createCollection({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return CollectionResponse.parse(response.body).data;
  }

  async updateCollection(id: string, collectionId: string, input: z.infer<typeof CollectionInput>) {
    const response = await this.client.updateCollection({ params: { id, collectionId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return CollectionResponse.parse(response.body).data;
  }

  async archiveCollection(id: string, collectionId: string) {
    const response = await this.client.archiveCollection({ params: { id, collectionId }, body: {} });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return CollectionResponse.parse(response.body).data;
  }

  async listDocuments(id: string) {
    const response = await this.client.listDocuments({ params: { id } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentsResponse.parse(response.body).data;
  }

  async createDocument(id: string, input: z.infer<typeof CreateDocumentInput>) {
    const response = await this.client.createDocument({ params: { id }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentResponse.parse(response.body).data;
  }

  async saveDocument(id: string, documentId: string, input: z.infer<typeof SaveDocumentInput>) {
    const response = await this.client.saveDocument({ params: { id, documentId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentResponse.parse(response.body).data;
  }

  async listDocumentRevisions(id: string, documentId: string) {
    const response = await this.client.listDocumentRevisions({ params: { id, documentId } });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return RevisionsResponse.parse(response.body).data;
  }

  async restoreDocument(id: string, documentId: string, input: z.infer<typeof RestoreDocumentInput>) {
    const response = await this.client.restoreDocument({ params: { id, documentId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentResponse.parse(response.body).data;
  }

  async archiveDocument(id: string, documentId: string, input: z.infer<typeof ArchiveDocumentInput>) {
    const response = await this.client.archiveDocument({ params: { id, documentId }, body: input });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DocumentResponse.parse(response.body).data;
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

  async listMembers(id: string, signal?: AbortSignal) {
    const response = await this.client.listMembers({ params: { id }, ...(signal && { fetchOptions: { signal } }) });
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

  async listAuditEvents(query: z.output<typeof apiContract.listAuditEvents.query>, signal?: AbortSignal) {
    const response = await this.client.listAuditEvents({ query, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuditEventsResponse.parse(response.body).data;
  }

  async getAuditEvent(id: string, workspaceId?: string, signal?: AbortSignal) {
    const response = await this.client.getAuditEvent({ params: { id }, query: workspaceId ? { workspaceId } : {}, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AuditEventResponse.parse(response.body).data;
  }

  async listAgents(workspaceId: string, signal?: AbortSignal): Promise<Agent[]> {
    const response = await this.client.listAgents({ params: { id: workspaceId }, ...(signal && { fetchOptions: { signal } }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return AgentsResponse.parse(response.body).data;
  }

  async createAgent(workspaceId: string, input: CreateAgentInputType): Promise<Agent> {
    const response = await this.client.createAgent({ params: { id: workspaceId }, body: input });
    if (response.status !== 201) throw new AgentContextApiError(ApiError.parse(response.body));
    return AgentResponse.parse(response.body).data;
  }

  async reset(pin: import("@agentcontext/contracts").ControlVersion): Promise<void> {
    const response = await this.client.resetDemo({ body: pin });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }

  async listDemoScenarios(signal?: AbortSignal) {
    const response = await this.client.listDemoScenarios({ ...(signal && { fetchOptions:{signal} }) });
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DemoScenariosResponse.parse(response.body).data;
  }

  async changeScenarioLab(body: import("@agentcontext/contracts").LabChange) {
    const response = await this.client.changeScenarioLab({body});
    if (response.status !== 200) throw new AgentContextApiError(ApiError.parse(response.body));
    return DemoScenariosResponse.parse(response.body).data;
  }

  async loadDemoScenario(id: string, pin: import("@agentcontext/contracts").ControlVersion): Promise<void> {
    const response = await this.client.loadDemoScenario({ params: { id }, body: pin });
    if (response.status !== 204) throw new AgentContextApiError(ApiError.parse(response.body));
  }
}
