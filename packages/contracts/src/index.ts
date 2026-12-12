import { TimestampDto } from "./timestamp";
import { GitHubRepositoryInvestigation } from "./github-reads";
import { GitHubManagedStatus, GitHubManagementCommand, GitHubManagementListQuery, GitHubManagementOutcome,
  GitHubManagementPage, GitHubManagementParams, GitHubManagementScope, GitHubPatSubmission } from "./github-management";
import { githubSetupCreate } from "./github-setup";
export * from "./github-management";

import { AgentCatalogDto, KnowledgeOptionsDto, LifecycleChangeDto, ManagementReadinessDto, PrivateSelectionDto, ProfileDetailDto, ProfileProposalDto, SkillProposalDto } from "./agent-management";
import { AgentProfileDto, SkillDefinitionDto, VersionedReferenceDto } from "./agent-composition";
export * from "./agent-management";
export * from "./skill-authoring";
import { AuthoringStartDto, AuthoringSessionDto, AuthoringChangeDto } from "./skill-authoring";
export * from "./agent-template";
import { TemplateConfigurationDto, TemplateDetailDto, TemplateListDto, TemplatePublicationDto, TemplateValidationDto } from "./agent-template";
export * from "./trigger";
export * from "./agent-task";
export * from "./task-monitoring";
export * from "./task-monitoring-evidence";
import { ConversationNotificationPageDto, NotificationConversationDto, TaskInteractionOriginDto, NotificationListQueryDto, NotificationPageDto, TaskNotificationDto } from "./task-monitoring";
export { serializeReport } from "./report-export";
import { AgentTaskVersionDto, AgentTaskInspectionDto, TaskReviewDto, TaskReviewReceiptDto, TaskCreateDto, TaskCreationReceiptDto, TaskInspectionListDto, TaskOptionsDto,
  TaskVersionDto, TaskLifecycleDto, TaskRunNowDto, TaskWebhookDto, TaskRunDto, ReviewTaskBackgroundDto, ConfirmTaskBackgroundDto,
  TaskBackgroundReviewReceiptDto, TaskBackgroundConsentReceiptDto, TaskCommandDto } from "./agent-task";
import { taskLimits } from "@agentcontext/domain";
export * from "./scout";
export * from "./artifact";
import { ArtifactDto, ArtifactCaptureDto, ArtifactReceiptDto, ArtifactExactDto, ArtifactVersionDto, ArtifactIdDto, ReportExportRequestDto, ReportDownloadDto } from "./artifact";
import { TriggerRevisionDto } from "./trigger";
import { artifactLimits } from "@agentcontext/domain";
import { ScoutConfiguredDto, ScoutConfigureDto, ScoutInspectionDto } from "./scout";
import { TriggerIdDto, TriggerDto, TriggerInspectionDto, TriggerCreateDto, TriggerOptionsDto, TriggerVersionInputDto, TriggerLifecycleDto, OccurrenceDto, WebhookEventDto } from "./trigger";
export * from "./agent-evaluation";
import { AgentDatasetInputDto, AgentDatasetDto, AgentDatasetVersionInputDto, AgentEvalSubmitDto, AgentEvalRunDto, AgentComparisonDto, AgentComparisonQuery } from "./agent-evaluation";
import { JiraTaskResultDto } from "./jira-write";
import { LambdaMonitoringResultDto } from "./lambda-scout";
import { RunStartDto, RunPageDto, RunSummaryDto, RunInputDto, CursorDto } from "./execution-experience";
import { TracePageDto, TraceCursorDto } from "./execution-trace";
export * from "./execution-trace";
export * from "./execution-experience";
import { KnowledgeAnswerDto } from "./knowledge-assistant";
import { CreateExecutionInputDto, ExecutionStatusDto, ExecutionFailureCodeDto } from "./execution";
import { InvestigationReportDto } from "./investigation";
import { initContract } from "@agentcontext/rest-core";
import { z } from "zod";
import { DemoPrincipals } from "@agentcontext/domain";
import { AgentArchetype, AgentStatus } from "./agent-composition";
import {
  AddMemberInput, AddMemberResponse, AuthSessionResponse, ChangePasswordInput, CreateWorkspaceInput,
  AuditEventResponse, AuditEventsResponse, AuditQuery, CreateGrantInput, CurrentUserResponse, DecisionResponse,
  EvaluatePermissionInput, GovernanceOverviewResponse, GrantResponse, GrantsResponse, LoginInput, MembersResponse,
  PermissionsResponse, ResetCredentialResponse, UpdateMemberInput, UpdateUserInput, UpdateWorkspaceInput,
  UsersResponse, WorkspaceResponse, WorkspacesResponse, OrganisationConnectorPolicyResponse, UpdateOrganisationConnectorPolicyInput,
  OrganisationPublicationPolicyResponse, UpdateOrganisationPublicationPolicyInput, UpdateWorkspacePublicationPolicyInput, WorkspacePublicationPolicyResponse
} from "./identity";
import {
  ArchiveDocumentInput, CollectionInput, CollectionResponse, CollectionsResponse, CreateDocumentInput,
  DocumentResponse, DocumentsResponse, RestoreDocumentInput, RevisionsResponse, SaveDocumentInput
} from "./knowledge";
import {
  ArchiveQuickNoteInput, PromoteQuickNoteInput, QuickNoteInput, QuickNoteResponse, QuickNotesResponse, UpdateQuickNoteInput,
  ConnectorCreateInput, ConnectorUpdateInput, ConnectorResponse, ConnectorsResponse, ConnectorTestResponse,
  OrganisationConnectorResponse, OrganisationConnectorsResponse, ConnectorShareInput, ConnectorShareResponse,
  KnowledgeSourceInput, KnowledgeSourceResponse, KnowledgeSourcesResponse, SourcePreviewResponse, SourceSnapshotsResponse, SourceSyncResponse,
  IngestionJobResponse, IngestionJobsResponse, IngestionOutputResponse, RefineryCreateInput, RefineryAnswerInput,
  RefineryDraftInput, RefineryVersionInput, RefineryAssessmentInput, RefineryResponse, RefineriesResponse,
  RefineryConversionInput,
  PublicationReviewResponse, PublicationReviewsResponse, PublicationsResponse, SubmitPublicationReviewInput,
  PublicationReviewVersionInput, PublicationChangeRequestInput, PublicationResponse,
  AuthorizePublicationReviewerInput, ProtectedPublicationProjectionResponse,
  RetrievalInput, RetrievalResponse,
  KnowledgeCitationResponse,
  KnowledgeFreshnessResponse,
  EvaluationDatasetInput, EvaluationDatasetResponse, EvaluationDatasetsResponse,
  EvaluationDatasetUpdateInput, EvaluationDatasetVersionParams,
  EvaluationRunInput, EvaluationRunResponse, EvaluationRunsResponse
} from "./knowledge-resources";

export * from "./identity";
export * from "./knowledge";
export * from "./knowledge-resources";
export * from "./tool-policy";
export * from "./approval";
import { ApprovalSummaryDto, ApprovalDetailDto, ResolveApprovalDto, ApprovalParams } from "./approval";
import { maxWorkspaceApprovals } from "@agentcontext/domain";
import { JiraPolicyScopeDto, ToolPermissionPolicyDto, ToolPolicyInputDto, ToolPolicyItemParams, ToolPolicyParams, ToolPolicyUpdateDto,
  ToolPolicyLifecycleDto, ToolPolicyRetireDto, ToolPolicyRetirementDto } from "./tool-policy";
import { maxWorkspaceToolPolicies } from "@agentcontext/domain";
export * from "./aws-connector";
export * from "./connector-governance";
export * from "./connector-management";
import { GroupChangeInput, ResourceLibraryDto, MigrationAssessmentInput, MigrationDecisionInput, MigrationPlanDto } from "./connector-management";
import { ConnectorGovernanceDto, CreateConnectorGrantInput, ConnectorRevisionInput } from "./connector-governance";
import { AwsSummaryDto, AwsManagementDto, AwsDiscoveryDto, AwsShareDto, AwsSettingsDto, AwsIndependentInput, AwsOperationInput, AwsShareInput } from "./aws-connector";
import { AwsSetupArtifact, AwsSetupChange, AwsSetupCreate, AwsSetupListQuery, AwsSetupPage, AwsSetupParameters,
  AwsSetupRevision, AwsSetupStatus } from "./aws-connector";

export { AgentArchetype, AgentStatus };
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
  mode: z.enum(["mock", "simulated", "live"]),
  timestamp: TimestampDto,
  qa: QaRuntimeHealth.optional()
}).strict();

