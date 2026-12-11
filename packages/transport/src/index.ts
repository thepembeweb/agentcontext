import { githubManagementOperations, githubManagementUnexpected, isGitHubManagementOperation, type GitHubManagementContext } from "./operations/github-management";
export { githubManagementOperations, isGitHubManagementOperation };
import { fitsUtf8 } from "@agentcontext/domain";
import { ExecutionConflictError, ExecutionNotFoundError, ExecutionProfileUnavailableError, type ExecutionService } from "@agentcontext/application/execution";
import { triggerOperations } from "./operations/triggers";
import { taskOperations } from "./operations/agent-tasks";
import { artifactOperations } from "./operations/artifacts";
import { agentEvaluationOperations } from "./operations/agent-evaluation";
import { approvalOperations } from "./operations/approvals";
import { toolPolicyOperations } from "./operations/tool-policies";
import { runOperations } from "./operations/agent-runs";
export { prepareRunPage } from "./operations/agent-runs";
import { managementOperations } from "./operations/agent-management";
import { investigationOperations } from "./operations/investigations";
import { z } from "zod";
import { apiContract, ApiError, type ControlVersion, type LabChange, type LabSnapshot, type ApiErrorType } from "@agentcontext/contracts";
import {
  AgentConflictError, AgentNotFoundError, AgentService, AuthenticationError, AuthenticationService, AuthorisationDeniedError,
  AuthorisationStateChangedError, CsrfError, DuplicateAgentError, InvalidAgentError, LoginThrottledError,
  PasswordPolicyError, PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, WorkspaceNotFoundError,
  GovernanceService, IngestionService, KnowledgeService, PublicationService, RefineryService, ResourceGrantService, SourceService, UserService, WorkspaceService, RetrievalService, EvaluationService, KnowledgeFreshnessService, type RefineryExecution, type RequestActor
} from "@agentcontext/application";
import type { IngestionJob, RefineryRecord } from "@agentcontext/domain";
import type { Clock } from "@agentcontext/ports";
import { agentOperations } from "./operations/agents";
import { systemOperations } from "./operations/system";
import { authenticationOperations } from "./operations/authentication";
import { workspaceOperations } from "./operations/workspaces";
import { governanceOperations } from "./operations/governance";
export { evaluatePermissionOperation } from "./operations/governance";
import { knowledgeOperations } from "./operations/knowledge";
import { sourceOperations } from "./operations/sources";
import { connectorGovernanceOperations } from "./operations/connector-governance";
import { connectorManagementOperations } from "./operations/connector-management";
import { awsOperations } from "./operations/aws-connectors";
import { awsSetupOperations, type AwsSetupService } from "./operations/aws-setup";
export { awsSetupOperations, type AwsSetupService } from "./operations/aws-setup";
import type { AwsConnectorService } from "@agentcontext/application";
import { ingestionOperations } from "./operations/ingestion";
import { refineryOperations } from "./operations/refinery";
import { publicationOperations } from "./operations/publication";
import { retrievalOperations } from "./operations/retrieval";
import { evaluationOperations } from "./operations/evaluation";
import { RequestError } from "./validation";

export * from "./cookies";
export { authenticationOperations, workspaceOperations, governanceOperations, RequestError };
export { knowledgeOperations, publicationOperations, retrievalOperations, sourceOperations, ingestionOperations, refineryOperations, evaluationOperations };
export { artifactHandlers } from "./operations/artifacts";
export { notificationOperations } from "./operations/agent-tasks";
export type { ActorAuthentication } from "./validation";

export type Operation = keyof typeof apiContract;
export const MAX_BODY_BYTES = 1024 * 1024;

