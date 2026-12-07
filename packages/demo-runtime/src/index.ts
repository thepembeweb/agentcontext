import { GitHubRepositoryInvestigation, githubRepositoryInvestigationSchema, githubReadCatalogue, githubAgentReads,
  githubAgentReadId, githubReadVersion } from "@agentcontext/contracts/github-reads";
import { githubFixtureSnapshot } from "./github-repository-tools";
import { githubRepositoryReplay } from "./github-repository-replay";
import { fixtureGitHubManagement } from "./github-management";
import { qaFixturePlan, qaFixtureStatus, qaFixtureVersion, qaOwner, qaProfile, type QaProfileId } from "./qa-profiles";
import { qaGrants, qaUsers } from "./fixtures";
import { prepareQaGitHub, prepareQaIndependentAws, prepareQaKnowledgeReview, prepareQaRepositoryProfile, prepareQaRunbooksSource, prepareQaTaskDraft } from "./qa-preparation";
import { ScenarioControls } from "./scenario-controls";
import { demoScenarios, scenarioManifest } from "./scenario-manifests";
import { OperationalClock } from "./virtual-clock";
import type { ControlVersion, LabChange, FaultName, QaPreparationId } from "@agentcontext/contracts";
export { demoTransportContext } from "./transport-context";
import { simulatedAwsSetup } from "./aws-setup";
export { demoScenarios } from "./scenario-manifests";
import { createAuthoringModel } from "./skill-authoring";
import { PlatformNotFoundError, AgentEvaluationService, AgentTasks, ScoutService, TaskMonitoring, TaskNotifications, TriggerAuthority, TriggerService, taskExecutionCurrent, triggerVersionForExecution } from "@agentcontext/application";
import { observedClock, InMemoryScouts, InMemoryTaskNotifications, InMemoryTriggers } from "@agentcontext/adapters-mock";
import { AgentTaskConfigurationDto, maximumAdvanceMs, QaGenerationPreparation, TemplateConfigurationDto, TemplatePublicationDto } from "@agentcontext/contracts";
import { compatibleMonitoringPolicy } from "@agentcontext/domain";
import { ScoutPolicyDto } from "@agentcontext/contracts";
import { ArtifactService } from "@agentcontext/application";
import { InMemoryArtifactRepository, InMemoryArtifactStorage } from "@agentcontext/adapters-mock";
import { artifactSources } from "./artifact-sources";
import { serializeReport } from "./report-export";
import { isScoutInvestigation, canonicalJson } from "@agentcontext/domain";
import { LambdaMonitoringInputDto } from "@agentcontext/contracts/lambda-scout";
import { lambdaScoutEvidence, scoutFixtureEvidence } from "./scout-evidence";
import { taskMonitoringEvidence } from "./task-monitoring-evidence";
import { notificationAuthority } from "./task-notification-authority";
import { AgentDatasetInputDto, AgentEvalSubmitDto, AgentJudgeReplyDto } from "@agentcontext/contracts";
import { InMemoryAgentEvaluations, ScriptedAgentJudge } from "@agentcontext/adapters-mock";
import { projectEvaluationTask } from "./agent-evaluation";
import { validApprovalRecord } from "@agentcontext/domain";
import { recordTrace } from "@agentcontext/ports/execution";
import { ConnectorGovernance, ConnectorMigrations, prepareAwsMigration, prepareKnowledgeMigration, ResourceGroups, type PreparedBindings } from "@agentcontext/application";
import { InMemoryResourceGroups } from "@agentcontext/adapters-mock";
import { InMemoryConnectorGovernance, simulatedResources } from "@agentcontext/adapters-mock";
import { permitsCredential, sourceAuthentication, type CredentialAuthority } from "@agentcontext/domain";
import { guardrailLimits, safeContent, knowledgeMessages, investigationMessages } from "@agentcontext/domain";
import { showcaseTemplate, systemTemplates, withManagementCatalog } from "./management-catalog";
import { safeCheckpointModelContent } from "./protected-model-history";
import { validKnowledgeArtifact } from "./knowledge-artifact";
import { NativeGraphEnvelopeDto, RuntimeGraphStateDto } from "@agentcontext/contracts/graph-runtime";
import { ToolAttemptReceiptDto } from "@agentcontext/contracts/execution";
import { JiraCreateInputDto, JiraTaskResultDto } from "@agentcontext/contracts/jira-write";
import { isJiraCreate, jiraCreate, jiraProjectId, sameWriteOperation, type WriteOperationBinding } from "@agentcontext/domain";
import { sameToolAttemptReceipt } from "@agentcontext/domain/execution";
import { SyntheticJira, jiraConnectorId, type JiraFaults } from "@agentcontext/adapters-mock/execution";
import { jiraSeed, jiraProfile, jiraReviewPolicy, jiraOutput } from "./jira-task";
import { KnowledgeHitsDto, KnowledgeQuestionDto } from "@agentcontext/contracts/knowledge-assistant";
import { knowledgeSearch, knowledgeTools } from "./knowledge-tools";
import { seedKnowledgeScenario, knowledgeReplay } from "./knowledge-scenario";
import { InvestigationReportDto, ProtectedInvestigationInputDto } from "@agentcontext/contracts/investigation";
import { investigationReplay } from "./investigation-replay";
import { publishedKnowledgeTool } from "./published-tool";
import {
  InMemoryApprovals, InMemoryToolPolicies, InMemoryCompositionRepository, InMemoryLoginThrottle, InMemoryPlatformStore, SeededAgents, SequentialIdGenerator
} from "@agentcontext/adapters-mock";
import {
  HumanApprovals, ToolPolicyEvaluation, ToolPolicyManagement, AgentManagementService, AgentService, AuditService, AuthenticationService, CompositionValidator, GovernanceService, IngestionService, KnowledgeService,
  PublicationService, PlatformInvalidInputError, PlatformConflictError, PolicyAuthorisationService, RefineryService, ResourceGrantService, RetrievalService,
  EvaluationService, KnowledgeFreshnessService, SourceService, UserService, WorkspaceService, extractIngestion, type RefineryExecution, type RequestActor
} from "@agentcontext/application";
import {
  readScopedPublication, ExecutionCancellationRegistry, ExecutionService, ExecutionWorker
} from "@agentcontext/application/execution";
import {
  NativeApprovalInterruptDto, ApprovalBindingDto, ResolveApprovalDto, ToolPermissionPolicyDto, ToolPolicyInputDto, ProfileProposalDto, SkillProposalDto, AgentDto, AuditEventDto, DemoScenarioId, DocumentRevisionDto, KnowledgeCollectionDto, KnowledgeDocumentDto,
  OrganisationDto, QuickNoteDto, ResourceGrantDto, UserDto, WorkspaceDto, WorkspaceMembershipDto
} from "@agentcontext/contracts";
import {
  AgentCompositionDto, ArchetypeDefinitionDto, ModelCapabilitiesDto, RequestedExecutionLimitsDto,
  SharedDefinitionScopeDto, SkillDefinitionDto, ToolDefinitionDto
} from "@agentcontext/contracts/agent-composition";
import type { AuditEvent, RefineryRecord, RequestedExecutionLimits } from "@agentcontext/domain";
import type { AccountRecord, AuthorisationWriteProof, Clock, CompositionDefinitions, DurableIdentityRepository, DurableIdentityState, LambdaDataProvider, ModelScheduler, PasswordHasher, SessionTokenProvider } from "@agentcontext/ports";
import {
  InMemoryExecutionTraces, InMemoryExecutionQueue, InMemoryExecutionRepository, ScriptedExecutionHandler
} from "@agentcontext/adapters-mock/execution";
import type { ExecutionHandler } from "@agentcontext/ports/execution";
import {
  demoGrants, demoKnowledgeCollections, demoKnowledgeDrafts, demoQuickNotes, demoMemberships, demoOrganisation, demoPassword, demoUsers, demoWorkspaces
} from "./fixtures";
import { checkoutConnectorId, checkoutLambda, compositionSeed, investigationSeed, knowledgeSeed } from "./agent-composition";
import { ToolConnectorDirectory, InMemoryAwsConnectors, SyntheticAwsProvider, InMemoryToolResults, SyntheticMetricsAdapter, SyntheticLambdaData } from "@agentcontext/adapters-mock/execution";
import { AwsConnectorService } from "@agentcontext/application";
import { AwsSettingsDto, AwsIndependentInput, AwsOperationInput, AwsShareInput, AwsIdentityObservationDto, AwsRegionalObservationDto } from "@agentcontext/contracts";
import { awsAccessProfile, awsReadCapabilities, awsRegions } from "@agentcontext/domain";
import { createToolGateway } from "./tool-gateway";
import type { ToolGateway } from "@agentcontext/ports/execution";
import { executionCodecs, systemExecutionScheduler } from "./execution-runtime";

export * from "./approval-fixtures";
export * from "./tool-policy-fixtures";
export * from "./browser-security";
export * from "./fixtures";
export { qaFixturePlan, qaFixtureStatus, qaFixtureVersion, qaProfile, type QaProfileId, type QaRuntimeMode } from "./qa-profiles";
export { ScenarioControls } from "./scenario-controls";
export { VirtualClock, OperationalClock } from "./virtual-clock";

export class SystemClock implements Clock {
  now(): Date { return new Date(); }
}

import { ApprovalReconciler } from "@agentcontext/application/execution";
import { ExecutionPump } from "./execution-pump";
import { WriteReconciler } from "./write-reconciler";

import { TraceDetailDto } from "@agentcontext/contracts";
import { ExecutionStatuses, traceStages } from "@agentcontext/domain/execution";

export interface DemoRuntimeOptions {
  /** System definitions supplied by the runtime composition root. */
  templates?: import("@agentcontext/domain").TemplateRegistry;
  beforeTraceAppend?: (detail: import("@agentcontext/domain/execution").TraceDetail) => void;
  clock: Clock;
  hasher: PasswordHasher;
  tokens: SessionTokenProvider;
  executionHandler?: ExecutionHandler;
  executionHandlerFactory?: (catalog: CompositionDefinitions, tools: ToolGateway, approvals: HumanApprovals, elapsedClock: Clock, consume: (id: FaultName) => boolean, scheduler: ModelScheduler) => ExecutionHandler;
  executionScheduler?: ModelScheduler;
  jiraFaults?: JiraFaults;
  syntheticMetricsAdapter?: SyntheticMetricsAdapter;
  syntheticLambdaData?: LambdaDataProvider;
  syntheticExternalId?: () => string;
  executionLeaseDurationMs?: number;
  executionCeilings?: RequestedExecutionLimits;
  minimumTaskIntervalMinutes?: number;
  qaProfileId?: QaProfileId;
  bootstrapOwner?: AccountRecord;
  identities?: DurableIdentityRepository;
  refineryWorkflow?: (transition: () => Promise<RefineryRecord>) => Promise<RefineryRecord>;
}

export type DemoScenarioIdType = (typeof DemoScenarioId.options)[number];
const fixtureHashCache = new WeakMap<PasswordHasher, Promise<{ users: string[]; dummy: string }>>();

const qaHashCache = new WeakMap<PasswordHasher, Promise<{ users: string[]; dummy: string }>>();