export const ErrorDetails = z.record(z.string(), z.unknown()).optional();
export const ApiError = z.object({
  code: z.enum(["BAD_REQUEST", "UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "PAYLOAD_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE", "TOO_MANY_REQUESTS", "INTERNAL"]),
  message: z.string(),
  requestId: z.string(),
  details: ErrorDetails
}).strict();
export const AgentsResponse = z.object({ data: z.array(AgentDto) }).strict();
export const AgentResponse = z.object({ data: AgentDto }).strict();
export const ResetInput = z.object({}).strict();
export * from "./scenario-lab";
import { ControlPin, DemoScenariosResponse, LabCommand, QaFixtureContextResponse, QaRuntimeHealth } from "./scenario-lab";
export const WorkspaceParams = z.object({ id: z.string().min(1) }).strict();
export const AgentParams = WorkspaceParams.extend({ agentId: z.string().min(1) }).strict();
export const MemberParams = WorkspaceParams.extend({ memberId: z.string().min(1) }).strict();
export const GrantParams = WorkspaceParams.extend({ grantId: z.string().min(1) }).strict();
export const CollectionParams = WorkspaceParams.extend({ collectionId: z.string().min(1).max(128) }).strict();
export const DocumentParams = WorkspaceParams.extend({ documentId: z.string().min(1).max(128) }).strict();
export const QuickNoteParams = WorkspaceParams.extend({ noteId: z.string().min(1).max(128) }).strict();
export const ConnectorParams = WorkspaceParams.extend({ connectorId: z.string().min(1).max(128) }).strict();
export const SourceParams = WorkspaceParams.extend({ sourceId: z.string().min(1).max(128) }).strict();
export const IngestionJobParams = WorkspaceParams.extend({ jobId: z.string().min(1).max(128) }).strict();
export const RefineryParams = WorkspaceParams.extend({ sessionId: z.string().min(1).max(128) }).strict();
export const PublicationReviewParams = WorkspaceParams.extend({ reviewId: z.string().min(1).max(128) }).strict();
export const PublicationParams = DocumentParams.extend({ publicationId: z.string().min(1).max(128) }).strict();
export const CitationParams = DocumentParams.extend({
  revisionId: z.string().min(1).max(128), chunkId: z.string().min(1).max(128)
}).strict();

export type Agent = z.infer<typeof AgentDto>;
export type CreateAgentInputType = z.infer<typeof CreateAgentInput>;
export type ApiErrorType = z.infer<typeof ApiError>;
export type HealthResponseType = z.infer<typeof HealthResponse>;

const c = initContract();
const knowledgeErrors = {
  400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError
};

const governanceResponse = z.object({ data: ConnectorGovernanceDto }).strict();
const libraryResponse = z.object({ data: ResourceLibraryDto }).strict();
const migrationResponse = z.object({ data: MigrationPlanDto }).strict();
const migrationParams = WorkspaceParams.extend({ planId: z.string().min(1).max(128) }).strict();
const connectorGovernanceContract = c.router({
  resourceLibrary: { method: "GET", path: "/api/v1/workspaces/:id/resource-groups", pathParams: WorkspaceParams,
    responses: { 200: libraryResponse, ...knowledgeErrors }, summary: "Discover groups and currently eligible members" },
  changeResourceGroup: { method: "POST", path: "/api/v1/workspaces/:id/resource-groups", pathParams: WorkspaceParams, body: GroupChangeInput,
    responses: { 200: libraryResponse, ...knowledgeErrors }, summary: "Create, edit or archive a resource group" },
  assessMigration: { method: "POST", path: "/api/v1/workspaces/:id/connector-migrations", pathParams: WorkspaceParams, body: MigrationAssessmentInput,
    responses: { 201: migrationResponse, ...knowledgeErrors }, summary: "Prepare a reviewed connector mode migration" },
  inspectMigration: { method: "GET", path: "/api/v1/workspaces/:id/connector-migrations/:planId", pathParams: migrationParams,
    responses: { 200: migrationResponse, ...knowledgeErrors }, summary: "Recover this migration attempt" },
  decideMigration: { method: "POST", path: "/api/v1/workspaces/:id/connector-migrations/:planId", pathParams: migrationParams, body: MigrationDecisionInput,
    responses: { 200: migrationResponse, ...knowledgeErrors }, summary: "Confirm or cancel the reviewed migration" },
  inspectConnectorGovernance: { method: "GET", path: "/api/v1/workspaces/:id/connectors/:connectorId/governance", pathParams: ConnectorParams,
    responses: { 200: governanceResponse, ...knowledgeErrors }, summary: "Inspect personal credential access" },
  createConnectorGrant: { method: "POST", path: "/api/v1/workspaces/:id/connectors/:connectorId/governance/grants", pathParams: ConnectorParams, body: CreateConnectorGrantInput,
    responses: { 201: governanceResponse, ...knowledgeErrors }, summary: "Delegate an exact scope or consent to background use" },
  revokeConnectorGrant: { method: "POST", path: "/api/v1/workspaces/:id/connectors/:connectorId/governance/grants/:grantId/revoke",
    pathParams: ConnectorParams.extend({ grantId: z.string().min(1).max(128) }), body: ConnectorRevisionInput,
    responses: { 200: governanceResponse, ...knowledgeErrors }, summary: "Revoke one personal credential grant" },
  revokeConnectorCredential: { method: "POST", path: "/api/v1/workspaces/:id/connectors/:connectorId/governance/revoke", pathParams: ConnectorParams, body: ConnectorRevisionInput,
    responses: { 200: governanceResponse, ...knowledgeErrors }, summary: "Retire the current personal credential version" }
});

const triggerParams = WorkspaceParams.extend({ triggerId: TriggerIdDto });
const taskParams = WorkspaceParams.extend({ taskId: TriggerIdDto });
const taskOccurrenceReceipt = z.object({ runId: TriggerIdDto, occurrenceId: TriggerIdDto, taskVersionId: TriggerIdDto }).strict();
const tasksPath = "/api/v1/workspaces/:id/tasks" as const;
const taskPath = `${tasksPath}/:taskId` as const;
const notificationsPath = "/api/v1/workspaces/:id/notifications" as const;
const notificationPath = `${notificationsPath}/:notificationId` as const;
const notificationParams = WorkspaceParams.extend({ notificationId: TriggerIdDto });
const notificationConversations = "/api/v1/workspaces/:id/notification-conversations" as const;
const conversationParams = WorkspaceParams.extend({ conversationId: TriggerIdDto });
const taskContract = c.router({
  listTaskNotifications: { method: "GET", path: notificationsPath, pathParams: WorkspaceParams, query: NotificationListQueryDto,
    responses: { 200: z.object({ data: NotificationPageDto }).strict(), ...knowledgeErrors }, summary: "List permitted task notifications and unread counts" },
  getTaskNotification: { method: "GET", path: notificationPath, pathParams: notificationParams,
    responses: { 200: z.object({ data: TaskNotificationDto }).strict(), ...knowledgeErrors }, summary: "Read protected notification and delivery history" },
  markTaskNotificationRead: { method: "POST", path: `${notificationPath}/read`, pathParams: notificationParams, body: z.object({}).strict(),
    responses: { 200: z.object({ data: TaskNotificationDto }).strict(), ...knowledgeErrors }, summary: "Mark an owned task notification read" },
  getInteractionDestination: { method: "GET", path: "/api/v1/workspaces/:id/agents/:agentId/notification-destination", pathParams: AgentParams,
    responses: { 200: z.object({ data: NotificationConversationDto.nullable() }).strict(), ...knowledgeErrors }, summary: "Find the authenticated user's destination for this agent interaction" },
  createNotificationConversation: { method: "POST", path: notificationConversations, pathParams: WorkspaceParams, body: z.object({ origin: TaskInteractionOriginDto.optional() }).strict(),
    responses: { 201: z.object({ data: NotificationConversationDto }).strict(), ...knowledgeErrors }, summary: "Create a private conversation destination for task notifications" },
  listConversationNotifications: { method: "GET", path: `${notificationConversations}/:conversationId/messages`, pathParams: conversationParams,
    query: NotificationListQueryDto.pick({ after: true }), responses: { 200: z.object({ data: ConversationNotificationPageDto }).strict(), ...knowledgeErrors },
    summary: "List current authorised task notification messages in a conversation" },
  deleteNotificationConversation: { method: "DELETE", path: `${notificationConversations}/:conversationId`, pathParams: conversationParams, body: c.noBody(),
    responses: { 200: z.object({ data: z.object({ changed: z.literal(true) }).strict() }).strict(), ...knowledgeErrors }, summary: "Delete a private task notification destination" },
  getTaskOptions: { method: "GET", path: `${tasksPath}/options`, pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: TaskOptionsDto }).strict(), ...knowledgeErrors }, summary: "Discover consent-scoped task configurations" },
  recoverTaskCreation: { method: "GET", path: `${tasksPath}/confirmations/:operationId`, pathParams: WorkspaceParams.extend({ operationId: TriggerIdDto }),
    responses: { 200: z.object({ data: TaskCreationReceiptDto.nullable() }).strict(), ...knowledgeErrors }, summary: "Look up an owned task by its original confirmation operation" },
  listTasks: { method: "GET", path: tasksPath, pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: TaskInspectionListDto }).strict(), ...knowledgeErrors }, summary: "List owned tasks" },
  reviewTask: { method: "POST", path: `${tasksPath}/review`, pathParams: WorkspaceParams, body: TaskReviewDto,
    responses: { 200: z.object({ data: TaskReviewReceiptDto }).strict(), ...knowledgeErrors },
    summary: "Review task eligibility, composition, and effective execution input" },
  createTask: { method: "POST", path: tasksPath, pathParams: WorkspaceParams, body: TaskCreateDto,
    responses: { 201: z.object({ data: TaskCreationReceiptDto }).strict(), ...knowledgeErrors }, summary: "Commit an explicitly confirmed task" },
  getTask: { method: "GET", path: taskPath, pathParams: taskParams,
    responses: { 200: z.object({ data: AgentTaskInspectionDto }).strict(), ...knowledgeErrors }, summary: "Inspect an owned task" },
  listTaskVersions: { method: "GET", path: `${taskPath}/versions`, pathParams: taskParams,
    responses: { 200: z.object({ data: z.array(AgentTaskVersionDto).max(taskLimits.versions) }).strict(), ...knowledgeErrors }, summary: "List readable task versions" },
  versionTask: { method: "POST", path: `${taskPath}/versions`, pathParams: taskParams, body: TaskVersionDto,
    responses: { 200: z.object({ data: z.object({ changed: z.literal(true) }).strict() }).strict(), ...knowledgeErrors }, summary: "Save a reviewed replacement task version" },
  changeTaskLifecycle: { method: "POST", path: `${taskPath}/lifecycle`, pathParams: taskParams, body: TaskLifecycleDto,
    responses: { 200: z.object({ data: z.object({ changed: z.literal(true) }).strict() }).strict(), ...knowledgeErrors }, summary: "Pause, resume or cancel an owned task" },
  reviewTaskBackground: { method: "POST", path: `${taskPath}/background-consent/review`, pathParams: taskParams, body: ReviewTaskBackgroundDto,
    responses: { 200: z.object({ data: TaskBackgroundReviewReceiptDto }).strict(), ...knowledgeErrors }, summary: "Review exact owner-approved background scope" },
  confirmTaskBackground: { method: "POST", path: `${taskPath}/background-consent`, pathParams: taskParams, body: ConfirmTaskBackgroundDto,
    responses: { 200: z.object({ data: TaskBackgroundConsentReceiptDto }).strict(), ...knowledgeErrors }, summary: "Confirm a previously reviewed background grant" },
  revokeTaskBackground: { method: "POST", path: `${taskPath}/background-consent/revoke`, pathParams: taskParams, body: TaskCommandDto,
    responses: { 200: z.object({ data: z.object({ revoked: z.literal(true) }).strict() }).strict(), ...knowledgeErrors }, summary: "Withdraw the current task background grant" },
  runTaskNow: { method: "POST", path: `${taskPath}/run-now`, pathParams: taskParams, body: TaskRunNowDto,
    responses: { 202: z.object({ data: taskOccurrenceReceipt }).strict(), ...knowledgeErrors }, summary: "Request a background occurrence of the current task version" },
  listTaskRuns: { method: "GET", path: `${taskPath}/runs`, pathParams: taskParams,
    responses: { 200: z.object({ data: z.array(TaskRunDto).max(taskLimits.runs) }).strict(), ...knowledgeErrors }, summary: "List permitted task runs and execution correlations" },
  simulateTaskWebhook: { method: "POST", path: "/api/v1/demo/workspaces/:id/tasks/:taskId/webhook", pathParams: taskParams, body: TaskWebhookDto,
    responses: { 202: z.object({ data: taskOccurrenceReceipt }).strict(), ...knowledgeErrors }, summary: "Submit an owner-authenticated simulated task event" }
});
const mutationReceipt = z.object({ changed: z.literal(true) }).strict();
const artifactParams = WorkspaceParams.extend({ artifactId: ArtifactIdDto }).strict();
const exactArtifactParams = artifactParams.extend({ version: z.string().regex(/^[1-9][0-9]?$/u) });
const artifactContract = c.router({
  listArtifacts: { method: "GET", path: "/api/v1/workspaces/:id/artifacts", pathParams: WorkspaceParams,
    query: z.object({ after: artifactParams.shape.artifactId.optional() }).strict(),
    responses: { 200: z.object({ data: z.object({ items: z.array(ArtifactDto).max(artifactLimits.page), next: artifactParams.shape.artifactId.nullable() }).strict() }).strict(), ...knowledgeErrors }, summary: "Page through eligible snapshots" },
  captureArtifact: { method: "POST", path: "/api/v1/workspaces/:id/artifacts/capture", pathParams: WorkspaceParams,
    body: ArtifactCaptureDto, responses: { 201: z.object({ data: ArtifactReceiptDto }).strict(), ...knowledgeErrors }, summary: "Capture an eligible source version" },
  inspectArtifact: { method: "GET", path: "/api/v1/workspaces/:id/artifacts/:artifactId", pathParams: artifactParams,
    responses: { 200: z.object({ data: ArtifactDto }).strict(), ...knowledgeErrors }, summary: "Inspect eligible artifact metadata" },
  listArtifactVersions: { method: "GET", path: "/api/v1/workspaces/:id/artifacts/:artifactId/versions", pathParams: artifactParams,
    responses: { 200: z.object({ data: z.array(ArtifactVersionDto).max(artifactLimits.versions) }).strict(), ...knowledgeErrors }, summary: "List eligible immutable versions" },
  readArtifactVersion: { method: "GET", path: "/api/v1/workspaces/:id/artifacts/:artifactId/versions/:version",
    pathParams: exactArtifactParams,
    responses: { 200: z.object({ data: ArtifactExactDto }).strict(), ...knowledgeErrors }, summary: "Read an exact protected snapshot and its provenance" },
  exportArtifactVersion: { method: "POST", path: "/api/v1/workspaces/:id/artifacts/:artifactId/versions/:version/export",
    pathParams: exactArtifactParams, body: ReportExportRequestDto,
    responses: { 200: z.object({ data: ReportDownloadDto }).strict(), ...knowledgeErrors }, summary: "Prepare an audited download of the exact eligible report version" },
  archiveArtifact: { method: "POST", path: "/api/v1/workspaces/:id/artifacts/:artifactId/archive", pathParams: artifactParams,
    body: TriggerRevisionDto, responses: { 200: z.object({ data: mutationReceipt }).strict(), ...knowledgeErrors }, summary: "Archive an owned artifact at a management revision" }
});
const triggerContract = c.router({
  configureScout: { method: "POST", path: "/api/v1/workspaces/:id/triggers/:triggerId/scout/versions", pathParams: triggerParams,
    body: ScoutConfigureDto, responses: { 201: z.object({ data: ScoutConfiguredDto }).strict(), ...knowledgeErrors }, summary: "Pin a Scout monitoring configuration" },
  inspectScout: { method: "GET", path: "/api/v1/workspaces/:id/triggers/:triggerId/scout", pathParams: triggerParams,
    query: z.object({ scope: z.literal("current").optional() }).strict(),
    responses: { 200: z.object({ data: ScoutInspectionDto }).strict(), ...knowledgeErrors }, summary: "Inspect authorised Scout history or its current version" },
  listTriggers: { method: "GET", path: "/api/v1/workspaces/:id/triggers", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: z.array(TriggerInspectionDto).max(128) }).strict(), ...knowledgeErrors }, summary: "List eligible triggers" },
  getTriggerOptions: { method: "GET", path: "/api/v1/workspaces/:id/triggers/options", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: TriggerOptionsDto }).strict(), ...knowledgeErrors }, summary: "Select an eligible exact background binding" },
  createTrigger: { method: "POST", path: "/api/v1/workspaces/:id/triggers", pathParams: WorkspaceParams, body: TriggerCreateDto,
    responses: { 201: z.object({ data: TriggerDto }).strict(), ...knowledgeErrors }, summary: "Create a read-only trigger" },
  getTrigger: { method: "GET", path: "/api/v1/workspaces/:id/triggers/:triggerId", pathParams: triggerParams,
    responses: { 200: z.object({ data: TriggerInspectionDto }).strict(), ...knowledgeErrors }, summary: "Inspect a trigger" },
  versionTrigger: { method: "POST", path: "/api/v1/workspaces/:id/triggers/:triggerId/versions", pathParams: triggerParams, body: TriggerVersionInputDto,
    responses: { 200: z.object({ data: mutationReceipt }).strict(), ...knowledgeErrors }, summary: "Append an immutable configuration" },
  changeTriggerLifecycle: { method: "POST", path: "/api/v1/workspaces/:id/triggers/:triggerId/lifecycle", pathParams: triggerParams, body: TriggerLifecycleDto,
    responses: { 200: z.object({ data: mutationReceipt }).strict(), ...knowledgeErrors }, summary: "Pause, resume or cancel a trigger" },
  listTriggerOccurrences: { method: "GET", path: "/api/v1/workspaces/:id/triggers/:triggerId/occurrences", pathParams: triggerParams,
    responses: { 200: z.object({ data: z.array(OccurrenceDto).max(256) }).strict(), ...knowledgeErrors }, summary: "Inspect occurrence history" },
  simulateTriggerWebhook: { method: "POST", path: "/api/v1/workspaces/:id/triggers/:triggerId/webhook", pathParams: triggerParams, body: WebhookEventDto,
    responses: { 202: z.object({ data: z.object({ occurrenceId: TriggerIdDto }).strict() }).strict(), ...knowledgeErrors }, summary: "Submit an owner-authenticated simulated event" }
});

