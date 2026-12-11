import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { apiContract, ApiError } from "@agentcontext/contracts";
import { AuditService, AuthenticationError, AuthenticationService, AuthorisationDeniedError, CsrfError, GovernanceService,
  LoginThrottledError, PasswordPolicyError, PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError,
  PolicyAuthorisationService, ResourceGrantService, UserService, WorkspaceService } from "@agentcontext/application";
import { clearThrottle, fingerprint, IamAuthentication, IamPlatform, IamState, loginThrottle, MongoAuditEvents, MongoConnectorMigrations,
  MongoInfrastructure, MongoExecutionStore, MongoResourceGroups, PersistenceError, verifyFoundation, WriteBoundary, verifyGitHubAcceptanceDatabaseRoles, verifyPilotMongoIsolation,type Attribution, type MongoSettings } from "@agentcontext/adapters-mongodb";
import type { AuditEvent } from "@agentcontext/domain";
import type { Clock, IdGenerator, LoginThrottle, PasswordHasher, SourceDirectory } from "@agentcontext/ports";
import { authenticationOperations, discloseResponse, governanceOperations, MAX_BODY_BYTES, operationError, readSessionCookie,
  artifactHandlers, notificationOperations, RequestError, responseCookies, validateResponse, workspaceOperations, type Handler, type Operation, type TransportRequest,
  type TransportResponse, awsSetupOperations, type AwsSetupService } from "@agentcontext/transport";
import { CryptoSessionTokenProvider, ScryptPasswordHasher } from "./security";
import { durableAuthority } from "./durable-authority";
import { currentIam } from "./current-iam";
import { registerBusinessRoutes } from "./routes";
import { durableKnowledge, type ControlledKnowledgeOptions } from "./durable-knowledge";
import { durableTaskAdmission } from "./task-background-admission";
import { grantTaskBackground, reviewTaskBackground, revokeTaskBackground } from "./task-background-authority";
import { ZodError } from "zod";
import { backgroundTaskRequest,isBackgroundTaskOperation } from "./task-background-views";
import { openBackgroundArtifacts } from "./task-background-artifacts";
import { openBackgroundNotifications } from "./task-background-delivery";
import { registerTaskWebhook } from "./task-background-http";
import { executionAuthority,openDurableExecution,type DurableExecutionDependencies } from "./durable-execution";
import { listGitHubAcceptanceRuns,openGitHubAcceptanceGraph,type GitHubAgentOptions } from "./github-acceptance-graph";
import { controlledGitHubProfiles,githubProfileOperation } from "./github-acceptance-profiles";
import { isGitHubRepositoryInvestigation } from "@agentcontext/contracts/github-reads";
import { cursorSequence,type ExecutionRecord } from "@agentcontext/domain/execution";

function services(state: IamState, clock: Clock, ids: IdGenerator, hasher: PasswordHasher, dummyPasswordHash: string,
  throttle: LoginThrottle, failures: AuditEvent[], knowledgeEnabled = false,observeSessionActivity = false) {
  const auth = new IamAuthentication(state,observeSessionActivity), platform = new IamPlatform(state);
  const auditRepo = {
    append: async (event: AuditEvent) => {
      if (event.outcome !== "success") failures.push(event);
      else await auth.audit(event);
    },
    listByOrganisation: async (org: string) => org !== state.organisationId ? [] :
      (await state.list("audit_events",{})).map(({ schemaVersion: _v,...event }) => event)
  };
  const audit = new AuditService(auditRepo,clock,ids);
  const unsupported = async (): Promise<never> => { throw new PlatformNotFoundError("Resource unavailable in durable IAM"); };
  const sources: SourceDirectory = {
    findConnector: async () => null, listConnectors: unsupported,listOrganisationConnectors: unsupported,findConnectorInstallation: unsupported,
    listConnectorResources: unsupported,listConnectorShares: unsupported,listSharedResources: unsupported,requiresActiveConnectorForDerivedContent: unsupported,
    findSource: async (workspaceId,id) => (await state.one("source_bindings",{ workspaceId,id }))?.value ?? null,
    listSources: unsupported,listSnapshots: unsupported
  };
  const deps = { access: { current: () => state.revision() }, accounts: auth.accounts,
    organisations: { findById: async (org: string) => org === state.organisationId ? state.organisation() : null },
    workspaces: platform.workspaces,memberships: platform.memberships,grants: platform.grants,clock,ids,sources,audit };
  const authorisation = new PolicyAuthorisationService(deps);
  const tokens = new CryptoSessionTokenProvider();
  const authentication = new AuthenticationService({ ...deps,organisationId: state.organisationId,hasher,tokens,throttle,dummyPasswordHash,
    sessions: auth.sessions,sessionCreation: auth.issuance,passwordRotation: auth.rotation });
  const management = { ...deps, authorisation,transactions: platform,hasher,tokens };
  const workspaces = new WorkspaceService(management), users = new UserService(management);
  const grants = new ResourceGrantService({ ...management,agents: { listByWorkspace: ws => state.list("profile_bindings",{ workspaceId: ws }) },
    hasAgentConnector: async (workspaceId,id) => {
      const workspace = await state.workspace(workspaceId);
      if (!workspace || workspace.status !== "active") return false;
      const connector = await state.one("connector_activations",{ workspaceId,id,status: "active",mode: workspace.connectorAccessMode });
      return !!connector && (connector.mode !== "managed" ||
        !!await state.one("connector_shares",{ workspaceId,connectorId: id,status: "active" }));
    },
    knowledge: knowledgeEnabled ? {
      findCollection: async (workspaceId,id) => (await state.one("knowledge_collections",{ workspaceId,id }))?.value ?? null,
      findDocument: async (workspaceId,id) => (await state.one("knowledge_documents",{ workspaceId,id }))?.value ?? null,
      findQuickNote: async (workspaceId,id) => (await state.one("knowledge_notes",{ workspaceId,id }))?.value ?? null
    } : { findCollection: unsupported,findDocument: unsupported,findQuickNote: unsupported } });
  const governance = new GovernanceService({ ...management,audit: auditRepo,auditService: audit,
    current: proof => !state.tx.signal.aborted && clock.now().getTime() < (proof.validUntil ?? Infinity) });
  const getAuth = async () => authentication;
  return { auth,authentication,authorisation,platform,workspaces,users,grants,governance, handlers: {
    ...authenticationOperations(getAuth), ...workspaceOperations(async () => workspaces,getAuth),
    ...governanceOperations({ authentication: getAuth,users: async () => users,governance: async () => governance,grants: async () => grants })
  } };
}