function fixtureHashes(hasher: PasswordHasher, includeQa = false): Promise<{ users: string[]; dummy: string }> {
  const cache = includeQa ? qaHashCache : fixtureHashCache;
  const cached = cache.get(hasher);
  if (cached) return cached;
  const pending = Promise.all([
    Promise.all([...demoUsers, ...(includeQa ? qaUsers : [])].map(() => hasher.hash(demoPassword))),
    hasher.hash("Synthetic-invalid-account-password!")
  ]).then(([users, dummy]) => ({ users, dummy })).catch((error: unknown) => {
    cache.delete(hasher);
    throw error;
  });
  cache.set(hasher, pending);
  return pending;
}

function seedEvent(id: string, workspaceId: string, resourceType: string, resourceId: string, scenario: DemoScenarioIdType): AuditEvent {
  return AuditEventDto.parse({
    id: `seed-${id}`, organisationId: demoOrganisation.id, workspaceId, actorId: null, action: "demo:seed",
    resourceType, resourceId, outcome: "success", requestId: `seed-${scenario}`,
    timestamp: demoOrganisation.createdAt, metadata: {}
  });
}

const defaultExecutionCeilings: RequestedExecutionLimits = {
  maxSteps: 100, maxToolInvocations: 100, maxDurationMs: 60_000, maxRetries: 3,
  maxTotalTokens: 100_000, maxCostUsdMicros: 10_000_000
};