const agentEvaluationParams = WorkspaceParams.extend({ evaluationId: AgentEvalSubmitDto.shape.executionId });
const agentEvaluationContract = c.router({
  listAgentDatasets: { method: "GET", path: "/api/v1/workspaces/:id/agent-evaluations/datasets", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: z.array(AgentDatasetDto).max(128) }).strict(), ...knowledgeErrors }, summary: "List eligible agent evaluation datasets" },
  createAgentDataset: { method: "POST", path: "/api/v1/workspaces/:id/agent-evaluations/datasets", pathParams: WorkspaceParams, body: AgentDatasetInputDto,
    responses: { 201: z.object({ data: AgentDatasetDto }).strict(), ...knowledgeErrors }, summary: "Create a retrospective agent evaluation dataset" },
  listAgentDatasetVersions: { method: "GET", path: "/api/v1/workspaces/:id/agent-evaluations/datasets/:datasetId/versions", pathParams: EvaluationDatasetVersionParams,
    responses: { 200: z.object({ data: z.array(AgentDatasetDto).max(128) }).strict(), ...knowledgeErrors }, summary: "Inspect immutable eligible dataset versions" },
  createAgentDatasetVersion: { method: "POST", path: "/api/v1/workspaces/:id/agent-evaluations/datasets/:datasetId/versions", pathParams: EvaluationDatasetVersionParams, body: AgentDatasetVersionInputDto,
    responses: { 201: z.object({ data: AgentDatasetDto }).strict(), ...knowledgeErrors }, summary: "Append an immutable agent dataset version" },
  submitAgentEvaluation: { method: "POST", path: "/api/v1/workspaces/:id/agent-evaluations/runs", pathParams: WorkspaceParams, body: AgentEvalSubmitDto,
    responses: { 201: z.object({ data: AgentEvalRunDto }).strict(), ...knowledgeErrors }, summary: "Evaluate an eligible terminal execution" },
  listAgentEvaluations: { method: "GET", path: "/api/v1/workspaces/:id/agent-evaluations/runs", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: z.array(AgentEvalRunDto).max(256) }).strict(), ...knowledgeErrors }, summary: "List eligible historical agent evaluations" },
  getAgentEvaluation: { method: "GET", path: "/api/v1/workspaces/:id/agent-evaluations/runs/:evaluationId", pathParams: agentEvaluationParams,
    responses: { 200: z.object({ data: AgentEvalRunDto }).strict(), ...knowledgeErrors }, summary: "Inspect a protected agent evaluation" },
  compareAgentEvaluations: { method: "GET", path: "/api/v1/workspaces/:id/agent-evaluations/runs/:evaluationId/compare/:candidateId", pathParams: agentEvaluationParams.extend({ candidateId: AgentEvalSubmitDto.shape.executionId }),
    query: AgentComparisonQuery, responses: { 200: z.object({ data: AgentComparisonDto }).strict(), ...knowledgeErrors }, summary: "Compare two eligible agent evaluations" }
});