const protectedAtlassianUnavailable: Handler = request => Promise.resolve({
  status: 503,
  body: ApiError.parse({ code: "INTERNAL", message: "The protected Atlassian management workload is unavailable in this environment",
    requestId: request.requestId })
});
export interface TransportRequest {
  params: unknown;
  query: unknown;
  contentType: string | null;
  sessionToken: string | null;
  csrfToken: string | null;
  clientKey: string;
  trustedOrigin: boolean;
  body: string | undefined;
  bodyTooLarge?: true;
  requestId: string;
}
export interface TransportResponse {
  sessionCurrent?: () => boolean;
  disclosureCurrent?: () => boolean;
  redactBody?: (body: unknown) => unknown;
  policyCurrent?: () => boolean;
  status: number;
  body: unknown;
  cookies?: { sessionToken: string; csrfToken: string } | { clear: true };
}
export interface TransportDependencies {
  generationCurrent?: () => boolean;
  service: () => Promise<AgentService>;
  clock: Clock;
  mode: "mock" | "simulated";
  qaEnvironment?: Pick<NonNullable<LabSnapshot["qa"]>, "fixtureVersion" | "profileId"> & { generation: number } | undefined;
  qaFixtureContext?: () => Omit<import("@agentcontext/contracts").QaFixtureContext, "actorId"> | undefined;
  lab: () => Promise<{
    authority(actor: RequestActor, current: () => boolean): Promise<() => boolean>;
    inspect(): LabSnapshot;
    controlRevision(): number;
    manage(actor: RequestActor, current: () => boolean, input: LabChange | (ControlVersion & ({operation:"load"; id:LabSnapshot["current"]} | {operation:"reset"}))): Promise<LabSnapshot>;
  }>;
  authentication: () => Promise<AuthenticationService>;
  workspaces: () => Promise<WorkspaceService>;
  users: () => Promise<UserService>;
  governance: () => Promise<GovernanceService>;
  grants: () => Promise<ResourceGrantService>;
  knowledge: () => Promise<KnowledgeService>;
  publication: () => Promise<PublicationService>;
  sources: () => Promise<SourceService>;
  investigationContext: () => Promise<{ service: ExecutionService; artifacts: import("@agentcontext/application").ArtifactService; triggers: import("@agentcontext/application").TriggerService; tasks: import("@agentcontext/application").AgentTasks; notifications: import("@agentcontext/application").TaskNotifications; scouts: import("@agentcontext/application").ScoutService; agentEvaluation: import("@agentcontext/application").AgentEvaluationService; approvals: Pick<import("@agentcontext/application").HumanApprovals, "list" | "detail" | "resolve">; toolPolicies: import("@agentcontext/application").ToolPolicyManagement; management: import("@agentcontext/application").AgentManagementService; authentication: AuthenticationService; wake():void; processQueued(): Promise<void> }>;
  managementContext: () => Promise<{ service: import("@agentcontext/application").AgentManagementService; authentication: AuthenticationService }>;
  awsContext: () => Promise<{ service: AwsConnectorService; governance: import("@agentcontext/application").ConnectorGovernance; resourceGroups: import("@agentcontext/application").ResourceGroups;
    migrations: import("@agentcontext/application").ConnectorMigrations; authentication: AuthenticationService }>;
  githubManagementContext?: GitHubManagementContext;
  awsSetupContext?: (request: TransportRequest,write: boolean) => Promise<{ actor: RequestActor; service: AwsSetupService<RequestActor>; current?: () => boolean }>;
  ingestion: () => Promise<IngestionService>;
  refinery: () => Promise<RefineryService>;
  retrieval: () => Promise<RetrievalService>;
  evaluation: () => Promise<EvaluationService>;
  freshness: () => Promise<KnowledgeFreshnessService>;
  runIngestion: (workspaceId: string, id: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>) => Promise<IngestionJob>;
  runRefinery: (workspaceId: string, authenticate: (auth: AuthenticationService) => Promise<RequestActor>,
    prepare: (service: RefineryService, actor: RequestActor) => Promise<RefineryExecution>) => Promise<RefineryRecord>;
}

export type Handler = (request: TransportRequest) => Promise<TransportResponse>;

export function operationCoordinatesExecution(operation: Operation): boolean {
  return operation === "resetDemo" || operation === "loadDemoScenario" || operation === "changeScenarioLab" || operation === "changeSkillAuthoring" || operation === "startInvestigation" || operation === "startKnowledgeQuestion" || operation === "operateManagedAwsConnector" || operation === "operateIndependentAwsConnector" ||
    operation === "runIngestionJob" || operation === "createRefinementSession" ||
    operation === "answerRefinementQuestion" || operation === "generateRefinementDraft";
}