async function buildState(
  host: DemoRuntimeOptions,
  scenario: DemoScenarioIdType,
  repository: DurableIdentityRepository,
  simulationGeneration: number,
  currentGeneration: () => number
) {
  const manifest = scenarioManifest(scenario);
  const knowledgeScenario = manifest.seed === "knowledge", jiraScenario = manifest.seed === "jira", investigation = manifest.seed === "investigation";
  const mode = host.executionHandler || host.executionHandlerFactory ? "simulated" : "mock";
  const qa = host.qaProfileId && qaFixturePlan(host.qaProfileId, scenario, mode);
  const completedPreparation = new Set<QaPreparationId>();
  const clock = new OperationalClock(host.clock, manifest.initialTime ?? (qa ? "2026-01-15T12:00:00.000Z" : null));
  const options = { ...host, clock };
  let initialising = true;
  const generationCurrent = () => currentGeneration() >= 0 && (initialising || simulationGeneration === currentGeneration());
  const controls = new ScenarioControls(scenario, simulationGeneration, clock, mode, generationCurrent);
  const consume = (id: FaultName) => controls.consume(id);
  const snapshot = await repository.load();
  const identity = new InMemoryPlatformStore({ repository, snapshot }, (workspace, id): boolean => compositionConnectors.visible(workspace, id),
    (): number => awsRepository.clock.now().getTime(), () => consume("indexing-failure"));
  const awsRepository: InMemoryAwsConnectors = new InMemoryAwsConnectors(options.clock, generationCurrent, (event, apply) => identity.commitAwsConnectorEvent(event, apply),
    record => awsProvider.provision(record), () => identity.currentAccessRevision());
  const awsProvider = new SyntheticAwsProvider(awsRepository.clock, undefined, () => consume("verification-failure"));
  const traces = new InMemoryExecutionTraces(options.clock, currentGeneration, detail => TraceDetailDto.safeParse(detail).success, options.beforeTraceAppend);
  const lostBinding = (b: Pick<WriteOperationBinding, "executionId" | "organisationId" | "workspaceId" | "generation">) =>
    traces.markLost({ id: b.executionId, organisationId: b.organisationId, workspaceId: b.workspaceId, simulationGeneration: b.generation }, false);
  const jira = jiraScenario && (options.executionHandlerFactory || options.executionHandler) ? new SyntheticJira({
    organisationId:snapshot.organisation.id, workspaceId:"workspace-platform",generation:simulationGeneration
  },options.clock,raw=>JiraCreateInputDto.parse(raw),{
    beforeMutation() {
      if (consume("jira-before-write")) throw new Error("Synthetic Jira unavailable");
      options.jiraFaults?.beforeMutation?.();
    },
    async afterMutation(effect) {
      if (consume("jira-lost-ack")) throw new Error("Synthetic acknowledgement lost");
      return options.jiraFaults?.afterMutation ? options.jiraFaults.afterMutation(effect) : effect;
    },
    lookupUnavailable: () => consume("jira-lookup-unavailable") || !!options.jiraFaults?.lookupUnavailable?.()
  },(b,type,effectId)=>writeEvent(b,type,effectId), generationCurrent, lostBinding) : undefined;
  const compositionConnectors: ToolConnectorDirectory = new ToolConnectorDirectory({
    get: id => id === jiraConnectorId ? jira?.connector() : awsRepository.scope(id), revision: () => awsRepository.revision() + (jira?.revision() ?? 0)
  }, identity.sources, id => identity.isFixtureGitHubConnector(id));
  const agents = identity.agents;
  const ids = new SequentialIdGenerator(new Set(snapshot.accounts.map(({ user }) => user.id)));
  const audit = new AuditService(identity.audit, options.clock, ids, event => {
    const m = event.metadata, stage = traceStages.find(s => s === m.policyStage);
    if (event.resourceType === "execution" && event.workspaceId && event.resourceId &&
        (event.action === "execution:create" || event.action === "execution:transition" || event.action === "execution:cancel")) {
      const status = ExecutionStatuses.find(s => s === m.executionStatus);
      if (status) recordTrace(traces, { id: event.resourceId, organisationId: event.organisationId, workspaceId: event.workspaceId, simulationGeneration },
        "diagnostic", { kind: "execution-audit", auditId: event.id, action: event.action, status }, event.timestamp);
    }
    if (event.resourceType === "tool" && stage && event.workspaceId && typeof m.correlationId === "string" &&
        typeof m.invocationId === "string" && typeof m.attemptId === "string" && typeof m.reasonCode === "string") {
      recordTrace(traces, { organisationId: event.organisationId, workspaceId: event.workspaceId, id: m.correlationId, simulationGeneration },
        "diagnostic", { kind: "audit", auditId: event.id, invocationId: m.invocationId, attemptId: m.attemptId, stage, reason: m.reasonCode }, event.timestamp);
    }
  });
  const organisation = OrganisationDto.parse(snapshot.organisation);
  if (!await identity.seedOrganisation(organisation)) throw new Error("Duplicate demo organisation");
  const includeQa = !!qa && qa.additionalUsers.length > 0;
  const passwordHashes = await fixtureHashes(options.hasher, includeQa);
  const hashes = [...demoUsers, ...(includeQa ? qaUsers : [])].flatMap((user, index) => {
    if (index >= demoUsers.length && (!qa || !qa.additionalUsers.some(item => item.id === user.id))) return [];
    const passwordHash = passwordHashes.users[index];
    if (!passwordHash) throw new Error("Missing demo fixture password hash");
    return [{
      user: UserDto.parse(user),
      credential: {
        userId: user.id, passwordHash,
        passwordChangedAt: user.createdAt, credentialVersion: 1
      }
    }];
  });
  for (const account of snapshot.accounts) {
    UserDto.parse(account.user);
    if (!await identity.accounts.create(account)) throw new Error("Duplicate demo account");
  }
  if (!snapshot.accounts.some(({ user }) => user.organisationId === organisation.id &&
      user.organisationRole === "organisation-owner" && user.status === "active" && !user.mustChangePassword)) {
    throw new Error("Persistent identity has no active organisation owner");
  }
  for (const account of scenario === "new-organisation" ? [] : hashes) {
    if (await identity.accounts.findById(account.user.id) || await identity.accounts.findByEmail(account.user.email)) continue;
    if (!await identity.accounts.create(account)) throw new Error("Duplicate demo account");
  }
  for (const event of snapshot.ownershipAudit) await identity.audit.append(AuditEventDto.parse(event));
  const fallbackOwner = snapshot.accounts.find(({ user }) => user.organisationRole === "organisation-owner" &&
    user.status === "active" && !user.mustChangePassword);
  if (!fallbackOwner) throw new Error("Persistent identity has no active organisation owner");
  const workspacesToSeed = [...demoWorkspaces, ...(qa ? qa.additionalWorkspaces : [])];
  for (const fixture of scenario === "new-organisation" ? [] : workspacesToSeed) {
    const originalOwner = await identity.accounts.findById(fixture.createdBy);
    const usable = originalOwner?.user.status === "active" && !originalOwner.user.mustChangePassword;
    if (!usable && qa && qa.additionalWorkspaces.some(ws => ws.id === fixture.id)) {
      throw new PlatformConflictError("QA workspace owner is unavailable");
    }
    const workspace = WorkspaceDto.parse(usable ? fixture : { ...fixture, createdBy: fallbackOwner.user.id });
    const originalMembership = [...demoMemberships, ...(qa ? qa.additionalMemberships : [])].find((member) => member.workspaceId === workspace.id &&
      member.userId === workspace.createdBy && member.role === "owner");
    const owner = originalMembership ?? {
      id: `membership-${workspace.id}-${workspace.createdBy}`, workspaceId: workspace.id, userId: workspace.createdBy,
      role: "owner" as const, status: "active" as const, createdBy: workspace.createdBy,
      createdAt: workspace.createdAt, updatedAt: workspace.updatedAt
    };
    const result = await identity.createWorkspace(workspace, WorkspaceMembershipDto.parse(owner), [
      seedEvent(workspace.id, workspace.id, "workspace", workspace.id, scenario)
    ], null);
    if (result !== "created") throw new Error(`Failed to seed workspace: ${result}`);
  }
  for (const agent of scenario === "new-organisation" ? [] : SeededAgents) {
    if (!await identity.seedAgent(AgentDto.parse(agent))) throw new Error("Duplicate demo agent");
  }
  if (investigation) await identity.seedAgent({ id: "agent-lambda-scout", workspaceId: "workspace-platform", name: "Lambda Scout", archetype: "scout", status: "active" });
  if (jiraScenario) await identity.seedAgent({id:jiraProfile,workspaceId:"workspace-platform",name:"Checkout follow-up",archetype:"workflow",status:"active"});
  if (knowledgeScenario) await identity.seedAgent({id:"agent-knowledge-assistant",workspaceId:"workspace-platform",name:"Knowledge Assistant",archetype:"knowledge",status:"active"});
  for (const collection of scenario === "new-organisation" ? [] : demoKnowledgeCollections) {
    if (!await identity.seedCollection(KnowledgeCollectionDto.parse(collection))) throw new Error("Duplicate demo knowledge collection");
  }
  for (const draft of scenario === "new-organisation" ? [] : demoKnowledgeDrafts) {
    if (!await identity.seedDraftDocument(KnowledgeDocumentDto.parse(draft.document), DocumentRevisionDto.parse(draft.revision))) {
      throw new Error("Duplicate demo knowledge document");
    }
    for (const note of scenario === "new-organisation" ? [] : demoQuickNotes) {
      if (!await identity.seedQuickNote(QuickNoteDto.parse(note))) throw new Error("Duplicate demo quick note");
    }
  }
  const memberships = jiraScenario ? [...demoMemberships,{...demoMemberships.find(m=>m.workspaceId==="workspace-platform" && m.role==="owner")!,
    id:"membership-jira-reviewer",userId:"user-maya"}] : knowledgeScenario ? [...demoMemberships,...["workspace-checkout","workspace-engineering"].map(workspaceId => ({
    ...demoMemberships.find(m => m.workspaceId === "workspace-checkout" && m.role === "viewer")!,workspaceId,
    id:"membership-knowledge-reader-" + workspaceId,userId:"user-daniel"
  }))] : investigation ? [...demoMemberships, { ...demoMemberships.find(m => m.workspaceId === "workspace-checkout" && m.role === "viewer")!,
    id: "membership-investigation-reader", userId: "user-daniel" }] : demoMemberships;
  for (const fixture of scenario === "new-organisation" ? [] : [...memberships, ...(qa ? qa.additionalMemberships : [])]) {
    const membership = WorkspaceMembershipDto.parse(fixture);
    const workspace = workspacesToSeed.find((item) => item.id === membership.workspaceId);
    if (!workspace) throw new Error("Demo membership has no workspace");
    if (!await identity.accounts.findById(membership.userId) ||
        await identity.memberships.findByWorkspaceAndUser(membership.workspaceId, membership.userId)) continue;
    const result = await identity.addMember(membership, null, [
      seedEvent(membership.id, membership.workspaceId, "membership", membership.id, scenario)
    ], null);
    if (result !== "created") throw new Error(`Failed to seed membership: ${result}`);
  }
  const grantsToSeed = [...demoGrants, ...(!qa ? [] : qaGrants.filter(grant =>
    qa.additionalMemberships.some(member => member.userId === grant.subjectId && member.workspaceId === grant.workspaceId)))];
  for (const fixture of scenario === "new-organisation" ? [] : grantsToSeed) {
    const grant = ResourceGrantDto.parse(fixture);
    if (fixture.id.startsWith("grant-qa-") &&
        !await identity.memberships.findByWorkspaceAndUser(grant.workspaceId, grant.subjectId)) continue;
    if (!(await agents.listByWorkspace(grant.workspaceId)).some((agent) => agent.id === grant.resourceId)) {
      throw new Error("Demo grant references a missing resource");
    }
    const result = await identity.addGrant(grant, seedEvent(grant.id, grant.workspaceId, "resource-grant", grant.id, scenario), null);
    if (result !== "created") throw new Error(`Failed to seed grant: ${result}`);
  }
  const authentication = new AuthenticationService({
    generationCurrent, organisationId: organisation.id, dummyPasswordHash: passwordHashes.dummy, accounts: identity.accounts, sessions: identity.sessions,
    sessionCreation: identity, passwordRotation: identity, hasher: options.hasher, tokens: options.tokens,
    throttle: new InMemoryLoginThrottle(), audit, clock: host.clock, ids
  });
  const awsCredential = (ws: string, id: string): CredentialAuthority | null => {
    const aws = awsRepository.get(id);
    if (!aws) return null;
    const resources = aws.ownership.type === "organisation" ? compositionConnectors.sharedResources(ws, id) : compositionConnectors.connectorResources(id);
    return { connectorId: id, ownership: aws.ownership, provider: "aws", authentication: aws.authentication,
      ownerId: aws.authentication === "temporary-session" ? aws.createdBy : null, version: aws.configurationRevision,
      active: aws.status === "connected", issuedAt: aws.sessionExpiresAt === null ? Date.parse(aws.createdAt) : aws.sessionExpiresAt - 3600000,
      expiresAt: aws.sessionExpiresAt, targets: (resources ?? []).flatMap(row => (row.regions ?? []).flatMap(region =>
        row.capabilities.map(capability => ({ providerResourceId: row.providerResourceId, region, capability })))) };
  };
  const credential = async (ws: string, id: string): Promise<CredentialAuthority | null> => {
    const aws = awsCredential(ws, id);
    if (aws) return aws;
    if (jira && id === jiraConnectorId) {
      const scope = jira.connector();
      return { connectorId: id, ownership: scope.connector.ownership, provider: "jira", authentication: "atlassian-integration", ownerId: null,
        active: scope.connector.status === "active", version: 1, issuedAt: 0, expiresAt: null,
        targets: (await compositionConnectors.listSharedResources(ws, id)).flatMap(row => row.capabilities.map(capability =>
          ({ providerResourceId: row.providerResourceId, capability, region: null }))) };
    }
    const c = await identity.sources.findConnector(ws, id);
    if (!c) return null;
    const personal = c.ownership.type === "workspace";
    const resources = personal ? await identity.sources.listConnectorResources(id) : await identity.sources.listSharedResources(ws, id);
    return { connectorId: id, ownership: c.ownership, provider: c.provider, authentication: sourceAuthentication(c.provider, personal),
      ownerId: personal ? c.createdBy : null, active: c.status === "active",
      historicalRead: personal && !await identity.sources.requiresActiveConnectorForDerivedContent(ws, id), version: 1, issuedAt: Date.parse(c.createdAt), expiresAt: personal ? identity.personalCredentialExpiry(c.id) : null,
      targets: resources.map(r => ({ providerResourceId: r.providerResourceId, capability: "read", region: null })) };
  };
  const directory = new InMemoryConnectorGovernance(credential, () => compositionConnectors.revision(),
    (event, clock, apply) => identity.commitConnectorGovernance(event, clock, apply, committed => traces.relatedConnectorMutation(committed)));
  const authorisation = new PolicyAuthorisationService({
    governance: (): ConnectorGovernance => connectorGovernance,
    accounts: identity.accounts, organisations: identity.organisations, workspaces: identity.workspaces,
    memberships: identity.memberships, grants: identity.grants, sources: identity.sources, access: identity.access, clock: options.clock, audit
  });
  const compositionRepository = new InMemoryCompositionRepository(jiraScenario ? jiraSeed(withManagementCatalog(compositionSeed)) : withManagementCatalog(knowledgeScenario ? knowledgeSeed() : investigation ? investigationSeed() : compositionSeed),
    (event, agent, previous, apply) => identity.commitManagementEvent(event, agent, previous, apply));
  const connectorGovernance: ConnectorGovernance = new ConnectorGovernance({ directory, profiles: compositionRepository, iam: authorisation,
    organisations: identity.organisations, workspaces: identity.workspaces, ids, audit, generationCurrent, clock: awsRepository.clock,
    current: (proof, time) => identity.isAuthorisationProofCurrent(proof, { now: () => new Date(time) }) });
  const workspaces = new WorkspaceService({
    accounts: identity.accounts, workspaces: identity.workspaces, memberships: identity.memberships,
    organisations: identity.organisations, access: identity.access, transactions: identity, authorisation, hasher: options.hasher, tokens: options.tokens, clock: options.clock, ids, audit
  });
  const artifactRepository = new InMemoryArtifactRepository((events, apply) => identity.commitMonitoringEvents(events, apply));
  const artifactStorage = new InMemoryArtifactStorage(generationCurrent);
  const resourceGrants = new ResourceGrantService({
    hasArtifact: (ws, id, actor) => {
      const a = artifactRepository.get(id)?.artifact;
      return generationCurrent() && a?.workspaceId === ws && a.organisationId === actor.organisationId;
    },
    hasAgentConnector: async (workspaceId, id) => {
      const workspace = await identity.workspaces.findById(workspaceId);
      return !!workspace && compositionConnectors.visible(workspace, id);
    },
    hasSkill: async (workspaceId, id, actor) => {
      const ws = await identity.workspaces.findById(workspaceId);
      return ws?.type === "agent" && ws.status === "active" && ws.organisationId === actor.organisationId &&
        compositionRepository.catalog().skills.some(s => s.id === id && s.scope.organisationId === ws.organisationId &&
          (s.scope.type === "organisation" || s.scope.workspaceId === ws.id) && (s.scope.type !== "user" || s.scope.ownerId === actor.principalId));
    },
    hasTool: async (workspaceId, id) => {
      const ws = await identity.workspaces.findById(workspaceId);
      return ws?.type === "agent" && ws.status === "active" && compositionRepository.catalog().tools.some(t => t.id === id);
    },
    agents, knowledge: identity.knowledge, sources: identity.sources, workspaces: identity.workspaces, grants: identity.grants, transactions: identity,
    authorisation, clock: options.clock, ids, audit
  });
  const agentService = new AgentService(agents, identity.workspaces, authorisation, ids, identity, audit);
  const compositionValidator = new CompositionValidator({
    schema: AgentCompositionDto,
    catalogSchemas: {
      archetype: ArchetypeDefinitionDto,
      skill: SkillDefinitionDto,
      tool: ToolDefinitionDto,
      modelCapabilities: ModelCapabilitiesDto,
      policyScope: SharedDefinitionScopeDto
    },
    repository: compositionRepository,
    organisations: identity.organisations,
    workspaces: identity.workspaces,
    knowledge: identity.knowledge,
    connectors: compositionConnectors
  });
  const isRepositoryInvestigation = (snapshot: import("@agentcontext/domain/execution").ExecutionRecord["compositionSnapshot"]) =>
    snapshot.graph.id === "graph-investigator" && snapshot.graph.version === 1 &&
    snapshot.modelConfiguration.outputSchema?.id === githubRepositoryInvestigationSchema.id &&
    snapshot.modelConfiguration.outputSchema.version === githubRepositoryInvestigationSchema.version;
  function trustedModelText(e: import("@agentcontext/domain/execution").ExecutionRecord, input: unknown) {
    const { graph, skills } = e.compositionSnapshot;
    const text: string[] = [];
    for (const ref of skills) {
      const skill = compositionRepository.readSkill(ref);
      if (!skill || !compositionRepository.skillAvailable(ref) || skill.id !== ref.id || skill.version !== ref.version ||
          skill.scope.organisationId !== e.organisationId || (skill.scope.type !== "organisation" && skill.scope.workspaceId !== e.workspaceId) ||
          (skill.scope.type === "user" && skill.scope.ownerId !== e.principalId)) return null;
      text.push(skill.instructions);
    }
    if (graph.id === "graph-knowledge" && graph.version === 2) {
      const parsed = KnowledgeQuestionDto.safeParse(input);
      if (!parsed.success) return null;
      text.push(knowledgeMessages(parsed.data, e.effectiveLimits)[0]!.text);
    } else if (isRepositoryInvestigation(e.compositionSnapshot)) {
      const parsed = KnowledgeQuestionDto.safeParse(input);
      if (!parsed.success) return null;
      text.push(parsed.data.question);
    } else if (graph.id === "graph-investigator" && graph.version === 2) {
      const parsed = ProtectedInvestigationInputDto.safeParse(input);
      if (!parsed.success) return null;
      text.push(investigationMessages(parsed.data, e.createdAt, e.effectiveLimits, isScoutInvestigation(e))[0]!.text);
    }
    return text;
  }
  const permitsWriteObservation = (b: WriteOperationBinding) => generationCurrent() && b.generation === simulationGeneration && identity.permitsJiraObservation(b.organisationId);
  const executionRepository: InMemoryExecutionRepository = new InMemoryExecutionRepository({
    traces,
    writeOutcome: record => writeReconciler?.outcome(record),
    confirmWriteEvidence(e,{ binding: b, receipt },outcome) {
      const original = approvals.consumedWrite(e,b.invocationId);
      if (!jira || !original || !permitsWriteObservation(b) || !sameWriteOperation(original.binding,b) || !sameToolAttemptReceipt(original.receipt,receipt)) return false;
      const actual = jira.reconcile(original.binding);
      return actual.status === "confirmed" ? sameWriteOperation(b,actual.effect.binding) && jira.confirms(b, actual.effect) &&
        outcome.effect === "completed" && outcome.resultRef === "tool:" + b.attemptId && outcome.externalRef === actual.effect.issue.issueId :
        actual.status === "absent" && sameWriteOperation(b,actual.binding) && jira.confirmsAbsence(b) &&
        outcome.effect === "not-executed" && outcome.code === "rejected" && outcome.externalRef === b.operationKey;
    },
    registeredWrite: i => !!jira && isJiraCreate(i.tool) && i.connectorId === jiraConnectorId && i.resource?.id === jiraProjectId("CHECKOUT") &&
      !i.resource.region && !i.resource.members && toolGateway.supports(compositionRepository.readTool(i.tool)!),
    interrupt: value => {
      const parsed = NativeApprovalInterruptDto.safeParse(value);
      return parsed.success ? parsed.data.value : null;
    },
    validSuspendedProposal(checkpoint, e, invocation) {
      const envelope = NativeGraphEnvelopeDto.safeParse(checkpoint.state);
      if (!envelope.success || envelope.data.checkpoint.id !== checkpoint.id) return false;
      const state = RuntimeGraphStateDto.safeParse(envelope.data.checkpoint.channel_values.data);
      if (!state.success || state.data.finished || state.data.executionId !== e.id ||
          state.data.graph.id !== checkpoint.graph.id || state.data.graph.version !== checkpoint.graph.version ||
          state.data.outcome?.kind !== "tool-calls") return false;
      const occurrence = invocation.occurrence, call = state.data.outcome.calls[occurrence.ordinal];
      return occurrence.namespace === "" && occurrence.nodeId === "tools" && occurrence.occurrence === "turn-" + state.data.turn &&
        call?.tool.id === invocation.tool.id && call.tool.version === invocation.tool.version;
    },
    approvalState: (e, ref) => approvals.suspensionState(e, ref),
    validateResult(value, execution, input, linked) {
      const trusted = trustedModelText(execution, input);
      if (!trusted || !safeContent(value, guardrailLimits.checkpointBytes, trusted)) return false;
      const graph = execution.compositionSnapshot.graph;
      if (graph.id === "graph-workflow" && graph.version === 1) {
        const artifact = JiraTaskResultDto.safeParse(value);
        if (!artifact.success || artifact.data.executionId !== execution.id) return false;
        const entries = protectedResults.consumed(execution);
        return entries.length === 1 && entries.every(({invocationId,result}) => isJiraCreate(result.tool) && result.approvalId &&
          linked(invocationId,result.attemptId,result.argumentHash) && JSON.stringify(result.value) === JSON.stringify({
            issue:artifact.data.issue,reconciled:artifact.data.reconciled}));
      }
      if (graph.id === "graph-knowledge" && graph.version === 2) {
        return validKnowledgeArtifact(value,execution,input,protectedResults.consumed(execution),linked,!options.executionHandler && !options.executionHandlerFactory);
      }
      if (graph.id === "graph-scout" && graph.version === 2) {
        const entries = protectedResults.consumed(execution), projected = lambdaScoutEvidence(value, execution, entries);
        const stored = LambdaMonitoringInputDto.safeParse(input);
        return !!projected && stored.success && canonicalJson(projected.input) === canonicalJson(stored.data) &&
          entries.every(({ invocationId, result }) => linked(invocationId, result.attemptId, result.argumentHash));
      }
      if (isRepositoryInvestigation(execution.compositionSnapshot)) {
        const artifact = GitHubRepositoryInvestigation.safeParse(value);
        const entries = protectedResults.consumed(execution);
        const ids = new Set(entries.filter(({ invocationId, result }) =>
          result.tool.version === githubReadVersion && githubAgentReadId(result.tool.id) &&
          linked(invocationId, result.attemptId, result.argumentHash)).map(({ result }) => result.tool.id));
        const file = githubReadCatalogue["github.repository.file.read"].result.safeParse(
          entries.find(({ result }) => result.tool.id === "github.repository.file.read")?.result.value);
        if (!artifact.success || !file.success || entries.length !== githubAgentReads.length ||
          !githubAgentReads.every(id => ids.has(id))) return false;
        const { repositoryId, fullName, commitSha, path, observedAt, content } = file.data;
        return canonicalJson(artifact.data) === canonicalJson({ kind: "github-repository-investigation", synthetic: true,
          executionId: execution.id, summary: content, repositoryId, fullName, commitSha, path, observedAt });
      }
      if (graph.id !== "graph-investigator" || graph.version !== 2) return false;
      const report = InvestigationReportDto.safeParse(value);
      return report.success && report.data.executionId === execution.id && report.data.observedAt === execution.createdAt &&
        report.data.id === execution.id + ":report";
    },
    clock: options.clock, elapsedClock: host.clock, ids, generation: currentGeneration, checkpoint: executionCodecs.checkpointInput, modelResult: executionCodecs.modelResult
  });
  const executionQueue = new InMemoryExecutionQueue();
  const cancellations = new ExecutionCancellationRegistry();
  const protectedResults = new InMemoryToolResults();
  const metricsAdapter = options.syntheticMetricsAdapter ?? new SyntheticMetricsAdapter();
  const executionCeilings = RequestedExecutionLimitsDto.parse(options.executionCeilings ?? defaultExecutionCeilings);
  const authorisationCurrent = (proof: AuthorisationWriteProof, commitTime?: number) =>
    identity.isAuthorisationProofCurrent(proof, commitTime === undefined ? options.clock : { now: () => new Date(commitTime) });
  const githubManagement = fixtureGitHubManagement({ platform: identity, iam: authorisation, organisations: identity.organisations,
    directory, governance: connectorGovernance,
    workspaces: identity.workspaces, clock: options.clock, ids });
  const awsSetup = simulatedAwsSetup({ iam: authorisation,organisations: identity.organisations,clock: options.clock,ids,
    current: proof => generationCurrent() && authorisationCurrent(proof) });
  let seedConnectorId = scenario !== "new-organisation" && permitsCredential(organisation.connectorPolicy, "aws", "managed-role", false);
  const awsConnectors = new AwsConnectorService({ governance: connectorGovernance, repository: awsRepository, provider: awsProvider, clock: awsRepository.clock,
    iam: authorisation, current: authorisationCurrent, generationCurrent, workspaces: identity.workspaces, organisations: identity.organisations,
    scheduler: options.executionScheduler ?? systemExecutionScheduler, audit,
    externalId: options.syntheticExternalId ?? (qa ? () => ids.next("qa-external") : () => crypto.randomUUID()),
    nextId: () => {
      if (seedConnectorId) { seedConnectorId = false; return checkoutConnectorId; }
      return ids.next("aws");
    },
    managedInput: AwsSettingsDto, independentInput: AwsIndependentInput, operationInput: AwsOperationInput, shareInput: AwsShareInput,
    identityResult: AwsIdentityObservationDto, regionalResult: AwsRegionalObservationDto });
  if (seedConnectorId) {
    const seedActor = { organisationId: organisation.id, principalId: fallbackOwner.user.id, requestId: "seed-aws-connector" };
    const pending = await awsConnectors.create(seedActor, null, { name: "Synthetic checkout AWS", accountId: "000000000000",
      partition: "aws", enabledRegions: investigation ? [...awsRegions] : ["eu-west-1", "us-east-1"], accessProfile: awsAccessProfile });
    const connected = await awsConnectors.operate(seedActor, null, pending.id, { operation: "verify", expectedRevision: pending.accessRevision });
    const checkout = connected.inventory.find(row => row.providerResourceId === checkoutLambda);
    if (!checkout) throw new Error("Checkout fixture failed verification");
    await awsConnectors.share(seedActor, pending.id, { status: "active", workspaceId: "workspace-platform", expectedRevision: 0,
      resources: investigation ? connected.inventory.filter(row => ["checkout","order-processing","archive"].includes(row.providerResourceId.split(":").at(-1)!))
        .map(row => ({ providerResourceId: row.providerResourceId, region: row.region, capabilities: [...awsReadCapabilities] })) :
        [{ providerResourceId: checkout.providerResourceId, region: checkout.region,
        capabilities: ["lambda:inventory", "lambda:configuration", "cloudwatch:metrics"] }] });
  }
  if (qa && qa.preparation.includes("independent-aws")) {
    await prepareQaIndependentAws(awsConnectors, organisation.id);
    completedPreparation.add("independent-aws");
  }
  const managedGitHub = qa && qa.preparation.includes("managed-github")
    ? await prepareQaGitHub(githubManagement, organisation.id, fallbackOwner.user.id, clock) : undefined;
  if (qa && qa.preparation.includes("independent-github")) {
    await prepareQaGitHub(githubManagement, organisation.id, "user-priya", clock, "workspace-qa-repository");
    completedPreparation.add("independent-github");
  }
  const sources = new SourceService({ catalogue: simulatedResources,
    fixtureGit: (connectorId, repository) => identity.isFixtureGitHubConnector(connectorId) ? githubFixtureSnapshot(Number(repository)) : null, governance: connectorGovernance, organisations: identity.organisations,
    ingestion: identity.ingestion, refinery: identity.refinery,
    reader: identity.sources, knowledge: identity.knowledge, workspaces: identity.workspaces, transactions: identity, authorisation, clock: options.clock, ids, audit
  });
  if (managedGitHub) {
    await prepareQaRunbooksSource(sources, organisation.id, managedGitHub.id);
    completedPreparation.add("managed-github");
  }
  const ingestion = new IngestionService({ reader: identity.ingestion, transactions: identity, sources, clock: options.clock, audit });
  const refinery = new RefineryService({ reader: identity.refinery, knowledge: identity.knowledge, transactions: identity, ingestion, authorisation,
    clock: options.clock, ids, audit, workflow: options.refineryWorkflow ?? ((transition) => transition()) });
  const knowledge = new KnowledgeService({
    reader: identity.knowledge, transactions: identity, authorisation, clock: options.clock, ids, audit, provenance: refinery
  });
  const publication = new PublicationService({ reader: identity.publication, transactions: identity, knowledge,
    authorisation, workspaces: identity.workspaces, organisations: identity.organisations, memberships: identity.memberships,
    accounts: identity.accounts, clock: options.clock, ids, audit });
  if (investigation) {
    const workspaceId = "workspace-checkout";
    const author = { principalId: "user-sam", organisationId: organisation.id, requestId: "seed-reviewed-runbook" };
    const reviewer = { ...author, principalId: "user-maya" };
    const doc = await knowledge.createDocument(author, workspaceId, { collectionId: "collection-checkout", title: "Checkout duration runbook",
      slug: "checkout-duration-runbook", description: "Synthetic operational guidance", tags: ["checkout"], changeSummary: "Initial guidance",
      markdown: "For elevated checkout Lambda duration, compare pooled p95 across equal windows and inspect representative initialization reports. Correlate traces with deployment timing before assigning cause." });
    const review = await publication.submit(author, workspaceId, doc.id, doc.currentDraftRevisionId!);
    const approved = await publication.approve(reviewer, workspaceId, review.id, review.version);
    await publication.publish(reviewer, workspaceId, approved.id, approved.version);
  }
  if (knowledgeScenario) await seedKnowledgeScenario(organisation.id,knowledge,publication,resourceGrants,sources,ingestion,refinery,connectorGovernance);
  if (qa && qa.preparation.includes("knowledge-review")) {
    await prepareQaKnowledgeReview(organisation.id, knowledge, publication);
    completedPreparation.add("knowledge-review");
  }
  const retrieval = new RetrievalService({ chunks: { ...identity.retrieval, listSearchCandidates: ws => consume("retrieval-degradation") ? Promise.resolve([]) : identity.retrieval.listChunks(ws) }, publications: identity.publication, knowledge, refinery });
  const knowledgeDeps: import("@agentcontext/application/execution").PublishedKnowledgeDependencies = {
    knowledge,retrieval,iam:authorisation,current:authorisationCurrent,sourceGuard:c => identity.citationSourceGuard(c),
    retained:(c,mode) => identity.citationRetained(c,mode)
  };
  const policyRepository = new InMemoryToolPolicies((event, apply) => identity.commitManagementEvent(event, null, null, apply));
  const policies = new ToolPolicyEvaluation(policyRepository, options.clock, generationCurrent, ToolPermissionPolicyDto);
  function writeAudit(b: WriteOperationBinding, reasonCode: string, action: "tool:reconcile" | "tool:write", outcome: "success" | "failure", effectId?: string) {
    if (!generationCurrent() || b.generation !== simulationGeneration) return;
    void audit.record({organisationId:b.organisationId,workspaceId:b.workspaceId,actorId:null,requestId:b.executionId,
      resourceType:"tool",resourceId:b.tool.id,action,outcome,metadata:{reasonCode,
        correlationId:b.executionId,invocationId:b.invocationId,attemptId:b.attemptId,approvalId:b.approvalId,
        operationKey:b.operationKey, ...(effectId && {effectId}), toolVersion:b.tool.version}}).catch(()=>{});
  }
  const writeDiagnostic = (binding: WriteOperationBinding, reason: string) => writeAudit(binding, reason, "tool:reconcile", "failure");
  function writeEvent(b: WriteOperationBinding, type: import("@agentcontext/domain").WriteActivity, effectId?: string) {
    if (!generationCurrent() || b.generation !== simulationGeneration) return;
    recordTrace(traces, { id: b.executionId, organisationId: b.organisationId, workspaceId: b.workspaceId, simulationGeneration: b.generation },
      type === "write-entered" || type === "write-reconciliation-attempted" ? "provider-action" : "provider-response",
      { kind: "write", operation: type, operationKey: b.operationKey, approvalId: b.approvalId, invocationId: b.invocationId,
        attemptId: b.attemptId, effectId: effectId ?? null });
    const reconciliation = type.startsWith("write-reconciliation");
    try { executionRepository.writeEvent(b.executionId,type); }
    catch { writeAudit(b, reconciliation ? "WRITE_RECONCILIATION_EVENT_FAILED" : "WRITE_EVENT_FAILED", reconciliation ? "tool:reconcile" : "tool:write", "failure"); }
    writeAudit(b, type.replaceAll("-","_").toUpperCase(), reconciliation ? "tool:reconcile" : "tool:write",
      type === "write-reconciliation-unresolved" ? "failure" : "success", effectId);
  }
  const triggerRepository = new InMemoryTriggers((event, apply) => identity.commitTrigger(event, apply));
  const scoutRepository = new InMemoryScouts((events, apply) => identity.commitMonitoringEvents(events, apply));
  const backgroundVersion = (e: import("@agentcontext/domain/execution").ExecutionRecord) => {
    const origin = e.trigger;
    if (!origin || e.id === "execution-" + origin.occurrenceId) return triggerVersionForExecution(triggerRepository, e);
    const row = scoutRepository.get("scout-" + origin.triggerId);
    const h = row?.handoffs?.find(h => h.id === e.id && h.sourceExecutionId === "execution-" + origin.occurrenceId && h.state !== "blocked");
    const destination = h && row?.destinations?.[h.version];
    if (!row || !destination || row.definition.principalId !== e.principalId || row.definition.organisationId !== e.organisationId ||
        row.definition.workspaceId !== e.workspaceId || row.definition.generation !== e.simulationGeneration ||
        JSON.stringify(e.compositionSnapshot) !== JSON.stringify(destination.composition)) return undefined;
    return destination;
  };
  const triggerAuthority = new TriggerAuthority({ agents, iam: authorisation, current: authorisationCurrent,
    repo: compositionRepository, validator: compositionValidator, governance: connectorGovernance, policies,
    memberships: identity.memberships, clock: awsRepository.clock, generation: simulationGeneration, generationCurrent });
  const backgroundProofs = new Map<string, () => boolean>();
  const backgroundCurrent = (e: import("@agentcontext/domain/execution").ExecutionRecord) => !e.trigger || backgroundProofs.get(e.id)?.() === true;
  const toolGateway = createToolGateway({ traces, backgroundVersion, permitsWriteObservation, governance: connectorGovernance, clock: options.clock, elapsedClock: host.clock, scheduler: options.executionScheduler ?? systemExecutionScheduler,
    knowledge: [publishedKnowledgeTool(knowledgeDeps),...knowledgeTools(knowledgeDeps,(execution,pointer) =>
      protectedResults.consumed(execution).some(({ result }) => result.tool.id === knowledgeSearch.tool.id &&
        result.tool.version === knowledgeSearch.tool.version && KnowledgeHitsDto.parse(result.value).hits.some(({ citation }) =>
          (Object.keys(pointer) as (keyof typeof pointer)[]).every(k => citation[k] === pointer[k]))))],
    observeWrite: (e,r,v) => executionRepository.toolInvocations.retainLateEvidence({...e,executionId:e.id},r,v),
    writeEvent, writeDiagnostic,
    approvals: () => approvals, policies, memberships: identity.memberships, iam: authorisation, proofCurrent: authorisationCurrent, results: protectedResults, catalog: compositionRepository,
    connectors: compositionConnectors, organisations: identity.organisations, workspaces: identity.workspaces,
    execution: access => executionRepository.resolveToolExecution(access), audit }, metricsAdapter, controls.lambda(options.syntheticLambdaData ?? new SyntheticLambdaData(),options.executionScheduler ?? systemExecutionScheduler), jira);
  const approvalRepository = new InMemoryApprovals((event, apply, committed) => identity.commitManagementEvent(event, null, null, apply,
    { timestamp: () => new Date(policies.now(options.clock.now().getTime())).toISOString(), committed }));
  const approvals: HumanApprovals = new HumanApprovals({
    remainingDuration: e => executionRepository.remainingDuration(e),
    traceLost: lostBinding,
    onConsumptionReplay: (execution, row, receipt) => recordTrace(traces, execution, "historical-replay", { kind: "approval-replay",
      approvalId: row.id, invocationId: receipt.invocationId, attemptId: receipt.attemptId, revision: row.revision }),
    onCommitted: (row, at, auditId) => {
      executionRepository.approvalEvent(row, at);
      const b = row.binding;
      recordTrace(traces, { id: b.executionId, organisationId: b.organisationId, workspaceId: b.workspaceId, simulationGeneration: b.generation },
        "committed", { kind: "approval", approvalId: row.id, invocationId: b.invocationId, attemptId: row.consumption?.receipt.attemptId ?? null,
          auditId, revision: row.revision, status: row.status, requestedAt: row.createdAt, expiresAt: row.expiresAt,
          resolvedAt: row.resolution?.at ?? null, consumedAt: row.consumption?.at ?? null, reason: row.resolution?.reason ?? null }, at);
    },
    onWriteConsumed: operation => writeReconciler?.track(operation),
    repo: approvalRepository,
    subject: (scope, invocationId) => executionRepository.approvalSubject(scope, invocationId),
    execution: access => executionRepository.resolveToolExecution(access), gateway: toolGateway, policies: policyRepository,
    catalog: compositionRepository, memberships: identity.memberships, workspaces: identity.workspaces, generationCurrent,
    iam: authorisation, current: authorisationCurrent,
    generation: currentGeneration, now: () => policies.now(options.clock.now().getTime()),
    binding: raw => ApprovalBindingDto.parse(raw), receipt: raw => ToolAttemptReceiptDto.parse(raw), resolution: raw => ResolveApprovalDto.parse(raw), ids, audit
  });
  const writeReconciler: WriteReconciler | undefined = jira && new WriteReconciler(options.executionScheduler ?? systemExecutionScheduler,
    generationCurrent, async (original, active) => {
      const b = original.binding;
      const e = await executionRepository.findById(b.executionId);
      if (!e || !active()) return false;
      const evidence = await executionRepository.toolInvocations.findLateEvidence({ ...e, executionId: e.id }, b.invocationId, b.attemptId);
      if (evidence?.externalRef && (evidence.effect === "completed" || evidence.effect === "not-executed" &&
          evidence.code === "rejected" && evidence.externalRef === b.operationKey)) return true;
      const result = await toolGateway.observeWrite(e, b.invocationId, original, active);
      return result !== null && result.observation.status !== "unknown";
    }, writeDiagnostic);
  const jiraProjects = async (ws: string,id: string) => {
    const org = await identity.organisations.findById(organisation.id);
    if (!org || !permitsCredential(org.connectorPolicy, "jira", "atlassian-integration", false) || org.connectorPolicy.restrictions?.allowWrites === false) return [];
    const w = await identity.workspaces.findById(ws);
    if (!jira || id !== jiraConnectorId || w?.status !== "active" || w.type !== "agent" || w.connectorAccessMode !== "managed" ||
        w.organisationId !== organisation.id || (await compositionConnectors.findConnector(ws,id))?.status !== "active") return [];
    return (await compositionConnectors.listSharedResources(ws,id)).filter(r=>r.capabilities.includes(jiraCreate.capability)).map(r=>r.providerResourceId);
  };
  const policyStamp = () => [compositionRepository.managementRevision(), compositionRepository.toolAccessRevision(), compositionConnectors.revision()].join("/");
  const toolPolicies = new ToolPolicyManagement({ jiraConnectorId, jiraProjects, repository: policyRepository, definitions: compositionRepository, supports: t => toolGateway.supports(t),
    accounts: identity.accounts, memberships: identity.memberships, workspaces: identity.workspaces, iam: authorisation, aws: awsConnectors,
    audit, ids, clock: options.clock, now: time => policies.now(time), current: authorisationCurrent, generationCurrent, stamp: policyStamp, input: ToolPolicyInputDto });
  if (jira && (await jiraProjects("workspace-platform", jiraConnectorId)).length) await toolPolicies.save({organisationId:organisation.id,principalId:"user-daniel",requestId:"seed-jira-review"},
    "workspace-platform",jiraReviewPolicy,()=>true);
  const management = new AgentManagementService({ authoringModel: createAuthoringModel(host.clock, compositionRepository, consume, options.executionScheduler), triggerClock: awsRepository.clock, nativeGraph: !!(options.executionHandlerFactory || options.executionHandler), templates: options.templates ?? systemTemplates, generation: simulationGeneration, triggerAuthority,
    templateInput: TemplateConfigurationDto, templatePublication: TemplatePublicationDto, governance: connectorGovernance, jiraProjects, agents: agentService, repo: compositionRepository, iam: authorisation, validator: compositionValidator,
    knowledge, aws: awsConnectors, githubRepositories: sources.listGitHubRepositories.bind(sources), workspaces: identity.workspaces, audit, clock: options.clock, ids,
    stamp: policyStamp,
    current: authorisationCurrent, generationCurrent, scopeCurrent: (scope, name) => identity.managementScopeCurrent(scope, name),
    documentGuard: document => identity.knowledgeDocumentGuard(document),
    supports: tool => toolGateway.supports(tool), template: def => jiraScenario && def.id === "workflow" && def.version === 1 ? {name:"Checkout follow-up",requiredTools:[jiraCreate.tool],optionalTools:[],defaultSkills:[],
      modelConfiguration:{...compositionSeed.versions[0]!.modelConfiguration,outputSchema:jiraOutput},executionLimits:compositionSeed.versions[0]!.executionLimits,policyReferences:compositionSeed.versions[0]!.policyReferences} : showcaseTemplate(def), proposal: ProfileProposalDto, skill: SkillProposalDto });
  const protectedInputKind = (snapshot: import("@agentcontext/domain/execution").ExecutionRecord["compositionSnapshot"]) => {
    if (isRepositoryInvestigation(snapshot)) return "repositoryQuestion" as const;
    if (jira && snapshot.graph.id === "graph-workflow" && snapshot.graph.version === 1) return "jiraTask" as const;
    if (snapshot.graph.version === 2) {
      if (snapshot.graph.id === "graph-scout") return "monitoring" as const;
      if (snapshot.graph.id === "graph-knowledge") return "knowledgeQuestion" as const;
      if (snapshot.graph.id === "graph-investigator") return "investigation" as const;
    }
    return undefined;
  };
  const repositoryReplay = githubRepositoryReplay(toolGateway);
  const replay = new ScriptedExecutionHandler(undefined, run => {
    switch (protectedInputKind(run.execution.compositionSnapshot)) {
      case "repositoryQuestion": return repositoryReplay;
      case "knowledgeQuestion": return knowledgeReplay;
      case "investigation": return investigationReplay;
      default: return undefined;
    }
  });
  const executionHandler = options.executionHandler ?? options.executionHandlerFactory?.(compositionRepository, toolGateway, approvals, host.clock, consume, options.executionScheduler ?? systemExecutionScheduler) ??
    replay;
  const refreshContent = async (e: import("@agentcontext/domain/execution").ExecutionRecord) => {
    if (e.trigger) {
      const v = backgroundVersion(e);
      // An overlapping protected read can keep using its still-current proof during refresh.
      if (!v) throw new Error("Trigger authority unavailable");
      const checked = await triggerAuthority.prepare({ organisationId: e.organisationId, principalId: e.principalId, requestId: e.correlationId },
        e.workspaceId, v.input, v.version);
      if (JSON.stringify(v) !== JSON.stringify(checked.version)) throw new Error("Trigger configuration changed");
      const source = e.id === "execution-" + e.trigger.occurrenceId ? generationCurrent : await scouts.handoffSourceGuard(e);
      backgroundProofs.set(e.id, () => checked.current() && source());
    }
    if (protectedInputKind(e.compositionSnapshot)) {
      await protectedResults.refresh(e,options.clock.now().getTime());
    }
  };
  const executionService = new ExecutionService({ connectorGovernance, traces,
    trajectoryLedger: execution => executionRepository.trajectoryLedger(execution),
    evaluationOperations: (e, ledger) => {
      const rows = approvalRepository.list(e.organisationId, e.workspaceId, e.simulationGeneration)
        .filter(row => row.binding.executionId === e.id);
      const approvals = rows.map(row => {
        const b = row.binding, receipt = row.consumption?.receipt;
        const intent = executionRepository.approvalSubject({ ...e, executionId: e.id }, b.invocationId)?.invocation;
        const valid = !!intent && validApprovalRecord(row) && b.principalId === e.principalId &&
          b.profileVersionId === e.compositionSnapshot.agentProfileVersionId && b.tool.id === intent.tool.id &&
          b.tool.version === intent.tool.version && b.argumentHash === intent.argumentsHash &&
          (!receipt || intent.attempts.some(a => sameToolAttemptReceipt(a, receipt)));
        return { invocationId: b.invocationId, tool: b.tool, approvalId: row.id, valid, status: row.status,
          attemptId: receipt?.attemptId ?? null, resolvedAt: row.resolution?.at ?? null, consumedAt: row.consumption?.at ?? null };
      });
      const counts = jira?.evaluationCounts(e);
      const unresolved = !ledger.complete || ledger.entries.some(r => isJiraCreate(r.tool) && r.attemptId &&
        (r.originalEffect === null || r.originalEffect === "unknown") && !["completed", "not-executed"].includes(r.lateEffect ?? ""));
      const jiraOperations = [...new Set(ledger.entries.filter(r => isJiraCreate(r.tool)).map(r => r.invocationId))].flatMap(invocationId => {
        const intent = executionRepository.approvalSubject({ ...e, executionId: e.id }, invocationId)?.invocation;
        return intent ? [{ invocationId, operationKey: intent.idempotencyKey }] : [];
      });
      return { approvals, jiraOperations, jiraEntries: counts?.entries ?? null, jiraEffects: unresolved ? null : counts?.effects ?? null };
    },
    traceAuthority: async (execution, { authorities, available, lost }) => {
      const records = await executionRepository.toolInvocations.listInvocations({ ...execution, executionId: execution.id });
      if (authorities.some(proof => !records.some(record => record.invocationId === proof.invocationId))) return () => false;
      // A missing recorder cannot vouch for the original credential or grant of a historical connector operation.
      if ((!available || lost) && records.some(record => record.connectorId &&
        !authorities.some(proof => proof.invocationId === record.invocationId))) return () => false;
      const guards = await Promise.all(records.flatMap(record => [
        toolGateway.traceAuthority(execution, record, authorities.filter(a => a.invocationId === record.invocationId)),
        approvals.traceVisibility(execution, record.invocationId)
      ]));
      return (time: number) => guards.every(current => current(time));
    },
    refreshContent, trustedModelText, safeCheckpointModelContent,
    protectedInputKind,
    protectedContentCurrent: (execution, time) => backgroundCurrent(execution) && protectedResults.current(execution, time),
    repository: executionRepository,
    queue: executionQueue,
    compositions: compositionRepository,
    validator: compositionValidator,
    agents,
    authorisation,
    authorisationCurrent,
    codecs: executionCodecs,
    clock: options.clock,
    ids,
    audit,
    executionCeilings,
    simulationGeneration: currentGeneration,
    cancellations
  });
  const scouts: ScoutService = new ScoutService({ repo: scoutRepository, wake: () => { if (!initialising) pump.wake(); },
    republish: e => executionQueue.enqueue({ executionId: e.id, simulationGeneration: e.simulationGeneration }),
    triggers: triggerRepository, auth: triggerAuthority, catalog: compositionRepository, executions: executionRepository,
    results: executionService, clock: awsRepository.clock, audit, generation: simulationGeneration, current: generationCurrent,
    nativeEvidenceAvailable: !!(options.executionHandlerFactory || options.executionHandler),
    policy: (raw, source) => {
      const p = ScoutPolicyDto.safeParse(raw);
      const m = source.input.monitoring;
      if (m) return p.success && compatibleMonitoringPolicy(p.data, m) ? p.data : null;
      return p.success && p.data.metric === "verified-minutes" && p.data.unit === "Minutes" ? p.data : null;
    },
    project: (raw, e, v, window) => {
      const consumed = protectedResults.consumed(e);
      if (e.compositionSnapshot.graph.id !== "graph-scout") return scoutFixtureEvidence(raw, e, v, window, consumed);
      const data = lambdaScoutEvidence(raw, e, consumed);
      if (!data || data.input.scoutVersion !== v.version || data.input.triggerVersion !== v.triggerVersion) throw new PlatformNotFoundError("Scout evidence unavailable");
      return data.observation;
    },
    trace: (e, scoutId, observationId) => recordTrace(traces, e, "committed", { kind: "scout-observation", scoutId, observationId }) });
  const artifacts = new ArtifactService({ repo: artifactRepository, storage: artifactStorage, iam: authorisation, audit,
    serializeReport, auditDisclosure: (event, current) => identity.commitMonitoringEvents([event], current),
    sources: artifactSources(executionService, scouts, protectedResults, !!(options.executionHandler || options.executionHandlerFactory)),
    generation: simulationGeneration, current: generationCurrent, clock: awsRepository.clock, proofCurrent: authorisationCurrent });
  const createExecutionWorker = (workerId: string) => new ExecutionWorker({
    traces, workerId, terminalConsumer: e => scouts.terminal(e),
    leaseDurationMs: options.executionLeaseDurationMs ?? 30_000,
    repository: executionRepository,
    queue: executionQueue,
    handler: executionHandler,
    refreshContent,
    protectedContentCurrent: (e, time) => taskExecutionCurrent(triggerRepository, e) && backgroundCurrent(e) && protectedResults.current(e, time),
    authorisation,
    authorisationCurrent,
    codecs: executionCodecs,
    agents,
    compositions: compositionRepository,
    clock: options.clock, elapsedClock: host.clock,
    scheduler: options.executionScheduler ?? systemExecutionScheduler,
    audit,
    cancellations,
    simulationGeneration: currentGeneration
  });
  const executionWorker = createExecutionWorker(ids.next("execution-worker"));
  const agentEvaluation = new AgentEvaluationService({ executions: executionService,
    publication: (record, pointer) => readScopedPublication(knowledgeDeps, record, pointer),
    project: (raw, record) => projectEvaluationTask(raw, record.id, protectedResults.consumed(record)),
    mode: options.executionHandlerFactory || options.executionHandler ? "simulated-graph" : "browser-replay",
    repo: new InMemoryAgentEvaluations((event, apply) => identity.commitManagementEvent(event, null, null, apply,
      { timestamp: () => options.clock.now().toISOString() })), judge: new ScriptedAgentJudge(),
    dataset: AgentDatasetInputDto, submit: AgentEvalSubmitDto, reply: AgentJudgeReplyDto, generation: currentGeneration,
    iam: authorisation, current: authorisationCurrent, ids, clock: options.clock, audit });
  const evaluation = new EvaluationService({ reader: identity.evaluation, transactions: identity, retrieval,
    workspaces: identity.workspaces, authorisation, clock: options.clock, ids, audit });
  const freshness = new KnowledgeFreshnessService({ knowledge, publications: identity.publication,
    refinery: identity.refinery, sources, clock: options.clock });
  const users = new UserService({
    accounts: identity.accounts, authorisation, transactions: identity, hasher: options.hasher, tokens: options.tokens,
    clock: host.clock, audit
  });
  const governance = new GovernanceService({
    current: proof => generationCurrent() && authorisationCurrent(proof),
    authorisation, accounts: identity.accounts, workspaces: identity.workspaces, memberships: identity.memberships,
    grants: identity.grants, audit: identity.audit, organisations: identity.organisations, transactions: identity, auditService: audit
  });
  const reconciler = new ApprovalReconciler(executionRepository, executionQueue, approvals, options.clock, generationCurrent, audit);
  const notificationRepository = new InMemoryTaskNotifications((event, apply) => identity.commitTrigger(event, apply));
  const notifications = new TaskNotifications({ repo: notificationRepository, tasks: triggerRepository, auth: triggerAuthority,
    executions: executionService, audit, generation: simulationGeneration, current: generationCurrent,
    now: () => awsRepository.clock.now().getTime(), elapsed: () => host.clock.now().getTime(),
    authorityContinuous: notificationAuthority({ identity, catalog: compositionRepository, directory, credential: awsCredential, policies, clock: awsRepository.clock }),
    nextId: () => ids.next("notification-conversation") + "-g" + simulationGeneration, wake: () => { if (!initialising) pump.wake(); } });
  const monitoring = new TaskMonitoring(executionService, triggerAuthority, (raw, execution, pin) =>
    taskMonitoringEvidence(raw, execution, pin, protectedResults.consumed(execution), !options.executionHandler && !options.executionHandlerFactory));
  const triggers: TriggerService = new TriggerService({ repo: triggerRepository,
    monitoring, destinationGuard: (actor, ws, config) => notifications.configurationGuard(actor, ws, config),
    dueReports: (id, version, now, owned) => scouts.dueReports(id, version, now, owned),
    scoutVersion: (id, triggerVersion) => {
      const row = scoutRepository.get("scout-" + id), v = row?.versions.at(-1);
      return row && v && (triggerVersion === undefined || v.triggerVersion === triggerVersion) ? { scoutId: row.definition.id, scoutVersion: v.version } : undefined;
    }, auth: triggerAuthority, executions: executionRepository,
    service: executionService, queue: executionQueue, clock: awsRepository.clock, ids, audit, generation: simulationGeneration,
    current: generationCurrent, wake: () => { if (!initialising) pump.wake(); }, observeDispatch: (e, auditId) => {
      if (e.trigger) recordTrace(traces, e, "committed", { kind: "trigger-dispatch", ...e.trigger, auditId });
    } });
  const tasks = new AgentTasks({ repo: triggerRepository, triggers, auth: triggerAuthority, executions: executionService, notifications,
    configuration: AgentTaskConfigurationDto, generation: simulationGeneration, current: generationCurrent, now: () => awsRepository.clock.now().getTime(),
    ...(options.minimumTaskIntervalMinutes !== undefined && { minimumIntervalMinutes: options.minimumTaskIntervalMinutes }) });
  const groupRepository = new InMemoryResourceGroups((event,apply) => identity.commitConnectorGovernance(event,awsRepository.clock,apply));
  const resourceGroups = new ResourceGroups({ repo: groupRepository, workspaces: identity.workspaces, iam: authorisation, audit, ids, clock: awsRepository.clock,
    aws: awsConnectors, sources, governance: connectorGovernance, generation: simulationGeneration, current: authorisationCurrent,
    stamp: () => directory.stamp(), generationCurrent });
  const jobs = (ws: string, principal: string) => {
    const definitions = triggerRepository.all().filter(t => t.workspaceId === ws &&
      triggerRepository.get(t.id)?.versions.at(-1)?.composition.connectorBindings.length);
    const busy = executionRepository.hasNonterminalExecution(ws) || identity.knowledgeWorkActive(ws) ||
      approvalRepository.list(organisation.id,ws,simulationGeneration).some(a => a.status === "pending" || a.status === "approved") ||
      awsRepository.list(organisation.id).some(r => r.status === "verifying" && (r.ownership.type === "workspace" ? r.ownership.workspaceId === ws : r.shares.some(s => s.workspaceId === ws)));
    const owned = definitions.filter(t => t.ownerId === principal);
    return { busy, needsPause: owned.some(t => t.status === "active"), paused: owned.some(t => t.status === "paused"),
      restricted: definitions.some(t => t.status === "active" && t.ownerId !== principal),
      stamp: JSON.stringify([busy, definitions.map(t => [t.id,t.revision])]) };
  };
  const migrations = new ConnectorMigrations({ groups: resourceGroups, records: groupRepository, iam: authorisation, organisations: identity.organisations,
    generation: simulationGeneration, current: authorisationCurrent, generationCurrent, jobs, ids, clock: awsRepository.clock, audit,
    record: (event,check) => identity.commitMonitoringEvents([event],check),
    commit: (w,event,groups,current,activate) => identity.commitModeMigration(w,event,() => current() && groupRepository.canActivate(groups,event),
      register => { activate(register); groupRepository.activate(groups,event,register); }),
    prepare: async input => {
      const ws = input.workspace.id;
      const org = await identity.organisations.findById(input.actor.organisationId);
      const denied: PreparedBindings = { mappings: [], profiles: [], sources: [], blockers: ["MANAGEMENT_AUTHORITY"], current: () => true, activate: () => {} };
      if (!org || (await identity.grants.listByWorkspace(ws)).some(g => g.resourceType === "connector" && g.effect === "deny")) return denied;
      const otherMembers = (await identity.memberships.listByWorkspace(ws)).some(m => m.status === "active" && m.userId !== input.actor.principalId);
      if (input.workspace.type === "knowledge") return prepareKnowledgeMigration(input,{ inventory: () => identity.migrationInventory(ws), otherMembers,
        verify: (provider,kind,id) => simulatedResources[provider].some(row => row.kind === kind && row.providerResourceId === id),
        sources: identity.sources, ids, clock: awsRepository.clock, policy: org.connectorPolicy, activate: (write,lifetime,register) => identity.activateKnowledgeMigration(write,lifetime,register) });
      if (jira && ws === "workspace-platform") return { ...denied, blockers: ["UNMAPPED_BINDING"] };
      const stamp = policyStamp();
      const installations: Array<ReturnType<SyntheticAwsProvider["prepareInstallation"]>> = [];
      return prepareAwsMigration(input,{ repository: awsRepository, clock: awsRepository.clock, ids, policy: org.connectorPolicy, validator: compositionValidator, otherMembers,
        profiles: compositionRepository.migrationProfiles(ws), profileCurrent: () => stamp === policyStamp(),
        profileAuthority: id => management.migrationAuthority(input.actor, ws, id),
        hasConsents: id => directory.grants(id).some(g => g.workspaceId === ws && g.revokedAt === null && g.expiresAt > awsRepository.clock.now().getTime()),
        verify: r => {
          const provider = new SyntheticAwsProvider(awsRepository.clock, undefined, () => consume("verification-failure"));
          provider.provision(r);
          installations.push(awsProvider.prepareInstallation(r));
          return awsConnectors.verifyMigration(r,provider,input.current);
        },
        activate: (records,versions,register) => {
          for (const install of installations) install(register);
          awsRepository.activateMigration(records,register);
          compositionRepository.activateProfileVersions(versions,register);
        } });
    } });
  identity.registerMigrationDependencies(ws => groupRepository.list(ws).length > 0 || compositionRepository.migrationProfiles(ws).length > 0 ||
    jobs(ws,"").busy || triggerRepository.all().some(t => t.workspaceId === ws) || (jira !== undefined && ws === "workspace-platform") ||
    awsRepository.list(organisation.id).some(r => r.ownership.type === "workspace" ? r.ownership.workspaceId === ws : r.shares.some(s => s.workspaceId === ws)));
  const pump = new ExecutionPump(() => executionQueue.pendingCount(), () => executionWorker.processNext(), () => cancellations.interruptAll(), async () => {
    // Even a failed trigger listing must leave approval maintenance and queued work runnable.
    const due = [await triggers.tick().catch(() => 1000), await notifications.tick().catch(() => 1000), await reconciler.tick()]
      .filter((ms): ms is number => ms !== null);
    return due.length ? Math.min(...due) : null;
  }, () => options.clock.now().getTime());
  identity.observeAuthorityChanges(() => notifications.authorityChanged());
  if (qa && qa.preparation.includes("task-draft")) {
    const ws = "workspace-platform";
    const owner = { principalId: "user-daniel", organisationId: organisation.id, requestId: "qa-task-draft" };
    const issuer = { ...owner, principalId: fallbackOwner.user.id };
    if (!await identity.memberships.findByWorkspaceAndUser(ws, issuer.principalId)) {
      await workspaces.addMember(owner, ws, fallbackOwner.user.email, "editor");
    }
    await prepareQaTaskDraft(tasks, connectorGovernance, issuer, owner, ws, simulationGeneration, generationCurrent);
    completedPreparation.add("task-draft");
  }
  if (scenario === "scout-anomaly") {
    const ws = "workspace-platform", profile = "agent-lambda-scout";
    const owner = { principalId: "user-daniel", organisationId: organisation.id, requestId: "seed-monitoring-rule" };
    const issuer = { ...owner, principalId: fallbackOwner.user.id };
    if (!await identity.memberships.findByWorkspaceAndUser(ws, issuer.principalId))
      await workspaces.addMember(owner, ws, fallbackOwner.user.email, "editor");
    const access = (await connectorGovernance.inspect(issuer, ws, checkoutConnectorId, generationCurrent)).data;
    const target = access.targets.find(t => t.capability === "cloudwatch:metrics" && t.providerResourceId.endsWith(":checkout"));
    if (!target) throw new PlatformConflictError("Checkout metrics fixture unavailable");
    const grant = (await connectorGovernance.create(issuer,ws,checkoutConnectorId,{
      expectedRevision:access.revision,principalId:owner.principalId,target,expiresAt:clock.now().getTime()+7*86400000,
      authorisation:{kind:"background-consent",agentProfileId:profile,agentProfileVersionId:profile+"-v2",selectionRevision:0,delegationId:null}
    },generationCurrent)).data.grants.at(-1)!;
    const trigger = (await triggers.create(owner,ws,{agentProfileId:profile,agentProfileVersionId:profile+"-v2",selectionRevision:0,
      consentIds:[grant.id],schedule:{kind:"interval",minutes:15},monitoring:{signal:"Duration",periodSeconds:60,lookbackMinutes:15}},generationCurrent)).data;
    await scouts.configure(owner,ws,trigger.id,{generation:simulationGeneration,triggerVersion:1,expectedVersion:0,
      policy:{metric:"Duration",unit:"Milliseconds",lookbackMinutes:15,minSamples:1,baseline:null,
        rule:{id:"checkout-duration",kind:"threshold",comparator:"gt",threshold:400}}},generationCurrent);
  }
  if (qa && qa.preparation.includes("repository-investigator")) {
    if (!managedGitHub) throw new Error("QA Repository Investigator requires Managed GitHub preparation");
    await prepareQaRepositoryProfile(management, organisation.id, simulationGeneration, managedGitHub.id);
    completedPreparation.add("repository-investigator");
  }
  if (scenario === "retrieval-regression" || (qa && qa.preparation.includes("retrieval-dataset"))) {
    const workspace = "workspace-checkout", principalId = "user-maya";
    const doc = (await identity.knowledge.listDocuments(workspace)).find(d => d.slug === "checkout-order-flow");
    if (!doc?.searchableRevisionId) throw new PlatformConflictError("Checkout evaluation reference unavailable");
    await evaluation.createDataset({organisationId:organisation.id,principalId,requestId:"seed-retrieval-evaluation"},workspace,{
      name:"Checkout order processing",description:"Known published checkout architecture reference",cases:[{
        principalId,query:"checkout order processing",relevanceLabels:[{documentId:doc.id,chunkId:null,relevance:3}],
        expectedCitationRevisionIds:[doc.searchableRevisionId],expectedEvidenceAvailability:"available"
      }]
    });
    if (qa) completedPreparation.add("retrieval-dataset");
  }
  if (qa && (qa.preparation.length !== completedPreparation.size || qa.preparation.some(step => !completedPreparation.has(step)))) {
    throw new Error("QA generation did not complete its required preparation");
  }
  const qaStatus = qa && host.qaProfileId ? {
    ...qaFixtureStatus(host.qaProfileId, mode, scenario),
    preparation: QaGenerationPreparation.parse({ version: 1, applied: [...completedPreparation], skipped: qa.skipped })
  } : undefined;
  controls.defaults();
  initialising = false;
  return {
    controls, clock, qaStatus,
    resourceGroups, groupRepository, migrations, artifacts, artifactRepository, artifactStorage, agentEvaluation, triggers, tasks, triggerRepository,
    notifications, notificationRepository, scouts, scoutRepository, reconcileApprovals: () => reconciler.tick(),
    stopWorker: async () => { await Promise.all([writeReconciler?.stop(), pump.stop()]); },
    identity, agents, agentService, management, connectorGovernance, approvals, toolPolicies, knowledge, publication, sources, awsConnectors, awsSetup, githubManagement, awsRepository, awsProvider, ingestion, refinery, retrieval, evaluation, freshness,
    traces, jira, compositionRepository, compositionValidator, executionRepository, executionQueue, executionService, executionWorker, createExecutionWorker,
    executionHandler, toolGateway, compositionConnectors, cancellations, ids, audit, authentication, authorisation, workspaces, resourceGrants, users, governance,
    investigationContext() {
      return { service: executionService, artifacts, triggers, tasks, notifications, scouts, agentEvaluation, approvals, toolPolicies, management, authentication, wake:()=>pump.wake(), processQueued:()=>pump.tick() };
    },
    simulationGeneration
  };
}