const publicationContract = c.router({
  searchKnowledge: {
    method: "POST", path: "/api/v1/workspaces/:id/search", pathParams: WorkspaceParams,
    body: RetrievalInput, responses: { 200: RetrievalResponse, ...knowledgeErrors },
    summary: "Retrieve published knowledge with citations"
  },
  getCitation: {
    method: "GET", path: "/api/v1/workspaces/:id/documents/:documentId/revisions/:revisionId/chunks/:chunkId/citation",
    pathParams: CitationParams, responses: { 200: KnowledgeCitationResponse, ...knowledgeErrors },
    summary: "Retrieve an exact published citation subject to current access"
  },
  getKnowledgeFreshness: {
    method: "GET", path: "/api/v1/workspaces/:id/knowledge/freshness", pathParams: WorkspaceParams,
    responses: { 200: KnowledgeFreshnessResponse, ...knowledgeErrors },
    summary: "Source-aware freshness for accessible knowledge documents"
  },
  listEvaluationDatasets: {
    method: "GET", path: "/api/v1/workspaces/:id/evaluations/datasets", pathParams: WorkspaceParams,
    responses: { 200: EvaluationDatasetsResponse, ...knowledgeErrors }, summary: "List evaluation datasets"
  },
  createEvaluationDataset: {
    method: "POST", path: "/api/v1/workspaces/:id/evaluations/datasets", pathParams: WorkspaceParams,
    body: EvaluationDatasetInput, responses: { 201: EvaluationDatasetResponse, ...knowledgeErrors },
    summary: "Create an immutable evaluation dataset"
  },
  listEvaluationDatasetVersions: {
    method: "GET", path: "/api/v1/workspaces/:id/evaluations/datasets/:datasetId/versions",
    pathParams: EvaluationDatasetVersionParams, responses: { 200: EvaluationDatasetsResponse, ...knowledgeErrors },
    summary: "List accessible immutable evaluation dataset versions"
  },
  updateEvaluationDataset: {
    method: "PUT", path: "/api/v1/workspaces/:id/evaluations/datasets/:datasetId",
    pathParams: EvaluationDatasetVersionParams, body: EvaluationDatasetUpdateInput,
    responses: { 200: EvaluationDatasetResponse, ...knowledgeErrors },
    summary: "Create a new immutable version of an evaluation dataset"
  },
  listEvaluationRuns: {
    method: "GET", path: "/api/v1/workspaces/:id/evaluations/runs", pathParams: WorkspaceParams,
    responses: { 200: EvaluationRunsResponse, ...knowledgeErrors }, summary: "List evaluation runs"
  },
  runEvaluation: {
    method: "POST", path: "/api/v1/workspaces/:id/evaluations/runs", pathParams: WorkspaceParams,
    body: EvaluationRunInput, responses: { 201: EvaluationRunResponse, ...knowledgeErrors },
    summary: "Run a deterministic retrieval evaluation"
  },
  listPublicationReviews: {
    method: "GET", path: "/api/v1/workspaces/:id/publication-reviews", pathParams: WorkspaceParams,
    responses: { 200: PublicationReviewsResponse, ...knowledgeErrors }, summary: "List accessible publication reviews"
  },
  submitPublicationReview: {
    method: "POST", path: "/api/v1/workspaces/:id/documents/:documentId/review", pathParams: DocumentParams, body: SubmitPublicationReviewInput,
    responses: { 201: PublicationReviewResponse, ...knowledgeErrors }, summary: "Submit an immutable document revision for review"
  },
  getProtectedPublicationProjection: {
    method: "GET", path: "/api/v1/workspaces/:id/publication-reviews/:reviewId/projection", pathParams: PublicationReviewParams,
    responses: { 200: ProtectedPublicationProjectionResponse, ...knowledgeErrors }, summary: "Read the exact protected revision assigned for review"
  },
  authorizePublicationReviewer: {
    method: "POST", path: "/api/v1/workspaces/:id/publication-reviews/:reviewId/authorize", pathParams: PublicationReviewParams,
    body: AuthorizePublicationReviewerInput, responses: { 200: PublicationReviewResponse, ...knowledgeErrors },
    summary: "Authorize a named reviewer with current content entitlement"
  },
  revokePublicationReviewer: {
    method: "POST", path: "/api/v1/workspaces/:id/publication-reviews/:reviewId/revoke", pathParams: PublicationReviewParams,
    body: PublicationReviewVersionInput, responses: { 200: PublicationReviewResponse, ...knowledgeErrors },
    summary: "Revoke the assigned protected review authorization"
  },
  requestPublicationChanges: {
    method: "POST", path: "/api/v1/workspaces/:id/publication-reviews/:reviewId/request-changes",
    pathParams: PublicationReviewParams, body: PublicationChangeRequestInput,
    responses: { 200: PublicationReviewResponse, ...knowledgeErrors }, summary: "Request changes to a revision"
  },
  approvePublicationReview: {
    method: "POST", path: "/api/v1/workspaces/:id/publication-reviews/:reviewId/approve",
    pathParams: PublicationReviewParams, body: PublicationReviewVersionInput,
    responses: { 200: PublicationReviewResponse, ...knowledgeErrors }, summary: "Approve a specific revision"
  },
  publishReview: {
    method: "POST", path: "/api/v1/workspaces/:id/publication-reviews/:reviewId/publish",
    pathParams: PublicationReviewParams, body: PublicationReviewVersionInput,
    responses: { 200: PublicationReviewResponse, ...knowledgeErrors }, summary: "Publish an approved revision"
  },
  listDocumentPublications: {
    method: "GET", path: "/api/v1/workspaces/:id/documents/:documentId/publications", pathParams: DocumentParams,
    responses: { 200: PublicationsResponse, ...knowledgeErrors }, summary: "List authorised publication history"
  },
  archivePublication: {
    method: "POST", path: "/api/v1/workspaces/:id/documents/:documentId/publications/:publicationId/archive",
    pathParams: PublicationParams, body: ResetInput,
    responses: { 204: z.null(), ...knowledgeErrors }, summary: "Archive an active publication"
  },
  retryPublicationIndexing: {
    method: "POST", path: "/api/v1/workspaces/:id/documents/:documentId/publications/:publicationId/retry-indexing",
    pathParams: PublicationParams, body: ResetInput,
    responses: { 200: PublicationResponse, ...knowledgeErrors }, summary: "Resume publication indexing or install the selected retrieval generation"
  }
});

const policyContract = c.router({
  getOrganisationPublicationPolicy: {
    method: "GET", path: "/api/v1/organisation/publication-policy",
    responses: { 200: OrganisationPublicationPolicyResponse, ...knowledgeErrors }, summary: "Get organisation publication policy"
  },
  updateOrganisationPublicationPolicy: {
    method: "PATCH", path: "/api/v1/organisation/publication-policy", body: UpdateOrganisationPublicationPolicyInput,
    responses: { 200: OrganisationPublicationPolicyResponse, ...knowledgeErrors }, summary: "Update organisation publication policy"
  },
  updateWorkspacePublicationPolicy: {
    method: "PUT", path: "/api/v1/workspaces/:id/publication-policy", pathParams: WorkspaceParams, body: UpdateWorkspacePublicationPolicyInput,
    responses: { 200: WorkspacePublicationPolicyResponse, ...knowledgeErrors }, summary: "Update workspace publication policy"
  },
});