const workspaceOperationsForConcurrency = new Set<Operation>([
  "listAgents", "getAgent", "createAgent",
  "listQuickNotes", "getQuickNote", "createQuickNote", "updateQuickNote", "archiveQuickNote", "promoteQuickNote",
  "listCollections", "getCollection", "createCollection", "updateCollection", "archiveCollection",
  "listDocuments", "getDocument", "createDocument", "saveDocument", "listDocumentRevisions", "restoreDocument", "archiveDocument",
  "listPublicationReviews", "listDocumentPublications", "submitPublicationReview", "requestPublicationChanges",
  "approvePublicationReview", "publishReview", "archivePublication", "retryPublicationIndexing",
  "getProtectedPublicationProjection", "authorizePublicationReviewer", "revokePublicationReviewer",
  "searchKnowledge", "getCitation", "getKnowledgeFreshness",
  "listEvaluationDatasets", "createEvaluationDataset", "listEvaluationDatasetVersions", "updateEvaluationDataset",
  "listEvaluationRuns", "runEvaluation",
  "previewSource", "syncSource", "listSourceSnapshots",
  "listIngestionJobs", "getIngestionJob", "getIngestionOutput", "retryIngestionJob", "cancelIngestionJob",
  "listRefinementSessions", "createRefinementSession", "getRefinementSession", "answerRefinementQuestion",
  "assessRefinementEvidence", "generateRefinementDraft", "editRefinementDraft", "reviewRefinementDraft", "cancelRefinementSession"
]);

export function operationWorkspaceScope(operation: Operation, params: unknown): string | undefined {
  if (!workspaceOperationsForConcurrency.has(operation) || !params || typeof params !== "object" || !("id" in params) ||
      typeof params.id !== "string" || !params.id) return undefined;
  return params.id;
}

/** Recheck the initiating session synchronously, immediately before serialising mutation receipts. */
export function discloseResponse(response: TransportResponse, requestId: string): TransportResponse {
  if (response.redactBody) response = { ...response, body: response.redactBody(response.body) };
  if (response.sessionCurrent && !response.sessionCurrent()) {
    return {status:401, body:ApiError.parse({code:"UNAUTHORIZED",message:"Invalid credentials or session",requestId})};
  }
  if (response.disclosureCurrent && !response.disclosureCurrent()) {
    return { status: 404, body: ApiError.parse({ code: "NOT_FOUND", message: "Protected resource unavailable", requestId }) };
  }
  if (response.policyCurrent && !response.policyCurrent()) {
    return { status: 409, body: ApiError.parse({ code: "CONFLICT", message: "Policy configuration or access changed", requestId }) };
  }
  return response;
}

export function validateResponse(operation: Operation, response: TransportResponse): TransportResponse {
  const schemas: Record<number, z.ZodTypeAny> = apiContract[operation].responses;
  const schema = schemas[response.status];
  if (!schema) throw new Error(`Undeclared response ${response.status} for ${operation}`);
  return { ...response, body: schema.parse(response.body) };
}