export type DemoRuntimeState = Awaited<ReturnType<typeof buildState>>;

export async function createDemoRuntime(host: DemoRuntimeOptions) {
  const options = {...host, clock:observedClock(host.clock)};
  const fixture = options.qaProfileId ? qaOwner : demoUsers[0];
  if (!fixture) throw new Error("Missing demo owner");
  const initialOwner = options.bootstrapOwner ?? {
    user: UserDto.parse(fixture),
    credential: {
      userId: fixture.id, passwordHash: (await fixtureHashes(options.hasher)).users[0] ?? "",
      passwordChangedAt: fixture.createdAt, credentialVersion: 1
    }
  };
  let memorySnapshot: DurableIdentityState = {
    organisation: demoOrganisation, accounts: [initialOwner], ownershipAudit: [AuditEventDto.parse({
      id: "owner-audit-1", organisationId: demoOrganisation.id, workspaceId: null,
      actorId: initialOwner.user.id, action: "organisation:bootstrap", resourceType: "user", resourceId: initialOwner.user.id,
      outcome: "success", requestId: "bootstrap", timestamp: initialOwner.user.createdAt, metadata: {}
    })]
  };
  const repository = options.identities ?? {
    load: async () => structuredClone(memorySnapshot),
    save: async (snapshot: DurableIdentityState) => { memorySnapshot = structuredClone(snapshot); }
  };
  const qa = options.qaProfileId && qaProfile(options.qaProfileId);
  const mode = options.executionHandlerFactory || options.executionHandler ? "simulated" : "mock";
  if (qa && !qa.modes.includes(mode)) throw new PlatformInvalidInputError("QA profile is unavailable in this runtime");
  let scenario: DemoScenarioIdType = qa ? qa.baseScenarioId : "healthy";
  let runtimeGeneration = 1;
  async function prepare(id:DemoScenarioIdType, generation:number) {
    let discarded = false;
    const current = () => discarded ? -1 : runtimeGeneration;
    const durable: DurableIdentityRepository = {
      load: () => repository.load(),
      save: snapshot => {
        if (generation !== current()) throw new PlatformConflictError("Retired durable identity write");
        return repository.save(snapshot);
      }
    };
    try {
      const candidate = await buildState(options,id,durable,generation,current);
      return { candidate, discard: () => {discarded = true; void candidate.stopWorker().catch(() => {});} };
    } catch (error) {discarded = true; throw error;}
  }
  let active = await prepare(scenario,runtimeGeneration);
  let state = active.candidate;
  let exclusiveTail: Promise<void> = Promise.resolve();
  const workspaceTails = new Map<string, Promise<void>>();
  async function run<T>(operation: () => Promise<T>, workspaceId?: string): Promise<T> {
    const previous = workspaceId === undefined
      ? [exclusiveTail, ...workspaceTails.values()]
      : [exclusiveTail, ...(workspaceTails.has(workspaceId) ? [workspaceTails.get(workspaceId)!] : [])];
    let release!: () => void;
    const finished = new Promise<void>((resolve) => { release = resolve; });
    if (workspaceId === undefined) exclusiveTail = finished;
    else workspaceTails.set(workspaceId, finished);
    try {
      await Promise.all(previous);
      await repository.load();
      return await operation();
    } finally {
      if (workspaceId !== undefined && workspaceTails.get(workspaceId) === finished) workspaceTails.delete(workspaceId);
      release();
    }
  }
  async function replace(next: DemoScenarioIdType, check = () => {}, actor?: RequestActor, operation = "load"): Promise<void> {
    const nextGeneration = runtimeGeneration + 1;
    const nextState = await prepare(next, nextGeneration);
    try {
      check();
      if (actor) {
        nextState.candidate.controls.record(operation + " " + next);
        await record(nextState.candidate, actor, operation, next);
      }
      check();
    } catch (error) { nextState.discard(); throw error; }
    const retired = active;
    runtimeGeneration = nextGeneration;
    active = nextState;
    state = active.candidate;
    scenario = next;
    // Cancellation and timer retirement happen before stopWorker's first await.
    retired.discard();
  }
  let auditSequence = 0;
  async function record(target: DemoRuntimeState, actor: RequestActor, operation: string, id = scenario,
    reason?: "STALE_CONTROL" | "INVALID_CONTROL") {
    await target.identity.audit.append(AuditEventDto.parse({
      id: "demo-control-" + target.simulationGeneration + "-" + ++auditSequence, organisationId:actor.organisationId, workspaceId:null, actorId:actor.principalId,
      action:"demo:" + operation, resourceType:"scenario", resourceId:id, outcome:reason ? "denied" : "success", requestId:actor.requestId,
      timestamp:target.clock.now().toISOString(), metadata:{generation:target.simulationGeneration,revision:target.controls.controlRevision,...(reason && {reasonCode: reason})}
    }));
  }
  async function authority(actor: RequestActor, session: () => boolean) {
    const captured = state;
    const revision = await captured.authorisation.require({...actor, action:"organisation:workspace:create"});
    const current = () => session() && captured === state && revision === captured.identity.currentAccessRevision();
    if (!current()) throw new PlatformConflictError("Simulation authority changed");
    return current;
  }
  const controlRevision = () => state.controls.controlRevision;
  const qaEnvironment = qa ? { fixtureVersion: qaFixtureVersion, profileId: qa.id } as const : undefined;
  const inspect = () => ({
    current: scenario, scenarios: structuredClone(demoScenarios), ...state.controls.snapshot(),
    ...(state.qaStatus && { qa: structuredClone(state.qaStatus) })
  });
  async function manage(actor: RequestActor, session: () => boolean, input: LabChange | (ControlVersion & {operation:"load"; id:DemoScenarioIdType}) | (ControlVersion & {operation:"reset"})) {
    const permitted = await authority(actor,session);
    const check = () => {
      if (!permitted()) throw new PlatformConflictError("Simulation authority changed");
      state.controls.check(input);
    };
    check();
    if (input.operation === "load" || input.operation === "reset") {
      await replace(input.operation === "load" ? input.id : scenario, check, actor, input.operation);
    } else if (input.operation === "advance" || input.operation === "advance-next") {
      let elapsed: number;
      if (input.operation === "advance-next") {
        const trigger = await state.triggers.inspect(actor,input.workspaceId,input.triggerId,permitted);
        const t = trigger.data;
        check();
        if (!trigger.current() || !t.input || !t.nextDue || t.status !== "active" || t.revision !== input.expectedTriggerRevision)
          throw new PlatformConflictError("Scheduled occurrence changed");
        elapsed = Date.parse(t.nextDue) - state.clock.now().getTime();
      } else elapsed = input.milliseconds;
      if (!Number.isSafeInteger(elapsed) || elapsed < 1 || elapsed > maximumAdvanceMs)
        throw new PlatformInvalidInputError("Choose an interval of one millisecond to one day");
      state.clock.advance(elapsed);
      state.controls.record("advanced " + elapsed + " ms");
      try {
        await state.triggers.tick();
        state.controls.record("due schedule check completed");
      } finally { state.investigationContext().wake(); }
    } else {
      state.controls.change(input);
    }
    if (input.operation !== "load" && input.operation !== "reset") await record(state,actor,input.operation);
    return inspect();
  }
  async function runIngestion(workspaceId: string, id: string, authenticate: (state: DemoRuntimeState) => Promise<RequestActor>) {
    let captured: DemoRuntimeState | undefined;
    let initiator: RequestActor | undefined;
    let currentJob: Awaited<ReturnType<IngestionService["get"]>> | undefined;
    try {
      const started = await run(async () => {
        captured = state;
        initiator = await authenticate(state);
        const result = await state.ingestion.start(initiator, workspaceId, id);
        currentJob = result.job;
        return result;
      }, workspaceId);
      const step = async (stage: "normalising" | "extracting" | "analysing" | "ready-for-refinement", progress: number) =>
        run(async () => {
          if (state !== captured || !currentJob) throw new PlatformConflictError("Runtime changed during ingestion");
          currentJob = await state.ingestion.advance(await authenticate(state), workspaceId, currentJob, stage, progress);
          return currentJob;
        }, workspaceId);
      if ((await step("normalising", 25)).status === "cancelled") return currentJob!;
      if ((await step("extracting", 45)).status === "cancelled") return currentJob!;
      const output = await extractIngestion(started.job, started.snapshots, async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        return run(async () => {
          if (state !== captured) throw new PlatformConflictError("Runtime changed during ingestion");
          const job = await state.ingestion.get(await authenticate(state), workspaceId, id);
          return job.status === "running";
        }, workspaceId);
      });
      if (!output) return run(async () => {
        if (state !== captured) throw new PlatformConflictError("Runtime changed during ingestion");
        return state.ingestion.get(await authenticate(state), workspaceId, id);
      }, workspaceId);
      if ((await step("analysing", 70)).status === "cancelled") return currentJob!;
      if ((await step("ready-for-refinement", 90)).status === "cancelled") return currentJob!;
      return await run(async () => {
        if (state !== captured || !currentJob) throw new PlatformConflictError("Runtime changed during ingestion");
        currentJob = await state.ingestion.complete(await authenticate(state), workspaceId, currentJob, output);
        return currentJob;
      }, workspaceId);
    } catch (error) {
      if (captured && initiator && currentJob) {
        await run(async () => {
          if (state === captured && currentJob) await state.ingestion.failRunning(currentJob, initiator!);
        }, workspaceId);
      }
      throw error;
    }
  }
  async function runRefinery(workspaceId: string, authenticate: (state: DemoRuntimeState) => Promise<RequestActor>,
    prepare: (service: RefineryService, actor: RequestActor) => Promise<RefineryExecution>): Promise<RefineryRecord> {
    let captured!: DemoRuntimeState;
    let initiator!: RequestActor;
    const execution = await run(async () => {
      captured = state;
      initiator = await authenticate(state);
      return prepare(state.refinery, initiator);
    }, workspaceId);
    const result = await execution.execute();
    return run(async () => {
      if (state !== captured) throw new PlatformConflictError("Runtime changed during refinement");
      const current = await authenticate(state);
      if (current.principalId !== initiator.principalId || current.organisationId !== initiator.organisationId) {
        throw new PlatformConflictError("Refinement identity changed");
      }
      return execution.commit(current, result);
    }, workspaceId);
  }
  return {
    get state(): DemoRuntimeState { return state; },
    get scenario(): DemoScenarioIdType { return scenario; },
    qaEnvironment,
    run,
    runIngestion,
    runRefinery,
    authority, inspect, controlRevision,
    manage: (actor: RequestActor, session: () => boolean, input: Parameters<typeof manage>[2]) => run(async () => {
      try {
        return await manage(actor, session, input);
      } catch (error) {
        const reason = error instanceof PlatformConflictError ? "STALE_CONTROL"
          : error instanceof PlatformInvalidInputError ? "INVALID_CONTROL" : undefined;
        if (reason && session()) await record(state, actor, input.operation, scenario, reason);
        throw error;
      }
    }),
    load: (next: DemoScenarioIdType) => run(() => replace(next)),
    async reset(): Promise<void> {
      await run(() => replace(scenario));
    }
  };
}