const existingContract = c.router({
  getOrganisationConnectorPolicy: {
    method: "GET", path: "/api/v1/organisation/connector-policy",
    responses: { 200: OrganisationConnectorPolicyResponse, ...knowledgeErrors }, summary: "Get organisation connector policy"
  },
  updateOrganisationConnectorPolicy: {
    method: "PATCH", path: "/api/v1/organisation/connector-policy", body: UpdateOrganisationConnectorPolicyInput,
    responses: { 200: OrganisationConnectorPolicyResponse, ...knowledgeErrors }, summary: "Update organisation connector policy"
  },
  listOrganisationConnectors: {
    method: "GET", path: "/api/v1/organisation/connectors",
    responses: { 200: OrganisationConnectorsResponse, ...knowledgeErrors }, summary: "List simulated organisation connectors"
  },
  createOrganisationConnector: {
    method: "POST", path: "/api/v1/organisation/connectors", body: ConnectorCreateInput,
    responses: { 201: OrganisationConnectorResponse, ...knowledgeErrors }, summary: "Create a simulated organisation connector"
  },
  saveOrganisationConnectorShare: {
    method: "PUT", path: "/api/v1/organisation/connectors/:connectorId/share",
    pathParams: z.object({ connectorId: z.string().min(1).max(128) }).strict(), body: ConnectorShareInput,
    responses: { 200: ConnectorShareResponse, ...knowledgeErrors }, summary: "Set a scoped connector share"
  },
  listConnectors: {
    method: "GET", path: "/api/v1/workspaces/:id/connectors", pathParams: WorkspaceParams,
    responses: { 200: ConnectorsResponse, ...knowledgeErrors }, summary: "List accessible simulated connectors"
  },
  createConnector: {
    method: "POST", path: "/api/v1/workspaces/:id/connectors", pathParams: WorkspaceParams, body: ConnectorCreateInput,
    responses: { 201: ConnectorResponse, ...knowledgeErrors }, summary: "Create a simulated connector"
  },
  updateConnector: {
    method: "PATCH", path: "/api/v1/workspaces/:id/connectors/:connectorId", pathParams: ConnectorParams, body: ConnectorUpdateInput,
    responses: { 200: ConnectorResponse, ...knowledgeErrors }, summary: "Update connector metadata"
  },
  testConnector: {
    method: "POST", path: "/api/v1/workspaces/:id/connectors/:connectorId/test", pathParams: ConnectorParams, body: ResetInput,
    responses: { 200: ConnectorTestResponse, ...knowledgeErrors }, summary: "Test a simulated connector"
  },
  disableConnector: {
    method: "POST", path: "/api/v1/workspaces/:id/connectors/:connectorId/disable", pathParams: ConnectorParams, body: ResetInput,
    responses: { 200: ConnectorResponse, ...knowledgeErrors }, summary: "Disable a connector"
  },
  listSources: {
    method: "GET", path: "/api/v1/workspaces/:id/sources", pathParams: WorkspaceParams,
    responses: { 200: KnowledgeSourcesResponse, ...knowledgeErrors }, summary: "List accessible knowledge sources"
  },
  getSource: {
    method: "GET", path: "/api/v1/workspaces/:id/sources/:sourceId", pathParams: SourceParams,
    responses: { 200: KnowledgeSourceResponse, ...knowledgeErrors }, summary: "Get a knowledge source"
  },
  createSource: {
    method: "POST", path: "/api/v1/workspaces/:id/sources", pathParams: WorkspaceParams, body: KnowledgeSourceInput,
    responses: { 201: KnowledgeSourceResponse, ...knowledgeErrors }, summary: "Create a knowledge source"
  },
  updateSource: {
    method: "PATCH", path: "/api/v1/workspaces/:id/sources/:sourceId", pathParams: SourceParams, body: KnowledgeSourceInput,
    responses: { 200: KnowledgeSourceResponse, ...knowledgeErrors }, summary: "Update a knowledge source"
  },
  previewSource: {
    method: "POST", path: "/api/v1/workspaces/:id/sources/preview", pathParams: WorkspaceParams, body: KnowledgeSourceInput,
    responses: { 200: SourcePreviewResponse, ...knowledgeErrors }, summary: "Preview a simulated source selection"
  },
  syncSource: {
    method: "POST", path: "/api/v1/workspaces/:id/sources/:sourceId/sync", pathParams: SourceParams, body: ResetInput,
    responses: { 200: SourceSyncResponse, ...knowledgeErrors }, summary: "Synchronize a knowledge source"
  },
  listSourceSnapshots: {
    method: "GET", path: "/api/v1/workspaces/:id/sources/:sourceId/snapshots", pathParams: SourceParams,
    responses: { 200: SourceSnapshotsResponse, ...knowledgeErrors }, summary: "List accessible immutable source snapshots"
  },
  listIngestionJobs: {
    method: "GET", path: "/api/v1/workspaces/:id/ingestion/jobs", pathParams: WorkspaceParams,
    responses: { 200: IngestionJobsResponse, ...knowledgeErrors }, summary: "List accessible ingestion jobs"
  },
  getIngestionJob: {
    method: "GET", path: "/api/v1/workspaces/:id/ingestion/jobs/:jobId", pathParams: IngestionJobParams,
    responses: { 200: IngestionJobResponse, ...knowledgeErrors }, summary: "Get an ingestion job"
  },
  getIngestionOutput: {
    method: "GET", path: "/api/v1/workspaces/:id/ingestion/jobs/:jobId/output", pathParams: IngestionJobParams,
    responses: { 200: IngestionOutputResponse, ...knowledgeErrors }, summary: "Get authorized ingestion output"
  },
  runIngestionJob: {
    method: "POST", path: "/api/v1/workspaces/:id/ingestion/jobs/:jobId/run", pathParams: IngestionJobParams, body: ResetInput,
    responses: { 200: IngestionJobResponse, ...knowledgeErrors }, summary: "Run a queued ingestion job"
  },
  retryIngestionJob: {
    method: "POST", path: "/api/v1/workspaces/:id/ingestion/jobs/:jobId/retry", pathParams: IngestionJobParams, body: ResetInput,
    responses: { 200: IngestionJobResponse, ...knowledgeErrors }, summary: "Retry a failed ingestion job"
  },
  cancelIngestionJob: {
    method: "POST", path: "/api/v1/workspaces/:id/ingestion/jobs/:jobId/cancel", pathParams: IngestionJobParams, body: ResetInput,
    responses: { 200: IngestionJobResponse, ...knowledgeErrors }, summary: "Cancel an ingestion job"
  },
  listRefinementSessions: {
    method: "GET", path: "/api/v1/workspaces/:id/refinement/sessions", pathParams: WorkspaceParams,
    responses: { 200: RefineriesResponse, ...knowledgeErrors }, summary: "List accessible refinement sessions"
  },
  createRefinementSession: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions", pathParams: WorkspaceParams, body: RefineryCreateInput,
    responses: { 201: RefineryResponse, ...knowledgeErrors }, summary: "Create a refinement session from an ingestion job"
  },
  getRefinementSession: {
    method: "GET", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId", pathParams: RefineryParams,
    responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Get a refinement session"
  },
  answerRefinementQuestion: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/answers", pathParams: RefineryParams, body: RefineryAnswerInput,
    responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Answer the current refinement question"
  },
  assessRefinementEvidence: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/assessments",
    pathParams: RefineryParams, body: RefineryAssessmentInput,
    responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Review refinement evidence, gaps or contradictions"
  },
  generateRefinementDraft: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/generate-draft", pathParams: RefineryParams, body: RefineryVersionInput,
    responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Generate an unpublished refinement draft"
  },
  editRefinementDraft: {
    method: "PUT", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/draft", pathParams: RefineryParams, body: RefineryDraftInput,
    responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Edit an unpublished refinement draft"
  },
  reviewRefinementDraft: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/complete", pathParams: RefineryParams, body: RefineryVersionInput,
    responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Submit a refinement draft for review"
  },
  convertRefinementSession: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/convert",
    pathParams: RefineryParams, body: RefineryConversionInput,
    responses: { 201: DocumentResponse, ...knowledgeErrors }, summary: "Convert a reviewed refinery draft to an immutable document draft"
  },
  cancelRefinementSession: {
    method: "POST", path: "/api/v1/workspaces/:id/refinement/sessions/:sessionId/cancel", pathParams: RefineryParams,
    body: RefineryVersionInput, responses: { 200: RefineryResponse, ...knowledgeErrors }, summary: "Cancel a refinement session"
  },
  listQuickNotes: {
    method: "GET", path: "/api/v1/workspaces/:id/notes", pathParams: WorkspaceParams,
    responses: { 200: QuickNotesResponse, ...knowledgeErrors }, summary: "List accessible quick notes"
  },
  createQuickNote: {
    method: "POST", path: "/api/v1/workspaces/:id/notes", pathParams: WorkspaceParams, body: QuickNoteInput,
    responses: { 201: QuickNoteResponse, ...knowledgeErrors }, summary: "Create a quick note"
  },
  getQuickNote: {
    method: "GET", path: "/api/v1/workspaces/:id/notes/:noteId", pathParams: QuickNoteParams,
    responses: { 200: QuickNoteResponse, ...knowledgeErrors }, summary: "Get a quick note"
  },
  updateQuickNote: {
    method: "PATCH", path: "/api/v1/workspaces/:id/notes/:noteId", pathParams: QuickNoteParams, body: UpdateQuickNoteInput,
    responses: { 200: QuickNoteResponse, ...knowledgeErrors }, summary: "Update a quick note"
  },
  archiveQuickNote: {
    method: "POST", path: "/api/v1/workspaces/:id/notes/:noteId/archive", pathParams: QuickNoteParams, body: ArchiveQuickNoteInput,
    responses: { 200: QuickNoteResponse, ...knowledgeErrors }, summary: "Archive a quick note"
  },
  promoteQuickNote: {
    method: "POST", path: "/api/v1/workspaces/:id/notes/:noteId/promote", pathParams: QuickNoteParams, body: PromoteQuickNoteInput,
    responses: { 201: DocumentResponse, ...knowledgeErrors }, summary: "Promote a quick note into a draft document"
  },
  listCollections: {
    method: "GET", path: "/api/v1/workspaces/:id/collections", pathParams: WorkspaceParams,
    responses: { 200: CollectionsResponse, ...knowledgeErrors }, summary: "List accessible knowledge collections"
  },
  createCollection: {
    method: "POST", path: "/api/v1/workspaces/:id/collections", pathParams: WorkspaceParams, body: CollectionInput,
    responses: { 201: CollectionResponse, ...knowledgeErrors }, summary: "Create a knowledge collection"
  },
  getCollection: {
    method: "GET", path: "/api/v1/workspaces/:id/collections/:collectionId", pathParams: CollectionParams,
    responses: { 200: CollectionResponse, ...knowledgeErrors }, summary: "Get a knowledge collection"
  },
  updateCollection: {
    method: "PATCH", path: "/api/v1/workspaces/:id/collections/:collectionId", pathParams: CollectionParams, body: CollectionInput,
    responses: { 200: CollectionResponse, ...knowledgeErrors }, summary: "Update collection metadata"
  },
  archiveCollection: {
    method: "POST", path: "/api/v1/workspaces/:id/collections/:collectionId/archive", pathParams: CollectionParams, body: ResetInput,
    responses: { 200: CollectionResponse, ...knowledgeErrors }, summary: "Archive a collection"
  },
  listDocuments: {
    method: "GET", path: "/api/v1/workspaces/:id/documents", pathParams: WorkspaceParams,
    responses: { 200: DocumentsResponse, ...knowledgeErrors }, summary: "List accessible documents"
  },
  createDocument: {
    method: "POST", path: "/api/v1/workspaces/:id/documents", pathParams: WorkspaceParams, body: CreateDocumentInput,
    responses: { 201: DocumentResponse, ...knowledgeErrors }, summary: "Create a Markdown draft"
  },
  getDocument: {
    method: "GET", path: "/api/v1/workspaces/:id/documents/:documentId", pathParams: DocumentParams,
    responses: { 200: DocumentResponse, ...knowledgeErrors }, summary: "Get a knowledge document"
  },
  saveDocument: {
    method: "PATCH", path: "/api/v1/workspaces/:id/documents/:documentId", pathParams: DocumentParams, body: SaveDocumentInput,
    responses: { 200: DocumentResponse, ...knowledgeErrors }, summary: "Save a new immutable draft revision"
  },
  listDocumentRevisions: {
    method: "GET", path: "/api/v1/workspaces/:id/documents/:documentId/revisions", pathParams: DocumentParams,
    responses: { 200: RevisionsResponse, ...knowledgeErrors }, summary: "List authorised document revisions"
  },
  restoreDocument: {
    method: "POST", path: "/api/v1/workspaces/:id/documents/:documentId/restore", pathParams: DocumentParams, body: RestoreDocumentInput,
    responses: { 200: DocumentResponse, ...knowledgeErrors }, summary: "Restore a revision as a new draft"
  },
  archiveDocument: {
    method: "POST", path: "/api/v1/workspaces/:id/documents/:documentId/archive", pathParams: DocumentParams, body: ArchiveDocumentInput,
    responses: { 200: DocumentResponse, ...knowledgeErrors }, summary: "Archive a knowledge document"
  },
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
    body: ControlPin,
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
});