export async function executeOperation(operation: Operation, request: TransportRequest, deps: TransportDependencies): Promise<TransportResponse> {
  let operationReturned = false;
  try {
    if (request.bodyTooLarge || (request.body !== undefined && !fitsUtf8(request.body, MAX_BODY_BYTES))) {
      throw new RequestError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
    }
    if (request.body !== undefined && request.body.length > 0 &&
        request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new RequestError(415, "UNSUPPORTED_MEDIA_TYPE", "Content type must be application/json");
    }
    if (operation !== "health" && deps.generationCurrent && !deps.generationCurrent()) throw new AuthenticationError();
    const operations = {
      ...runOperations(deps),
      ...triggerOperations(deps),
      ...taskOperations(deps),
      ...artifactOperations(deps),
      ...agentEvaluationOperations(deps),
      ...toolPolicyOperations(deps),
      ...approvalOperations(deps),
      ...managementOperations(deps),
      ...investigationOperations(deps),
      ...agentOperations(deps.service, deps.authentication),
      ...systemOperations(deps),
      ...authenticationOperations(deps.authentication),
      ...workspaceOperations(deps.workspaces, deps.authentication),
      ...governanceOperations(deps),
      ...knowledgeOperations(deps.knowledge, deps.authentication),
      ...publicationOperations(deps.publication, deps.authentication),
      ...retrievalOperations(deps.retrieval, deps.freshness, deps.authentication),
      ...evaluationOperations(deps.evaluation, deps.authentication),
      ...sourceOperations(deps.sources, deps.authentication),
      ...awsOperations(deps),
      ...awsSetupOperations(deps.awsSetupContext),
      ...githubManagementOperations(deps.githubManagementContext),
      listAtlassianSetups: protectedAtlassianUnavailable,
      operateAtlassianSetup: protectedAtlassianUnavailable,
      ...connectorGovernanceOperations(deps),
      ...connectorManagementOperations(deps),
      ...ingestionOperations(deps.ingestion, deps.authentication, deps.runIngestion),
      ...refineryOperations(deps.refinery, deps.authentication, deps.runRefinery)
    } satisfies Record<Operation, Handler>;
    const response: TransportResponse = await operations[operation](request);
    operationReturned = true;
    if (deps.generationCurrent && operation !== "loadDemoScenario" && operation !== "resetDemo" && operation !== "health") {
      const valid = response.sessionCurrent, current = deps.generationCurrent;
      response.sessionCurrent = () => current() && (valid?.() ?? true);
    }
    return validateResponse(operation, discloseResponse(response, request.requestId));
  } catch (caught) {
    return operationError(operation,request.requestId,caught,operationReturned);
  }
}

export function operationError(operation: Operation, requestId: string, caught: unknown, operationReturned = false): TransportResponse {
    let status: number;
    let code: ApiErrorType["code"];
    let message: string;
    if (caught instanceof RequestError) {
      ({ status, code, message } = caught);
    } else if (caught instanceof AuthenticationError) {
      status = 401; code = "UNAUTHORIZED"; message = caught.message;
    } else if (caught instanceof CsrfError) {
      status = 403; code = "FORBIDDEN"; message = caught.message;
    } else if (caught instanceof LoginThrottledError) {
      status = 429; code = "TOO_MANY_REQUESTS"; message = caught.message;
    } else if (caught instanceof PasswordPolicyError) {
      status = 400; code = "BAD_REQUEST"; message = caught.message;
    } else if (caught instanceof ExecutionNotFoundError || caught instanceof ExecutionProfileUnavailableError || caught instanceof WorkspaceNotFoundError || caught instanceof AgentNotFoundError || caught instanceof PlatformNotFoundError) {
      status = 404; code = "NOT_FOUND"; message = caught.message;
    } else if (caught instanceof AuthorisationDeniedError) {
      status = 403; code = "FORBIDDEN"; message = caught.message;
    } else if (caught instanceof ExecutionConflictError || caught instanceof DuplicateAgentError || caught instanceof AgentConflictError ||
        caught instanceof AuthorisationStateChangedError || caught instanceof PlatformConflictError) {
      status = 409; code = "CONFLICT"; message = caught.message;
    } else if (caught instanceof InvalidAgentError || caught instanceof PlatformInvalidInputError) {
      status = 400; code = "BAD_REQUEST"; message = caught.message;
    } else {
      if (isGitHubManagementOperation(operation)) return validateResponse(operation, githubManagementUnexpected(requestId));
      console.error("Unexpected transport error", requestId, caught);
      status = 500; code = "INTERNAL"; message = "Unexpected server error";
    }
    const rejected = operation === "publishAgentProfile" && !operationReturned && status < 500;
    return validateResponse(operation, { status, body: ApiError.parse({ code, message, requestId,
      ...(rejected && { details: { publicationOutcome: "rejected" } }) }) });
}
