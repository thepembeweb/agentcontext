import { AuditService,ConnectorGovernance,PlatformInvalidInputError } from "@agentcontext/application";
import { ProtectedToolGateway,ToolRegistry,disclosedTraceEvents } from "@agentcontext/application/execution";
import { githubDisclosureBasis,IamPlatform,IamState,MongoAuditEvents,MongoExecutionStore,PersistenceError,type Attribution,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { CheckpointJsonDto,ToolArgumentsDto } from "@agentcontext/contracts/execution";
import { TraceEventDto } from "@agentcontext/contracts";
import { GitHubRepositoryInvestigation,githubAgentReadId,githubReadCatalogue,githubReadLimits,githubReadVersion,isGitHubRepositoryInvestigation } from "@agentcontext/contracts/github-reads";
import type { protectedGitHubClient } from "@agentcontext/credential-worker/github-workload-channel";
import { compositionSeed } from "@agentcontext/demo-runtime/agent-composition";
import { githubRepositoryTemplate } from "@agentcontext/demo-runtime/management-catalog";
import { createScriptedModelGateway,demoModelScenario,githubRepositoryDecision,modelFixtureSchemas } from "@agentcontext/demo-runtime/model-gateway";
import { executionTraceId,traceLimits } from "@agentcontext/domain/execution";
import { evaluateToolPolicies,sourceAuthentication,type CredentialAuthority } from "@agentcontext/domain";
import type { AuthorisationRequest,AuthorisationService,Clock,IdGenerator,ModelGateway } from "@agentcontext/ports";
import { fenceCurrentPermission } from "./current-iam";
import { executionAuthority,openDurableExecution } from "./durable-execution";
import { githubToolRegistrations,type DurableGitHubControls } from "./github-tools";

const unavailable = (): never => { throw new PersistenceError("not_found"); };
const scheduler = { schedule(ms: number,callback: () => void) {
  const timer = setTimeout(callback,ms);
  return () => clearTimeout(timer);
} };
const ref = githubRepositoryTemplate;
export type GitHubAgentChannel = Pick<ReturnType<typeof protectedGitHubClient>,"inventory" | "execute" | "retrieve" | "disclose">;
export type GitHubAgentOptions = {
  workspaceId: string;
  repositories: readonly number[];
  channel: GitHubAgentChannel;
} & (
  { observations: "provider" } |
  { observations: "fixture"; foregroundTimeout?: (durationMs: number) => AbortSignal }
);

export function listGitHubAcceptanceRuns(runtime: MongoInfrastructure,actor: Attribution,generation: number,options: GitHubAgentOptions,
  clock: Clock,ids: IdGenerator,after: string | null) {
  const { providerId,modelId } = ref.modelConfiguration;
  const base = { clock,ids,ceilings:ref.executionLimits,providerId,modelId };
  const store = new MongoExecutionStore(runtime,actor,generation,{ check(tx,who,record,operation,disclosingGraphState) {
    const [binding] = record.compositionSnapshot.connectorBindings;
    if (!binding || binding.resourceIds.length !== 1 || !options.repositories.includes(Number(binding.resourceIds[0])) ||
      actor.workspaceId !== options.workspaceId || !isGitHubRepositoryInvestigation(record.compositionSnapshot)) return unavailable();
    return executionAuthority({ ...base,github:{ connectorId:binding.connectorId } }).check(tx,who,record,operation,disclosingGraphState);
  } },clock,ids);
  return store.listByWorkspace(after,25);
}

export async function openGitHubAcceptanceGraph(runtime: MongoInfrastructure,actor: Attribution,generation: number,options: GitHubAgentOptions,
  selection: { connectorId: string; repositoryId: number },proof: { sessionToken: string; csrfToken?: string },clock: Clock,ids: IdGenerator) {
  const { organisationId,workspaceId,principalId } = actor, { connectorId,repositoryId } = selection;
  const { channel } = options;
  if (workspaceId !== options.workspaceId || !options.repositories.includes(repositoryId)) return unavailable();
  const request = { workspaceId,connectorId };
  const admitted = await channel.inventory({ sessionToken: proof.sessionToken },request,{
    deadline: clock.now().getTime()+githubReadLimits.actionMs
  }).catch(unavailable);
  if (!admitted.repositories.includes(repositoryId)) return unavailable();
  const state = await runtime.transaction("github-graph-inputs",async tx => {
    const iam = new IamState(tx,organisationId);
    const organisation = await iam.organisation(), workspace = await iam.workspace(workspaceId);
    const membership = await new IamPlatform(iam).memberships.findByWorkspaceAndUser(workspaceId,principalId);
    const mode = await iam.one("workspace_modes",{ workspaceId,status: "active",generation });
    if (!organisation || workspace?.type !== "agent" || membership?.status !== "active" || mode?.mode !== admitted.mode) return unavailable();
    const policies = (await iam.bounded("exec_policy_current",{ workspaceId },128)).map(row => row.value);
    const [last] = await tx.collection("exec_policies").page({ organisationId,workspaceId },{ epoch: -1 },1);
    return { organisation,workspace,membership,policies,epoch: last?.epoch ?? 0 };
  });
  const authorise = async (input: AuthorisationRequest) => {
    if (input.organisationId !== organisationId || input.workspaceId !== workspaceId || input.principalId !== principalId || !input.resource)
      return unavailable();
    const { resource } = input;
    const { pin } = await runtime.transaction("github-graph-permission",tx => fenceCurrentPermission(tx,actor,input.action,
      async () => ({ scope: { resource },value: null }),clock));
    return { revision: pin.revision,validUntil: pin.validUntil,evaluatedAt: clock.now().getTime(),
      decision: { allowed: true,reasonCode: "current-iam",policyVersion: String(pin.revision) } };
  };
  const iam: AuthorisationService = {
    evaluateWithValidity: authorise,requireForWrite: authorise,evaluate: async input => (await authorise(input)).decision,
    require: async input => (await authorise(input)).revision,evaluateResources: unavailable,requireResourceScope: unavailable
  };
  const audit = new AuditService(new MongoAuditEvents(runtime),clock,ids);
  const organisations = { findById: async (id: string) => id === organisationId ? state.organisation : null };
  const workspaces = { findById: async (id: string) => id === workspaceId ? state.workspace : null,
    listByOrganisation: async (id: string) => id === organisationId ? [state.workspace] : [] };
  const ownership = admitted.mode === "independent" ? { type: "workspace" as const,organisationId,workspaceId } :
    { type: "organisation" as const,organisationId };
  const resources = async (id: string) => id === connectorId ?
    [{ connectorId,providerResourceId: String(repositoryId),capabilities: ["read"] }] : [];
  const governance = new ConnectorGovernance({
    directory: {
      async credential(ws,id): Promise<CredentialAuthority | null> {
        if (ws !== workspaceId || id !== connectorId) return null;
        return { connectorId,ownership,ownerId: admitted.ownerId,provider: "github",
          authentication: sourceAuthentication("github",admitted.mode === "independent"),version: admitted.credentialRevision,
          active: true,issuedAt: Date.parse(admitted.issuedAt),expiresAt: admitted.validUntil,
          targets: [{ providerResourceId: String(repositoryId),capability: "read",region: null }] };
      },
      grants: () => [],revision: () => 1,stamp: () => 1,revoked: () => false,commit: unavailable
    },
    iam,organisations,workspaces,clock,current: (p,t) => p.validUntil !== null && t < p.validUntil,
    generationCurrent: () => true,ids,audit,profiles: {
      findProfile: unavailable,findProfileVersion: unavailable,profileRevision: unavailable,selection: unavailable
    }
  });
  const registrations = githubToolRegistrations({ createdAt: clock.now().toISOString(),createdBy: principalId },async (tool,input,receipt,timeoutMs,signal) => {
    if (input.connectorId !== connectorId || input.resource.id !== String(repositoryId) || !proof.csrfToken) return unavailable();
    // The action workload fences this admitted revision again before custody, dispatch and publication.
    return channel.execute({ sessionToken: proof.sessionToken,csrfToken: proof.csrfToken },{ ...actor,connectorId,tool,
      arguments: input.arguments,receipt,credentialRevision: admitted.credentialRevision },
      { deadline: clock.now().getTime()+Math.min(timeoutMs,githubReadLimits.actionMs),cancellation: signal });
  });
  const catalog = { readTool: (tool: { id: string; version: number }) =>
    registrations.find(row => row.definition.id === tool.id && row.definition.version === tool.version)?.definition ?? null,
    toolAccessRevision: () => 1 };
  const gateway = new ProtectedToolGateway({
    governance,iam,organisations,workspaces,clock,scheduler,audit,catalog,proofCurrent: (p,t) => p.validUntil !== null && t < p.validUntil,
    permitsWriteObservation: () => false,approvalPreview: unavailable,approvals: unavailable,execution: unavailable,
    policies: { prepare: context => time => evaluateToolPolicies(context,state.policies,state.epoch,time) },
    memberships: { findByWorkspaceAndUser: async (ws,id) => ws === workspaceId && id === principalId ? state.membership : null,
      listByWorkspace: async ws => ws === workspaceId ? [state.membership] : [] },
    connectors: {
      findConnector: async (ws,id) => ws === workspaceId && (await resources(id)).length ?
        { id,provider: "github",status: "active",ownership } : null,
      listConnectorResources: resources,listSharedResources: async (ws,id) => ws === workspaceId ? resources(id) : [],
      syntheticConnection: () => false,revision: () => 1
    },
    results: { claim: unavailable,put: unavailable,get: unavailable,depend: unavailable,current: unavailable },
    registry: new ToolRegistry(registrations.map(row => row.entry),registrations.map(row => row.adapter),modelFixtureSchemas),
    codecs: { definition: ToolDefinitionDto,args: ToolArgumentsDto,bounded: CheckpointJsonDto }
  });
  const model: ModelGateway = { invoke(input,controls) {
    const { assignment } = demoModelScenario("single-tool",input.executionId,input.modelCallId);
    return createScriptedModelGateway({ clock,scheduler,catalog: {
      findTool: async tool => catalog.readTool(tool),
      findModelCapabilities: async (provider,id) =>
        compositionSeed.models.find(row => row.providerId === provider && row.modelId === id)?.capabilities ?? null
    },assignments: [{ ...assignment,identity: { ...assignment.identity,organisationId,workspaceId } }],
    decide: provider => githubRepositoryDecision({ ...input,messages: provider.messages,tools: provider.tools.map(tool => tool.tool) },repositoryId)
      ?? { kind: "failure",code: "permanent_provider_failure" }
    }).invoke(input,controls);
  } };
  const github: DurableGitHubControls = { connectorId,gateway,observations: options.observations,
    disclose: input => channel.disclose({ sessionToken: proof.sessionToken },input,{ deadline: clock.now().getTime()+githubReadLimits.actionMs }),
    retrieve: (_execution,who,receipt,binding,tool) => {
      if (!proof.csrfToken || who.sessionId !== actor.sessionId || binding !== connectorId ||
          !githubAgentReadId(tool.id) || tool.version !== githubReadVersion) return unavailable();
      return channel.retrieve({ sessionToken: proof.sessionToken,csrfToken: proof.csrfToken },{ ...who,receipt,connectorId,
        tool:{ id:tool.id,version:githubReadVersion } },
        { deadline: clock.now().getTime()+githubReadLimits.actionMs });
    }
  };
  const host = await openDurableExecution(runtime,actor,generation,{ github,clock,ids,model,ceilings: ref.executionLimits,
    providerId: ref.modelConfiguration.providerId,modelId: ref.modelConfiguration.modelId });
  async function repositoryTrace(executionId: string,cursor?: string) {
    const traceId = executionTraceId({ organisationId,workspaceId,id:executionId,simulationGeneration:generation });
    const after = cursor === undefined ? 0 : Number(cursor.slice(cursor.lastIndexOf("/")+1));
    if (!Number.isSafeInteger(after) || after < 0 || cursor !== undefined && cursor !== traceId+"/"+after)
      throw new PlatformInvalidInputError("Invalid execution trace cursor");
    return host.store.withDisclosure(executionId,"trace","trace",after,async ({ tx,scope,row }) => {
      const rows = await tx.collection("exec_traces").list(scope,traceLimits.events+1);
      const traces = rows.map(entry => TraceEventDto.parse(entry.value)).sort((a,b) => a.sequence-b.sequence);
      const record = row.value, snapshot = record.compositionSnapshot, head = row.traceHead,floor = Math.max(0,head-traceLimits.events);
      if (after < floor || after > head || traces.length !== head-floor ||
          traces.some((item,index) => item.sequence !== floor+1+index)) return unavailable();
      const events = disclosedTraceEvents(traces.filter(item => item.sequence > after).slice(0,traceLimits.page));
      const last = events.at(-1)?.sequence ?? after;
      return { traceId,organisationId,workspaceId,executionId,generation,correlationId:record.correlationId,principalId,
        profile:{ id:record.agentProfileId,version:snapshot.agentProfileVersion },profileVersionId:snapshot.agentProfileVersionId,
        graph:snapshot.graph,providerId:snapshot.modelConfiguration.providerId,modelId:snapshot.modelConfiguration.modelId,
        status:record.status,budget:record.budget,events,floor,head,next:last < head ? traceId+"/"+last : null,
        completeness:floor ? "truncated" as const : record.completedAt ? "retained" as const : "in-progress" as const,
        retainedCounts:{ modelCalls:traces.filter(item => item.detail.kind === "model-settlement").length,
          modelEntries:traces.filter(item => item.detail.kind === "model-entry").length,
          invocations:traces.filter(item => item.detail.kind === "invocation").length,
          providerEntries:traces.filter(item => item.detail.kind === "gateway" && item.detail.stage === "adapter-entered").length },
        waitingMs:null };
    });
  }
  return { ...host,repositoryTrace,repositoryResult: (executionId: string) => host.store.withDisclosure(executionId,"result","result","repository",
    async unit => {
      const { tx,scope,row } = unit;
      if (row.value.status !== "succeeded" || !isGitHubRepositoryInvestigation(row.value.compositionSnapshot)) return unavailable();
      const state = new IamState(tx,scope.organisationId);
      const content = await state.one("exec_content",{ ...scope,kind: "result",epoch: row.epoch });
      const result = GitHubRepositoryInvestigation.safeParse(content?.value);
      const { dependencies } = await githubDisclosureBasis(unit,"result");
      const reads = dependencies.filter(({ tool }) => tool.id === "github.repository.file.read");
      if (!result.success || result.data.executionId !== executionId || result.data.synthetic !== (options.observations === "fixture") ||
          reads.length !== 1 || !reads[0]) return unavailable();
      const evidence = await state.one("exec_evidence",{ ...scope,invocationId: reads[0].invocationId,attemptId: reads[0].receipt.attemptId });
      const file = githubReadCatalogue["github.repository.file.read"].result.safeParse(evidence?.value);
      if (!evidence?.githubSeal || !file.success || file.data.repositoryId !== repositoryId ||
        result.data.repositoryId !== file.data.repositoryId || result.data.fullName !== file.data.fullName ||
        result.data.commitSha !== file.data.commitSha || result.data.path !== file.data.path ||
        result.data.observedAt !== file.data.observedAt || result.data.summary !== file.data.content) return unavailable();
      return result.data;
    }) };
}