const protectedStartResponse = z.object({ data: z.object({
  executionId: z.string().min(1).max(128), status: ExecutionStatusDto, failureCode: ExecutionFailureCodeDto.nullable()
}).strict() }).strict();
const answerContract = c.router({
  startKnowledgeQuestion: {
    method: "POST", path: "/api/v1/workspaces/:id/knowledge-questions", pathParams: WorkspaceParams,
    body: CreateExecutionInputDto.omit({investigation:true,jiraTask:true,repositoryQuestion:true}).required({knowledgeQuestion:true}),
    responses: {202: protectedStartResponse,...knowledgeErrors}, summary: "Ask one protected question against the pinned published knowledge"
  },
  getKnowledgeAnswer: {
    method: "GET", path: "/api/v1/workspaces/:id/knowledge-questions/:executionId/result",
    pathParams: WorkspaceParams.extend({executionId:z.string().min(1).max(128)}),
    responses: {200:z.object({data:KnowledgeAnswerDto}).strict(),...knowledgeErrors}, summary: "Read the initiating principal's completed knowledge answer under current evidence access"
  }
});
const runsPath = "/api/v1/workspaces/:id/agent-executions";
const runParams = WorkspaceParams.extend({executionId: z.string().min(1).max(128)});
const cursorQuery = z.object({after: CursorDto.optional()}).strict();
const runsContract = c.router({
  startAgentRun: {method:"POST",path:runsPath,pathParams:WorkspaceParams,body:RunStartDto,responses:{202:z.object({data:RunSummaryDto}).strict(),...knowledgeErrors},summary:"Queue one protected single-turn execution"},
  listAgentRuns: {method:"GET",path:runsPath,pathParams:WorkspaceParams,query:cursorQuery,responses:{200:z.object({data:z.object({runs:z.array(RunSummaryDto).max(25),next:CursorDto.nullable()}).strict()}).strict(),...knowledgeErrors},summary:"Page through the initiating principal's execution history"},
  readExecutionTrace: { method: "GET", path: runsPath + "/:executionId/trace", pathParams: runParams,
    query: z.object({ after: TraceCursorDto.optional() }).strict(), responses: { 200: z.object({ data: TracePageDto }).strict(), ...knowledgeErrors },
    summary: "Read a bounded page of currently authorised execution observations and accounting" },
  readRunEvents: {method:"GET",path:runsPath+"/:executionId/events",pathParams:runParams,query:cursorQuery,responses:{200:z.object({data:RunPageDto}).strict(),...knowledgeErrors},summary:"Replay ordered activity. Accept text/event-stream for the simulated live stream with the same page schema."},
  getRepositoryInvestigation: { method: "GET", path: runsPath + "/:executionId/repository-investigation", pathParams: runParams,
    responses: { 200: z.object({ data: GitHubRepositoryInvestigation }).strict(), ...knowledgeErrors },
    summary: "Read a governed GitHub repository investigation under current authority" },
  getMonitoringResult: { method: "GET", path: runsPath + "/:executionId/monitoring", pathParams: runParams,
    responses: { 200: z.object({ data: LambdaMonitoringResultDto }).strict(), ...knowledgeErrors }, summary: "Read the protected Lambda observation reference" },
  getJiraTaskResult:{method:"GET",path:runsPath+"/:executionId/jira-task",pathParams:runParams,responses:{200:z.object({data:JiraTaskResultDto}).strict(),...knowledgeErrors},summary:"Read the initiating principal’s confirmed synthetic issue under current authority"},
  getRunQuestion: {method:"GET",path:runsPath+"/:executionId/question",pathParams:runParams,responses:{200:z.object({data:RunInputDto}).strict(),...knowledgeErrors},summary:"Read the original protected execution input"},
  cancelAgentRun: {method:"POST",path:runsPath+"/:executionId/cancel",pathParams:runParams,body:z.object({}).strict(),responses:{200:z.object({data:RunSummaryDto}).strict(),...knowledgeErrors},summary:"Request cooperative cancellation for this execution"}
});
const investigationContract = c.router({
  startInvestigation: {
    method: "POST", path: "/api/v1/workspaces/:id/investigations", pathParams: WorkspaceParams,
    body: CreateExecutionInputDto.omit({knowledgeQuestion:true,jiraTask:true,repositoryQuestion:true}).required({ investigation: true }),
    responses: { 202: protectedStartResponse, ...knowledgeErrors },
    summary: "Start one bounded investigation using the authenticated principal"
  },
  getInvestigationResult: {
    method: "GET", path: "/api/v1/workspaces/:id/investigations/:executionId/result",
    pathParams: WorkspaceParams.extend({ executionId: z.string().min(1).max(128) }),
    responses: { 200: z.object({ data: InvestigationReportDto }).strict(), ...knowledgeErrors },
    summary: "Read the initiating principal's completed report and charts under current evidence access"
  }
});
export const qaFixtureContextRoute = {
  method: "GET", path: "/api/v1/demo/qa-context",
  responses: { 200: QaFixtureContextResponse, ...knowledgeErrors },
  summary: "Read synthetic fixture context in an isolated QA session"
} as const;