type Options = { organisationId: string; origin: string; clock?: Clock; ids?: IdGenerator; hasher?: PasswordHasher;
  knowledge?: ControlledKnowledgeOptions; execution?: DurableExecutionDependencies;
  composeAwsSetup?: (runtime: MongoInfrastructure, clock: Clock, ids: IdGenerator) => Promise<AwsSetupService<Attribution>>;
  trustLoopbackProxy?: boolean;
  pilotIngress?: { proxyCidr: string; expectedUsername: string | undefined };
  tls?: import("node:https").ServerOptions;
  credentialBoundary?: "ordinary" | "session-issuer";
  githubAgent?: GitHubAgentOptions;
};
const domainError = (e: unknown) => e instanceof AuthenticationError || e instanceof AuthorisationDeniedError ||
  e instanceof CsrfError || e instanceof PasswordPolicyError || e instanceof LoginThrottledError || e instanceof RequestError ||
  e instanceof PlatformConflictError || e instanceof PlatformNotFoundError || e instanceof PlatformInvalidInputError;

export async function openDurableIam(config: MongoSettings, options: Options) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || (origin.protocol !== "https:" &&
      (config.environment === "production" || origin.protocol !== "http:" || !["localhost","127.0.0.1","[::1]"].includes(origin.hostname)))) {
    throw new Error("A trusted HTTPS origin or a local development origin is required");
  }
  const clock = options.clock ?? { now: () => new Date() }, ids = options.ids ?? { next: (p: string) => p+"-"+randomUUID() };
  const hasher = options.hasher ?? new ScryptPasswordHasher(), dummy = await hasher.hash(randomUUID());
  const runtime = await MongoInfrastructure.open(config), org = options.organisationId;
  const knowledgeOptions = options.knowledge && { ...options.knowledge,managedSources: structuredClone(options.knowledge.managedSources ?? []),
    ...(options.knowledge.githubSources && { githubSources: options.knowledge.githubSources.map(channel => ({ ...channel })) }),
    ...(options.knowledge.canonicalGitHubSources && { canonicalGitHubSources: { ...options.knowledge.canonicalGitHubSources } }) };
  try {
    if (options.pilotIngress) {
      await verifyPilotMongoIsolation(runtime.db, { workload: "api", expectedUsername: options.pilotIngress.expectedUsername });
    }
    await verifyFoundation(runtime.db);
    const roleDigest = options.credentialBoundary && await verifyGitHubAcceptanceDatabaseRoles(runtime.db,[
      options.credentialBoundary === "ordinary" ? "github-acceptance-ordinary" : "github-acceptance-authentication"
    ]);
    if (!await runtime.transaction("iam-organisation",tx => new IamState(tx,org).organisation())) throw new Error("Bootstrap the configured organisation first");
    const authority = durableAuthority(runtime,org,clock), boundary = new WriteBoundary(runtime,clock,authority);
    const throttle = loginThrottle(runtime,org), audit = new MongoAuditEvents(runtime);
    const setup = await options.composeAwsSetup?.(runtime,clock,ids);
    const setupHandlers = awsSetupOperations(setup ? async (request,write) => {
      let rejected: unknown;
      try {
        const actor = await runtime.transaction("aws-setup-session",async tx => {
          const state = new IamState(tx,org);
          const { authentication,auth } = services(state,clock,ids,hasher,dummy,throttle,[]);
          const token = request.sessionToken ?? "";
          try {
            const user = write ? await authentication.authenticateMutation(token,request.csrfToken ?? "") : await authentication.authenticate(token);
            if (!auth.observedSession) throw new AuthenticationError();
            return { organisationId: org,workspaceId: org,principalId: user.id,sessionId: auth.observedSession.id };
          } catch (error) { rejected = error; throw error; }
        });
        return { actor,service: setup };
      } catch (error) { throw rejected ?? error; }
    } : undefined);
    const observeSessionActivity = options.credentialBoundary === "ordinary";
    const sessionRoutes = new Set<Operation>(["login","logout","currentUser","changePassword"]);
    function knowledgeFor(ws: string,failures: AuditEvent[]) {
      if (!knowledgeOptions) throw new PlatformNotFoundError("Durable knowledge unavailable");
      return durableKnowledge(runtime,org,clock,ids,ws,async (state,token,csrf) => {
        const s = services(state,clock,ids,hasher,dummy,throttle,failures,true,observeSessionActivity);
        const user = csrf === undefined ? await s.authentication.authenticate(token) : await s.authentication.authenticateMutation(token,csrf);
        if (!s.auth.observedSession) throw new AuthenticationError();
        return { user,sessionId: s.auth.observedSession.id,deadline: s.auth.deadline };
      },knowledgeOptions);
    }
    const githubRunReads = new Set<Operation>(["getRepositoryInvestigation","readRunEvents","readExecutionTrace","getRunQuestion","cancelAgentRun"]);
    const taskRunReads = new Set<Operation>(["getInvestigationResult","readRunEvents","getRunQuestion"]);
    function runSummary(record: ExecutionRecord,kind: "repositoryQuestion" | "jiraTask" | "investigation") {
      const { id,agentProfileId,simulationGeneration,status,revision,createdAt,startedAt,completedAt,cancellationRequestedAt,workerAttempts,budget } = record;
      return { id,agentProfileId,simulationGeneration,status,revision,createdAt,startedAt,completedAt,cancellationRequestedAt,workerAttempts,budget,
        kind,profileVersion: record.compositionSnapshot.agentProfileVersion,
        failureCode: record.terminalOutcome?.status === "failed" ? record.terminalOutcome.code : null };
    }
    async function execute(operation: Operation,request: TransportRequest,operationKey?: string,signal?: AbortSignal): Promise<TransportResponse> {
      if (Object.hasOwn(setupHandlers,operation)) {
        try {
          if (request.body !== undefined && request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
            throw new RequestError(415,"UNSUPPORTED_MEDIA_TYPE","Content type must be application/json");
          }
          return validateResponse(operation,discloseResponse(await setupHandlers[operation as keyof typeof setupHandlers](request),request.requestId));
        } catch (error) {
          if (domainError(error)) return operationError(operation,request.requestId,error);
          if (error instanceof PersistenceError && error.code === "not_found")
            return operationError(operation,request.requestId,new PlatformNotFoundError("AWS connector setup unavailable"));
          if (error instanceof PersistenceError && ["duplicate","conflict","write_conflict","transient","unknown_outcome"].includes(error.code))
            return operationError(operation,request.requestId,new PlatformConflictError("AWS setup changed or is already in progress"));
          // Never log request bodies, provider errors or response validation failures on the protected route.
          const status = operation === "readManagedAwsParameters" || (operation === "changeManagedAwsSetup" &&
            error instanceof PersistenceError && error.code === "unavailable") ? 503 : 500;
          return validateResponse(operation,{ status,body: ApiError.parse({ code: "INTERNAL",
            message: "AWS setup is temporarily unavailable",requestId: request.requestId }) });
        }
      }
      const consumed = new Map<string,boolean>(), failures: AuditEvent[] = [];
      const identity = ids.next("iam");
      let initial: number | undefined, logicalError: unknown;
      try {
        const workspace = request.params && typeof request.params === "object" && "id" in request.params ? request.params.id : null;
        const execution = options.execution;
        if (execution?.background && config.environment !== "production" && !options.credentialBoundary && isBackgroundTaskOperation(operation)) {
          const write = apiContract[operation].method !== "GET";
          if (write && !request.trustedOrigin) throw new CsrfError();
          if (write && request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json")
            throw new RequestError(415,"UNSUPPORTED_MEDIA_TYPE","Content type must be application/json");
          if (typeof workspace !== "string") throw new PlatformInvalidInputError("Invalid workspace");
          const outcome = await runtime.transaction("task-owner-request",async tx => {
            const state = new IamState(tx,org);
            const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
            const session = await (write ? authentication.mutationSession(request.sessionToken ?? "",request.csrfToken ?? "") :
              authentication.observationSession(request.sessionToken ?? "")).catch(error => {
                if (domainError(error)) logicalError = error;
                throw error;
              });
            const mode = await state.one("workspace_modes",{ workspaceId: workspace,status: "active" });
            if (!mode || !session.current()) throw new PlatformNotFoundError("Task unavailable");
            const actor = { organisationId: org,workspaceId: workspace,principalId: session.user.id,sessionId: session.sessionId };
            const result = await backgroundTaskRequest(runtime,tx,{ organisationId: org,workspaceId: workspace,ownerId: actor.principalId,
              generation: mode.generation },actor,execution,operation,request).catch(error => {
                if (domainError(error)) logicalError = error;
                else if (error instanceof ZodError || error instanceof SyntaxError) logicalError = new PlatformInvalidInputError("Invalid task request");
                throw error;
              });
            if (!session.current()) throw new AuthenticationError();
            return validateResponse(operation,result);
          });
          return outcome;
        }
        if (execution?.background && execution.taskArtifactStorage && config.environment !== "production" && !options.credentialBoundary &&
          ["listArtifacts","captureArtifact","inspectArtifact","listArtifactVersions","readArtifactVersion","exportArtifactVersion","archiveArtifact"].includes(operation)) {
          const storage = execution.taskArtifactStorage;
          const handlers = artifactHandlers(async (input,write) => {
            if (typeof workspace !== "string") throw new PlatformInvalidInputError("Invalid workspace");
            if (write && !input.trustedOrigin) throw new CsrfError();
            const { actor,session,generation } = await runtime.transaction("task-artifact-requester",async tx => {
              const state = new IamState(tx,org);
              const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
              const session = await (write ? authentication.mutationSession(input.sessionToken ?? "",input.csrfToken ?? "") :
                authentication.observationSession(input.sessionToken ?? "")).catch(error => {
                  if (domainError(error)) logicalError = error;
                  throw error;
                });
              const mode = await state.one("workspace_modes",{ workspaceId: workspace,status: "active" });
              if (!mode) throw new PlatformNotFoundError("Artifact workspace unavailable");
              return { actor: { organisationId: org,workspaceId: workspace,principalId: session.user.id,sessionId: session.sessionId,
                requestId: input.requestId },session,generation: mode.generation };
            });
            const artifacts = await openBackgroundArtifacts(runtime,{ organisationId: org,workspaceId: workspace,ownerId: actor.principalId,
              generation },actor,execution,storage);
            return { artifacts,actor,current: session.current };
          });
          const handler = handlers[operation as keyof typeof handlers];
          if (request.body !== undefined && request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json")
            throw new RequestError(415,"UNSUPPORTED_MEDIA_TYPE","Content type must be application/json");
          return validateResponse(operation,discloseResponse(await handler(request),request.requestId));
        }
        if (execution?.background && config.environment !== "production" && !options.credentialBoundary &&
          ["listTaskNotifications","getTaskNotification","markTaskNotificationRead","getInteractionDestination","createNotificationConversation",
            "listConversationNotifications","deleteNotificationConversation"].includes(operation)) {
          const notificationResponse = await runtime.transaction("task-notification-request",async tx => {
            const handlers = notificationOperations(async (input,write) => {
              if (typeof workspace !== "string") throw new PlatformInvalidInputError("Invalid workspace");
              const state = new IamState(tx,org);
              const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
              if (write && !input.trustedOrigin) throw new CsrfError();
              const session = await (write ? authentication.mutationSession(input.sessionToken ?? "",input.csrfToken ?? "") :
                authentication.observationSession(input.sessionToken ?? "")).catch(error => {
                  if (domainError(error)) logicalError = error;
                  throw error;
                });
              const mode = await state.one("workspace_modes",{ workspaceId: workspace,status: "active" });
              if (!mode) throw new PlatformNotFoundError("Task notification unavailable");
              const actor = { organisationId: org,workspaceId: workspace,principalId: session.user.id,sessionId: session.sessionId };
              const notifications = await openBackgroundNotifications(tx,{ organisationId: org,workspaceId: workspace,
                ownerId: actor.principalId,generation: mode.generation },execution,actor);
              return { notifications, actor: { ...actor,requestId: input.requestId },current: session.current };
            });
            const handler = (handlers as Partial<Record<Operation,Handler>>)[operation];
            if (!handler) return null;
            if (request.body !== undefined && request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json")
              throw new RequestError(415,"UNSUPPORTED_MEDIA_TYPE","Content type must be application/json");
            const response = await handler(request).catch(error => {
              if (domainError(error)) logicalError = error;
              throw error;
            });
            return validateResponse(operation,discloseResponse(response,request.requestId));
          });
          if (notificationResponse) return notificationResponse;
        }
        if (operation === "reviewTaskBackground" || operation === "confirmTaskBackground" || operation === "revokeTaskBackground") {
          const execution = options.execution;
          if (!execution?.background || config.environment === "production" || options.credentialBoundary)
            return operationError(operation,request.requestId,new PlatformNotFoundError("Background task authority unavailable"));
          if (!request.trustedOrigin) return operationError(operation,request.requestId,new CsrfError());
          if (request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json")
            return operationError(operation,request.requestId,new RequestError(415,"UNSUPPORTED_MEDIA_TYPE","Content type must be application/json"));
          const route = apiContract[operation], params = route.pathParams.safeParse(request.params);
          const input = route.body.safeParse(JSON.parse(request.body ?? "null"));
          if (!params.success || !input.success)
            return operationError(operation,request.requestId,new PlatformInvalidInputError("Invalid task consent request"));
          const { id: workspaceId,taskId } = params.data;
          try {
            const data = await runtime.transaction("task-consent-request",async tx => {
              const state = new IamState(tx,org);
              const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
              const { user,sessionId } = await authentication.mutationSession(request.sessionToken ?? "",request.csrfToken ?? "").catch(error => {
                if (domainError(error)) logicalError = error;
                throw error;
              });
              const actor = { organisationId: org,workspaceId,principalId: user.id,sessionId };
              if (operation === "reviewTaskBackground") return reviewTaskBackground(tx,actor,taskId,input.data,execution);
              if (operation === "confirmTaskBackground") return grantTaskBackground(tx,actor,taskId,input.data,execution);
              await revokeTaskBackground(tx,actor,taskId,input.data,execution);
              return { revoked: true };
            });
            return validateResponse(operation,{ status: 200,body: { data } });
          } catch (error) {
            if (error instanceof PersistenceError && error.code === "not_found")
              return operationError(operation,request.requestId,new PlatformNotFoundError("Background task authority unavailable"));
            throw error;
          }
        }
        if (execution?.background && config.environment !== "production" && !options.credentialBoundary && taskRunReads.has(operation)) {
          const { id: workspaceId,executionId } = apiContract.getInvestigationResult.pathParams.parse(request.params);
          const selected = await runtime.transaction("task-run-reader",async tx => {
            const state = new IamState(tx,org);
            const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
            const { user,sessionId } = await authentication.observationSession(request.sessionToken ?? "").catch(error => {
              if (domainError(error)) logicalError = error;
              throw error;
            });
            const mode = await state.one("workspace_modes",{ workspaceId,status: "active" });
            const row = mode && await state.one("exec_records",{ workspaceId,executionId,simulationGeneration: mode.generation,principalId: user.id });
            return mode && row?.value.background && { actor: { organisationId: org,workspaceId,principalId: user.id,sessionId },
              generation: mode.generation };
          });
          if (selected) {
            const { actor,generation } = selected;
            const store = new MongoExecutionStore(runtime,actor,generation,executionAuthority(execution),clock,ids,signal);
            if (operation === "readRunEvents") {
              const query = apiContract.readRunEvents.query.parse(request.query ?? {});
              const after = query.after === undefined ? 0 : cursorSequence(query.after,executionId,generation);
              if (after === null) throw new PlatformInvalidInputError("Invalid execution cursor");
              const observed = await store.observe(executionId,after,true);
              if (!observed.page) throw new PlatformConflictError("Execution cursor unavailable. Reload the execution.");
              return validateResponse(operation,{ status: 200,body: { data: { run: runSummary(observed.record,"investigation"),...observed.page } } });
            }
            const data = await store.content(executionId,operation === "getRunQuestion" ? "input" : "result");
            if (data === null) throw new PersistenceError("not_found");
            return validateResponse(operation,{ status: 200,body: { data } });
          }
          if (!options.githubAgent) throw new PersistenceError("not_found");
        }
        if (options.githubAgent && workspace === options.githubAgent.workspaceId && githubProfileOperation(operation)) {
          const write = operation === "publishAgentProfile" || operation === "validateAgentTemplate";
          if (write && !request.trustedOrigin) throw new CsrfError();
          const token = request.sessionToken ?? "";
          const { actor,generation } = await runtime.transaction("github-profile-requester",async tx => {
            const state = new IamState(tx,org);
            const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
            const { user,sessionId } = write ? await authentication.mutationSession(token,request.csrfToken ?? "") :
              await authentication.observationSession(token);
            const mode = await state.one("workspace_modes",{ workspaceId: workspace,status: "active" });
            const ws = await state.workspace(workspace);
            if (!mode || ws?.type !== "agent") throw new PersistenceError("not_found");
            return { actor: { organisationId: org,workspaceId: workspace,principalId: user.id,sessionId },generation: mode.generation };
          });
          const handle = controlledGitHubProfiles(runtime,actor,generation,token,options.githubAgent,clock,ids);
          return validateResponse(operation,await handle(operation,request));
        }
        if (options.githubAgent && workspace === options.githubAgent.workspaceId && operation === "listAgentRuns") {
          const { after } = apiContract.listAgentRuns.query.parse(request.query ?? {});
          const { actor,generation } = await runtime.transaction("github-list-runs-requester",async tx => {
            const state = new IamState(tx,org);
            const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
            const { user,sessionId } = await authentication.observationSession(request.sessionToken ?? "");
            const mode = await state.one("workspace_modes",{ workspaceId:workspace,status:"active" });
            if (!mode) throw new PersistenceError("not_found");
            return { actor:{ organisationId:org,workspaceId:workspace,principalId:user.id,sessionId },generation:mode.generation };
          });
          const { items,next } = await listGitHubAcceptanceRuns(runtime,actor,generation,options.githubAgent,clock,ids,after ?? null);
          return { status:200,body:apiContract.listAgentRuns.responses[200].parse({
            data:{ runs:items.map(item => runSummary(item,"repositoryQuestion")),next } }) };
        }
        if (options.githubAgent && githubRunReads.has(operation)) {
          const { id: workspaceId,executionId } = apiContract.getRepositoryInvestigation.pathParams.parse(request.params);
          if (workspaceId !== options.githubAgent.workspaceId) throw new PersistenceError("not_found");
          const cancel = operation === "cancelAgentRun";
          if (cancel && !request.trustedOrigin) throw new CsrfError();
          if (cancel) apiContract.cancelAgentRun.body.parse(JSON.parse(request.body ?? "null"));
          const proof = { sessionToken: request.sessionToken ?? "",csrfToken: request.csrfToken ?? "" };
          const { actor,generation,selection } = await runtime.transaction("github-result-requester",async tx => {
            const state = new IamState(tx,org);
            const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
            const { user,sessionId } = cancel ? await authentication.mutationSession(proof.sessionToken,proof.csrfToken) :
              await authentication.observationSession(proof.sessionToken);
            const mode = await state.one("workspace_modes",{ workspaceId,status: "active" });
            const record = mode && (await state.one("exec_records",{ workspaceId,executionId,simulationGeneration: mode.generation,
              principalId: user.id }))?.value;
            const binding = record?.compositionSnapshot.connectorBindings[0];
            if (!mode || !record || !isGitHubRepositoryInvestigation(record.compositionSnapshot) || !binding || binding.resourceIds.length !== 1)
              throw new PersistenceError("not_found");
            return { actor: { organisationId: org,workspaceId,principalId: user.id,sessionId },generation: mode.generation,
              selection: { connectorId: binding.connectorId,repositoryId: Number(binding.resourceIds[0]) } };
          });
          const host = await openGitHubAcceptanceGraph(runtime,actor,generation,options.githubAgent,selection,proof,clock,ids);
          if (operation === "readRunEvents") {
            const query = apiContract.readRunEvents.query.parse(request.query ?? {});
            const after = query.after === undefined ? 0 : cursorSequence(query.after,executionId,generation);
            if (after === null) throw new PlatformInvalidInputError("Invalid execution cursor");
            const observed = await host.store.observe(executionId,after,true);
            if (!observed.page) throw new PlatformConflictError("Execution cursor unavailable. Reload the execution.");
            return { status: 200,body: apiContract.readRunEvents.responses[200].parse({
              data: { run:runSummary(observed.record,"repositoryQuestion"),...observed.page } }) };
          }
          if (operation === "readExecutionTrace") {
            const query = apiContract.readExecutionTrace.query.parse(request.query ?? {});
            return { status:200,body:apiContract.readExecutionTrace.responses[200].parse({
              data:await host.repositoryTrace(executionId,query.after) }) };
          }
          if (operation === "getRunQuestion") return { status: 200,body: apiContract.getRunQuestion.responses[200].parse({
            data: await host.store.content(executionId,"input") }) };
          if (cancel) {
            const record = await host.store.findById(executionId);
            if (!record.completedAt) await host.store.requestCancellation(executionId,record.revision);
            return { status: 200,body: apiContract.cancelAgentRun.responses[200].parse({
              data:runSummary(await host.store.findById(executionId),"repositoryQuestion") }) };
          }
          return { status: 200,body: apiContract.getRepositoryInvestigation.responses[200].parse({ data: await host.repositoryResult(executionId) }) };
        }
        if (operation === "startAgentRun" && (options.execution || options.githubAgent)) {
          if (!request.trustedOrigin) throw new CsrfError();
          const route = apiContract.startAgentRun;
          const params = route.pathParams.safeParse(request.params);
          const input = route.body.safeParse(JSON.parse(request.body ?? "null"));
          if (!params.success || !input.success) throw new PlatformInvalidInputError("Invalid execution admission");
          const workspaceId = params.data.id;
          const admission = await runtime.transaction("execution-requester",async tx => {
            const state = new IamState(tx,org);
            const { authentication } = services(state,clock,ids,hasher,dummy,throttle,failures,false,observeSessionActivity);
            const { user,sessionId } = await authentication.mutationSession(request.sessionToken ?? "",request.csrfToken ?? "").catch(error => {
              if (domainError(error)) logicalError = error;
              throw error;
            });
            const mode = await state.one("workspace_modes",{ workspaceId,status: "active" });
            if (!mode) throw new PersistenceError("not_found");
            return { actor: { organisationId: org,workspaceId,principalId: user.id,sessionId },generation: mode.generation };
          });
          if ("repositoryQuestion" in input.data && options.githubAgent?.workspaceId === workspaceId) {
            const selection = await runtime.transaction("github-run-binding",async tx => {
              const state = new IamState(tx,org);
              const profile = await state.one("profile_bindings",{ workspaceId,id: input.data.agentProfileId });
              const version = profile && await state.one("profile_versions",{ workspaceId,"value.id": profile.value.currentVersionId,
                "value.agentProfileId": profile.id });
              const binding = version?.value.connectorBindings[0];
              if (!profile || profile.value.status !== "active" || !binding || binding.resourceIds.length !== 1)
                throw new PersistenceError("not_found");
              return { connectorId: binding.connectorId,repositoryId: Number(binding.resourceIds[0]) };
            });
            const proof = { sessionToken: request.sessionToken ?? "",csrfToken: request.csrfToken ?? "" };
            const host = await openGitHubAcceptanceGraph(runtime,admission.actor,admission.generation,options.githubAgent,selection,proof,clock,ids);
            const admitted = await host.admit(input.data);
            if (!admitted.completedAt) {
              const duration = Math.min(60_000,admitted.effectiveLimits.maxDurationMs);
              const { githubAgent } = options;
              const timeout = githubAgent.observations === "fixture" && githubAgent.foregroundTimeout
                ? githubAgent.foregroundTimeout(duration) : AbortSignal.timeout(duration);
              await host.run(admitted.id,ids.next("github-foreground-worker"),duration,signal ? AbortSignal.any([signal,timeout]) : timeout);
            }
            return { status: 202,body: route.responses[202].parse({ data: runSummary(await host.store.findById(admitted.id),"repositoryQuestion") }) };
          }
          if (!("jiraTask" in input.data) || !options.execution) throw new PlatformInvalidInputError("Unsupported durable graph input");
          const host = await openDurableExecution(runtime,admission.actor,admission.generation,options.execution);
          const admitted = await host.admit(input.data);
          return { status: 202,body: route.responses[202].parse({ data: runSummary(await host.store.findById(admitted.id),"jiraTask") }) };
        }
        if (knowledgeOptions) {
          const params = request.params;
          const ws = params && typeof params === "object" && "id" in params && typeof params.id === "string" ? params.id : "";
          const knowledge = knowledgeFor(ws,failures);
          // Agent resource permission checks still belong to the IAM composition.
          const evaluation = operation === "evaluatePermission" && apiContract.evaluatePermission.body.safeParse(JSON.parse(request.body ?? "null") as unknown);
          const handler = evaluation && (!evaluation.success || !["knowledge-collection","knowledge-document","quick-note","knowledge-source"].includes(evaluation.data.resourceType))
            ? undefined : knowledge.handlers[operation];
          if (handler) {
            const response = validateResponse(operation,await knowledge.replay(operation,request,operationKey) ?? await handler(request));
            await knowledge.disclose();
            return response;
          }
        }
        const outcome = await runtime.transaction("iam-"+operation,async tx => {
          failures.length = 0;
          logicalError = undefined;
          const sequence = new Map<string,number>();
          const stableIds = { next(prefix: string) {
            const n = sequence.get(prefix) ?? 0;
            sequence.set(prefix,n+1);
            return prefix+"-"+identity+"-"+n;
          } };
          const state = new IamState(tx,org);
          async function pinRevision() {
            const before = await state.revision();
            initial ??= before;
            if (before !== initial) throw new PersistenceError("conflict");
          }
          if (operation !== "login") await pinRevision();
          const s = services(state,clock,stableIds,hasher,dummy,{
            async consume(key,time) {
              if (!consumed.has(key)) consumed.set(key,await throttle.consume(key,time));
              if (key.startsWith("account:") && consumed.get(key)) await pinRevision();
              return consumed.get(key)!;
            }, clear: key => clearThrottle(state,key)
          },failures,!!knowledgeOptions,observeSessionActivity);
          const handlers: Partial<Record<Operation,Handler>> = s.handlers;
          try {
            const handler = handlers[operation];
            if (!handler) return { response: { status: 404,body: ApiError.parse({ code: "NOT_FOUND",
              message: "Operation unavailable in the durable IAM host",requestId: request.requestId }) },revision: initial!,deadline: Infinity };
            const digest = operationKey && (operation === "addMember" || operation === "resetUserCredentials") && request.sessionToken ?
              await new CryptoSessionTokenProvider().hash(request.sessionToken) : null;
            const prior = digest ? await state.session({ secretHash: digest },clock.now()) : null;
            const key = prior && operationKey ? { organisationId: org,principalId: prior.userId,sessionId: prior.id,operationId: operationKey } : null;
            // Only these operations accept a replay key. Rotation is bound to its consumed session.
            const receipted = key && (operation === "addMember" || operation === "resetUserCredentials");
            const payload = receipted ? fingerprint({ operation,params: request.params,body: JSON.parse(request.body ?? "null") as unknown }) : null;
            const existing = receipted ? await state.one("iam_receipts",key) : null;
            let response: TransportResponse;
            if (existing && prior) {
              if (!request.trustedOrigin) throw new CsrfError();
              const user = await s.authentication.authenticateMutation(request.sessionToken ?? "",request.csrfToken ?? "");
              if (existing.operation !== operation || existing.fingerprint !== payload) throw new PlatformConflictError("Operation key already used");
              if (operation === "resetUserCredentials") {
                await s.authorisation.require({ organisationId: org,principalId: user.id,requestId: request.requestId,action: "organisation:user:manage" });
                throw new PlatformConflictError("Reset committed. Request a new authorised reset to obtain a new temporary password.");
              }
              const { id: workspaceId } = apiContract.addMember.pathParams.parse(request.params);
              await s.authorisation.require({ organisationId: org,principalId: user.id,workspaceId,requestId: request.requestId,action: "membership:invite" });
              const member = await state.one("iam_memberships",{ workspaceId,id: existing.resourceId,status: "active" });
              if (!member) throw new PlatformNotFoundError("Membership unavailable");
              const { organisationId: _o,schemaVersion: _v,...membership } = member;
              const account = await state.account({ id: member.userId });
              if (!account) throw new PlatformNotFoundError("Account unavailable");
              response = { status: 201, body: { data: { membership,user: account.user } } };
            } else {
              response = await handler(request);
              if (receipted && payload) {
                const resourceId = operation === "addMember" ? apiContract.addMember.responses[201].parse(response.body).data.membership.id :
                  apiContract.resetUserCredentials.pathParams.parse(request.params).id;
                await state.insert("iam_receipts",{ ...key,schemaVersion: 1,operation,fingerprint: payload,resourceId,timestamp: clock.now().toISOString() });
              }
            }
            response = validateResponse(operation,discloseResponse(response,request.requestId));
            if (response.status >= 400 || clock.now().getTime() >= s.auth.deadline) throw new AuthenticationError();
            const revision = await state.revision();
            await state.fence(revision);
            if (clock.now().getTime() >= s.auth.deadline) throw new AuthenticationError();
            return { response,revision,deadline: s.auth.deadline };
          } catch (error) {
            if (domainError(error)) logicalError = error;
            throw error;
          }
        });
        if (operation !== "logout") {
          const current = await runtime.transaction("iam-disclosure",async tx => {
            const state = new IamState(tx,org);
            if (await state.revision() !== outcome.revision) return false;
            await state.fence(outcome.revision);
            return clock.now().getTime() < outcome.deadline;
          });
          if (!current || clock.now().getTime() >= outcome.deadline) throw new PersistenceError("conflict");
        }
        return outcome.response;
      } catch (error) {
        if (operation === "startAgentRun" && (options.execution || options.githubAgent) && domainError(error)) return operationError(operation,request.requestId,error);
        if ((operation === "startAgentRun" || operation === "listAgentRuns" || githubRunReads.has(operation) || !!options.githubAgent && githubProfileOperation(operation)) &&
            (options.execution || options.githubAgent) && error instanceof PersistenceError && error.code === "not_found") {
          return operationError(operation,request.requestId,new PlatformNotFoundError("Resource unavailable"));
        }
        if (options.execution?.background && (isBackgroundTaskOperation(operation) || taskRunReads.has(operation) ||
          ["listTaskNotifications","getTaskNotification","markTaskNotificationRead","getInteractionDestination","createNotificationConversation",
            "listConversationNotifications","deleteNotificationConversation","listArtifacts","captureArtifact","inspectArtifact","listArtifactVersions",
            "readArtifactVersion","exportArtifactVersion","archiveArtifact"].includes(operation))) {
          if (domainError(error)) return operationError(operation,request.requestId,error);
          if (error instanceof PersistenceError && error.code === "not_found")
            return operationError(operation,request.requestId,new PlatformNotFoundError("Protected task resource unavailable"));
          if (error instanceof ZodError || error instanceof SyntaxError || error instanceof PersistenceError && error.code === "invalid_input")
            return operationError(operation,request.requestId,new PlatformInvalidInputError("Invalid task request"));
        }
        if (logicalError) {
          for (const event of failures) await audit.append(event);
          return operationError(operation,request.requestId,logicalError);
        }
        const conflict = error instanceof PersistenceError && ["conflict","write_conflict","duplicate","transient"].includes(error.code);
        if (knowledgeOptions && error instanceof PersistenceError && error.code === "not_found")
          return operationError(operation,request.requestId,new PlatformNotFoundError("Resource unavailable"));
        const stale = 409 in apiContract[operation].responses ? new PlatformConflictError("State changed. Retry the request.") : new AuthenticationError();
        return operationError(operation,request.requestId,conflict ? stale : error);
      }
    }
    const app = Fastify({ logger: false, bodyLimit: MAX_BODY_BYTES,genReqId: () => ids.next("request"),
      trustProxy: options.pilotIngress?.proxyCidr ?? (options.trustLoopbackProxy ? "loopback" : false),
      ...(options.tls && { https: options.tls }) });
    app.addHook("onClose",() => runtime.close());
    if (options.pilotIngress) {
      app.get("/healthz", async () => ({ status: "alive" }));
      app.get("/readyz", async (_request, reply) => {
        try { await runtime.db.command({ ping: 1 }, { timeoutMS: 2500 }); return { status: "ready" }; }
        catch { return reply.code(503).send({ status: "unavailable" }); }
      });
    }
    app.setErrorHandler((error,req,reply) => {
      const statusCode = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
      const status = statusCode === 413 || statusCode === 415 || statusCode === 400 ? statusCode : 500;
      return reply.code(status).send(ApiError.parse({ code: status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" :
        status === 400 ? "BAD_REQUEST" : "INTERNAL",message: status === 500 ? "Unexpected server error" : "Invalid request",requestId: req.id }));
    });
    if (options.execution?.background && config.environment !== "production" && !options.credentialBoundary) {
      registerTaskWebhook(app,org,clock,durableTaskAdmission(runtime,options.execution));
    }
    registerBusinessRoutes(app,async (operation,req,reply) => {
      const csrf = req.headers["x-csrf-token"], key = req.headers["idempotency-key"];
      reply.header("cache-control","no-store");
      if ((options.credentialBoundary === "ordinary" && sessionRoutes.has(operation)) ||
          (options.credentialBoundary === "session-issuer" && !sessionRoutes.has(operation))) {
        return reply.code(404).send(ApiError.parse({ code: "NOT_FOUND",message: "Operation unavailable",requestId: req.id }));
      }
      if (config.environment === "production" && req.protocol !== "https") {
        return reply.code(403).send(ApiError.parse({ code: "FORBIDDEN",message: "HTTPS required",requestId: req.id }));
      }
      if (key !== undefined && (typeof key !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/u.test(key))) {
        return reply.code(400).send(ApiError.parse({ code: "BAD_REQUEST",message: "Invalid operation key",requestId: req.id }));
      }
      const cancellation = new AbortController();
      reply.raw.once("close",() => cancellation.abort());
      const result = await execute(operation,{ requestId: req.id,params: req.params,query: req.query,
        contentType: req.headers["content-type"] ?? null,body: req.body === undefined ? undefined : JSON.stringify(req.body),
        sessionToken: readSessionCookie(req.headers.cookie),csrfToken: typeof csrf === "string" ? csrf : null,clientKey: req.ip,
        trustedOrigin: (!req.headers.origin || req.headers.origin === origin.origin) && req.headers["sec-fetch-site"] !== "cross-site" },key,cancellation.signal);
      const cookies = responseCookies(result.cookies,origin.protocol === "https:",true);
      if (cookies.length) reply.header("set-cookie",cookies);
      return reply.code(result.status).send(result.status === 204 ? undefined : result.body);
    });
    return { app,authority,audit,roleDigest,assistantRetrieval(token: string,workspaceId: string) {
      if (!knowledgeOptions?.productionRetrieval) throw new PlatformNotFoundError("Production retrieval unavailable");
      return knowledgeFor(workspaceId,[]).assistantRetrieval(token);
    },current: currentIam(runtime,org,clock),groups: new MongoResourceGroups(boundary),migrations: new MongoConnectorMigrations(boundary,ids),
      close: () => app.close() };
  } catch (error) { await runtime.close(); throw error; }
}