const scenarioContract = c.router({
  changeScenarioLab: {
    method: "POST", path: "/api/v1/demo/controls", body: LabCommand,
    responses: { 200: DemoScenariosResponse, ...knowledgeErrors }, summary: "Advance operational time or change a synthetic adapter fault"
  },
  listDemoScenarios: {
    method: "GET", path: "/api/v1/demo/scenarios",
    responses: { 200: DemoScenariosResponse, 409: ApiError, 400: ApiError, 401: ApiError, 403: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "List available demo scenarios"
  },
  loadDemoScenario: {
    method: "POST", path: "/api/v1/demo/scenarios/:id/load", pathParams: WorkspaceParams, body: ControlPin,
    responses: { 204: z.null(), 400: ApiError, 401: ApiError, 403: ApiError, 404: ApiError, 409: ApiError, 413: ApiError, 415: ApiError, 500: ApiError },
    summary: "Load a demo scenario and revoke sessions"
  }
});

import {
  atlassianManagementCommand, atlassianManagementPageResponse, atlassianManagementParams,
  atlassianManagementPath, atlassianManagementQuery, atlassianManagementResponse
} from "./atlassian-management";
export * from "./atlassian-management";

const atlassianManagementErrors = { ...knowledgeErrors, 429: ApiError, 503: ApiError };
export const atlassianManagementContract = c.router({
  listAtlassianSetups: {
    method: "GET", path: atlassianManagementPath, pathParams: atlassianManagementParams,
    query: atlassianManagementQuery, responses: { 200: atlassianManagementPageResponse, ...atlassianManagementErrors },
    summary: "List the current actor's protected Atlassian enrollments"
  },
  operateAtlassianSetup: {
    method: "POST", path: atlassianManagementPath, pathParams: atlassianManagementParams,
    body: atlassianManagementCommand, responses: { 200: atlassianManagementResponse, ...atlassianManagementErrors },
    summary: "Continue OAuth or perform a revision-bound Atlassian enrollment operation"
  }
});

const githubManagementPath = "/api/v1/github-setups";
const githubManagementErrors = { ...knowledgeErrors, 429: ApiError, 503: ApiError };
const githubManagementStatusResponse = z.object({ data: GitHubManagedStatus }).strict();
export const githubManagementContract = c.router({
  listGitHubSetups: {
    method: "GET", path: githubManagementPath, query: GitHubManagementListQuery,
    responses: { 200: z.object({ data: GitHubManagementPage }).strict(), ...githubManagementErrors },
    summary: "List current GitHub setups in the requested management scope"
  },
  createGitHubSetup: {
    method: "POST", path: githubManagementPath, query: GitHubManagementScope, body: githubSetupCreate,
    responses: { 201: githubManagementStatusResponse, ...githubManagementErrors },
    summary: "Create or recover an authorised pending GitHub setup"
  },
  inspectGitHubSetup: {
    method: "GET", path: "/api/v1/github-setups/:connectorId", query: GitHubManagementScope, pathParams: GitHubManagementParams,
    responses: { 200: githubManagementStatusResponse, ...githubManagementErrors }, summary: "Inspect safe GitHub setup status"
  },
  operateGitHubSetup: {
    method: "POST", path: "/api/v1/github-setups/:connectorId/operations", query: GitHubManagementScope,
    pathParams: GitHubManagementParams, body: GitHubManagementCommand,
    responses: { 200: z.object({ data: GitHubManagementOutcome }).strict(), ...githubManagementErrors },
    summary: "Perform a revision-bound GitHub setup or lifecycle operation"
  },
  submitGitHubPat: {
    method: "POST", path: "/api/v1/github-setups/:connectorId/protected-pat", query: GitHubManagementScope.required(),
    pathParams: GitHubManagementParams, body: GitHubPatSubmission,
    responses: { 200: githubManagementStatusResponse, ...githubManagementErrors },
    summary: "Submit a fine-grained token directly to protected credential admission"
  }
});

const OrganisationAwsParams = ConnectorParams.pick({ connectorId: true });
const awsContract = c.router({
  listIndependentAwsConfigurations: {
    method: "GET", path: "/api/v1/workspaces/:id/aws-connector-configurations", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: z.array(AwsSummaryDto) }).strict(), ...knowledgeErrors },
    summary: "List workspace-managed AWS setup and lifecycle summaries"
  },
  listManagedAwsConnectors: {
    method: "GET", path: "/api/v1/organisation/aws-connectors",
    responses: { 200: z.object({ data: z.array(AwsSummaryDto) }).strict(), ...knowledgeErrors }, summary: "List Managed AWS configurations"
  },
  createManagedAwsConnector: {
    method: "POST", path: "/api/v1/organisation/aws-connectors", body: AwsSettingsDto,
    responses: { 201: z.object({ data: AwsManagementDto }).strict(), ...knowledgeErrors }, summary: "Start simulated Managed AWS setup"
  },
  inspectManagedAwsConnector: {
    method: "GET", path: "/api/v1/organisation/aws-connectors/:connectorId", pathParams: OrganisationAwsParams,
    responses: { 200: z.object({ data: AwsManagementDto }).strict(), ...knowledgeErrors }, summary: "Inspect Managed AWS setup and verification"
  },
  operateManagedAwsConnector: {
    method: "POST", path: "/api/v1/organisation/aws-connectors/:connectorId/operations", pathParams: OrganisationAwsParams, body: AwsOperationInput,
    responses: { 200: z.object({ data: AwsManagementDto }).strict(), ...knowledgeErrors }, summary: "Verify or change Managed AWS configuration"
  },
  saveAwsWorkspaceShare: {
    method: "PUT", path: "/api/v1/organisation/aws-connectors/:connectorId/share", pathParams: OrganisationAwsParams, body: AwsShareInput,
    responses: { 200: z.object({ data: AwsShareDto }).strict(), ...knowledgeErrors }, summary: "Create, update or revoke an exact AWS workspace share"
  },
  listManagedAwsSetups: {
    method: "GET", path: "/api/v1/organisation/aws-setups", query: AwsSetupListQuery,
    responses: { 200: z.object({ data: AwsSetupPage }).strict(), ...knowledgeErrors }, summary: "List organisation-managed AWS installations in setup"
  },
  createManagedAwsSetup: {
    method: "POST", path: "/api/v1/organisation/aws-setups", body: AwsSetupCreate,
    responses: { 201: z.object({ data: AwsSetupStatus }).strict(), ...knowledgeErrors }, summary: "Admit or recover a Managed AWS installation"
  },
  inspectManagedAwsSetup: {
    method: "GET", path: "/api/v1/organisation/aws-setups/:connectorId", pathParams: OrganisationAwsParams,
    responses: { 200: z.object({ data: AwsSetupStatus }).strict(), ...knowledgeErrors }, summary: "Inspect safe AWS installation progress"
  },
  changeManagedAwsSetup: {
    method: "POST", path: "/api/v1/organisation/aws-setups/:connectorId/operations", pathParams: OrganisationAwsParams, body: AwsSetupChange,
    responses: { 200: z.object({ data: AwsSetupStatus }).strict(), ...knowledgeErrors, 503: ApiError }, summary: "Resume, configure, acknowledge, verify or disable an exact AWS installation"
  },
  readManagedAwsTemplate: {
    method: "POST", path: "/api/v1/organisation/aws-setups/:connectorId/template", pathParams: OrganisationAwsParams, body: AwsSetupRevision,
    responses: { 200: z.object({ data: AwsSetupArtifact }).strict(), ...knowledgeErrors }, summary: "Obtain reviewed CloudFormation template and manual deployment instructions"
  },
  readManagedAwsParameters: {
    method: "POST", path: "/api/v1/organisation/aws-setups/:connectorId/parameters", pathParams: OrganisationAwsParams, body: AwsSetupRevision,
    responses: { 200: z.object({ data: AwsSetupParameters }).strict(), ...knowledgeErrors, 503: ApiError }, summary: "Disclose the exact protected CloudFormation parameter to a current organisation administrator"
  },
  discoverAwsConnectors: {
    method: "GET", path: "/api/v1/workspaces/:id/aws-connectors", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: z.array(AwsDiscoveryDto) }).strict(), ...knowledgeErrors }, summary: "Discover individually authorised AWS resource tuples"
  },
  createIndependentAwsConnector: {
    method: "POST", path: "/api/v1/workspaces/:id/aws-connectors", pathParams: WorkspaceParams, body: AwsIndependentInput,
    responses: { 201: z.object({ data: AwsManagementDto }).strict(), ...knowledgeErrors }, summary: "Start simulated workspace AWS setup"
  },
  inspectIndependentAwsConnector: {
    method: "GET", path: "/api/v1/workspaces/:id/aws-connectors/:connectorId", pathParams: ConnectorParams,
    responses: { 200: z.object({ data: AwsManagementDto }).strict(), ...knowledgeErrors }, summary: "Inspect Independent AWS configuration"
  },
  operateIndependentAwsConnector: {
    method: "POST", path: "/api/v1/workspaces/:id/aws-connectors/:connectorId/operations", pathParams: ConnectorParams, body: AwsOperationInput,
    responses: { 200: z.object({ data: AwsManagementDto }).strict(), ...knowledgeErrors }, summary: "Verify or change Independent AWS configuration"
  }
});

const managementContract = c.router({
  listHumanApprovals: {
    method: "GET", path: "/api/v1/workspaces/:id/approvals", pathParams: ToolPolicyParams,
    query: z.object({ includeTiming: z.literal("true").optional() }).strict(),
    responses: { 200: z.object({ data: z.array(ApprovalSummaryDto).max(maxWorkspaceApprovals), observedAt: TimestampDto.optional() }).strict(), ...knowledgeErrors },
    summary: "List approvals visible to the current requester or independent reviewer"
  },
  getHumanApproval: {
    method: "GET", path: "/api/v1/workspaces/:id/approvals/:approvalId", pathParams: ApprovalParams, query: z.object({}).strict(),
    responses: { 200: z.object({ data: ApprovalDetailDto }).strict(), ...knowledgeErrors }, summary: "Read a protected approval summary"
  },
  resolveHumanApproval: {
    method: "POST", path: "/api/v1/workspaces/:id/approvals/:approvalId/resolve", pathParams: ApprovalParams, body: ResolveApprovalDto,
    responses: { 200: z.object({ data: ApprovalDetailDto }).strict(), ...knowledgeErrors }, summary: "Approve or deny one exact logical invocation"
  },
  listToolPolicies: {
    method: "GET", path: "/api/v1/workspaces/:id/tool-policies", pathParams: ToolPolicyParams, query: z.object({}).strict(),
    responses: { 200: z.object({ data: z.array(ToolPermissionPolicyDto).max(maxWorkspaceToolPolicies) }).strict(), ...knowledgeErrors },
    summary: "List current workspace tool policies with visible selectors"
  },
  listJiraPolicyScopes: {
    method: "GET", path: "/api/v1/workspaces/:id/tool-policies/jira-scopes", pathParams: ToolPolicyParams, query: z.object({}).strict(),
    responses: { 200: z.object({ data: z.array(JiraPolicyScopeDto) }).strict(), ...knowledgeErrors },
    summary: "Discover currently visible Jira project selectors for tool policies"
  },
  listToolPolicyLifecycle: {
    method: "GET", path: "/api/v1/workspaces/:id/tool-policies/lifecycle", pathParams: ToolPolicyParams, query: z.object({}).strict(),
    responses: { 200: z.object({ data: z.array(ToolPolicyLifecycleDto).max(maxWorkspaceToolPolicies) }).strict(), ...knowledgeErrors },
    summary: "List redacted workspace policy lifecycle metadata"
  },
  retireToolPolicy: {
    method: "POST", path: "/api/v1/workspaces/:id/tool-policies/:policyId/retire", pathParams: ToolPolicyItemParams, body: ToolPolicyRetireDto,
    responses: { 200: z.object({ data: ToolPolicyRetirementDto }).strict(), ...knowledgeErrors }, summary: "Retire a workspace policy at its expected revision"
  },
  createToolPolicy: {
    method: "POST", path: "/api/v1/workspaces/:id/tool-policies", pathParams: ToolPolicyParams, body: ToolPolicyInputDto,
    responses: { 201: z.object({ data: ToolPermissionPolicyDto }).strict(), ...knowledgeErrors }, summary: "Create a workspace tool policy"
  },
  updateToolPolicy: {
    method: "PUT", path: "/api/v1/workspaces/:id/tool-policies/:policyId", pathParams: ToolPolicyItemParams, body: ToolPolicyUpdateDto,
    responses: { 200: z.object({ data: ToolPermissionPolicyDto }).strict(), ...knowledgeErrors }, summary: "Replace a workspace tool policy at its expected revision"
  },
  listAgentTemplates: {
    method: "GET", path: "/api/v1/workspaces/:id/agent-templates", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: TemplateListDto }).strict(), ...knowledgeErrors }, summary: "Discover registered template versions"
  },
  getAgentTemplateVersion: {
    method: "GET", path: "/api/v1/workspaces/:id/agent-templates/:templateId/versions/:version",
    pathParams: WorkspaceParams.extend({ templateId: VersionedReferenceDto.shape.id, version: z.string().regex(/^[1-9][0-9]{0,15}$/u).refine(value => Number.isSafeInteger(Number(value))) }).strict(),
    responses: { 200: z.object({ data: TemplateDetailDto }).strict(), ...knowledgeErrors }, summary: "Inspect an exact agent template version"
  },
  validateAgentTemplate: {
    method: "POST", path: "/api/v1/workspaces/:id/agent-templates/validate", pathParams: WorkspaceParams, body: TemplateConfigurationDto,
    responses: { 200: z.object({ data: TemplateValidationDto }).strict(), ...knowledgeErrors }, summary: "Resolve template inputs against current workspace authority"
  },
  startSkillAuthoring: {
    method: "POST", path: "/api/v1/workspaces/:id/skill-authoring", pathParams: WorkspaceParams, body: AuthoringStartDto,
    responses: { 200: z.object({ data: AuthoringSessionDto }).strict(), ...knowledgeErrors }, summary: "Start a private design-time authoring session"
  },
  getSkillAuthoring: {
    method: "GET", path: "/api/v1/workspaces/:id/skill-authoring/:sessionId", pathParams: RefineryParams,
    responses: { 200: z.object({ data: AuthoringSessionDto }).strict(), ...knowledgeErrors }, summary: "Review current private draft and publication receipt"
  },
  changeSkillAuthoring: {
    method: "POST", path: "/api/v1/workspaces/:id/skill-authoring/:sessionId", pathParams: RefineryParams, body: AuthoringChangeDto,
    responses: { 200: z.object({ data: AuthoringSessionDto }).strict(), ...knowledgeErrors }, summary: "Apply an explicit revision-checked authoring action"
  },
  getAgentCatalog: {
    method: "GET", path: "/api/v1/workspaces/:id/agent-catalog", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: AgentCatalogDto }).strict(), ...knowledgeErrors }, summary: "Discover eligible versioned agent definitions"
  },
  getBindingOptions: {
    method: "GET", path: "/api/v1/workspaces/:id/agent-knowledge-scopes", pathParams: WorkspaceParams,
    responses: { 200: z.object({ data: KnowledgeOptionsDto }).strict(), ...knowledgeErrors }, summary: "List authorised knowledge binding options"
  },
  getProfileConfiguration: {
    method: "GET", path: "/api/v1/workspaces/:id/agents/:agentId/configuration", pathParams: AgentParams,
    responses: { 200: z.object({ data: ProfileDetailDto }).strict(), ...knowledgeErrors }, summary: "Inspect a profile and its authorised immutable versions"
  },
  validateAgentProfile: {
    method: "POST", path: "/api/v1/workspaces/:id/agent-profiles/validate", pathParams: WorkspaceParams, body: ProfileProposalDto,
    responses: { 200: z.object({ data: ManagementReadinessDto }).strict(), ...knowledgeErrors }, summary: "Validate current composition and principal readiness"
  },
  publishAgentProfile: {
    method: "POST", path: "/api/v1/workspaces/:id/agent-profiles", pathParams: WorkspaceParams, body: z.union([TemplatePublicationDto, ProfileProposalDto]),
    responses: { 200: z.object({ data: AgentProfileDto }).strict(), ...knowledgeErrors }, summary: "Publish a complete profile version atomically"
  },
  changeAgentLifecycle: {
    method: "PUT", path: "/api/v1/workspaces/:id/agents/:agentId/lifecycle", pathParams: AgentParams, body: LifecycleChangeDto,
    responses: { 200: z.object({ data: AgentProfileDto }).strict(), ...knowledgeErrors }, summary: "Change profile availability"
  },
  publishAgentSkill: {
    method: "POST", path: "/api/v1/workspaces/:id/skills", pathParams: WorkspaceParams, body: SkillProposalDto,
    responses: { 200: z.object({ data: SkillDefinitionDto }).strict(), ...knowledgeErrors }, summary: "Publish an immutable scoped skill version"
  },
  selectPrivateSkill: {
    method: "PUT", path: "/api/v1/workspaces/:id/agents/:agentId/private-skill", pathParams: AgentParams, body: PrivateSelectionDto,
    responses: { 200: z.object({ data: VersionedReferenceDto.nullable() }).strict(), ...knowledgeErrors }, summary: "Select a personal skill for this profile"
  }
});

export const applicationContract: typeof taskContract & typeof artifactContract & typeof triggerContract & typeof agentEvaluationContract & typeof connectorGovernanceContract & typeof runsContract & typeof managementContract & typeof githubManagementContract & typeof atlassianManagementContract & typeof awsContract & typeof publicationContract & typeof policyContract & typeof existingContract & typeof scenarioContract & typeof investigationContract & typeof answerContract = {
  ...taskContract,
  ...artifactContract,
  ...triggerContract,
  ...agentEvaluationContract,
  ...connectorGovernanceContract,
  ...runsContract,
  ...managementContract,
  ...awsContract,
  ...githubManagementContract,
  ...atlassianManagementContract,
  ...publicationContract,
  ...policyContract,
  ...existingContract,
  ...scenarioContract,
  ...investigationContract, ...answerContract
};

export const apiContract: typeof applicationContract & { getQaFixtureContext: typeof qaFixtureContextRoute } = {
  ...applicationContract,
  getQaFixtureContext: qaFixtureContextRoute
};
export type { QaCase, QaCatalogue, QaCatalogueEntry, QaJourney } from "./qa-catalogue";
