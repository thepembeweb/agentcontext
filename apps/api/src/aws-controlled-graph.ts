import { AuditService, ConnectorGovernance } from "@agentcontext/application";
import { ProtectedToolGateway, ToolRegistry } from "@agentcontext/application/execution";
import { currentAwsToolDisclosure, IamPlatform, IamState, MongoAuditEvents, MongoCredentialLifecycle, MongoExecutionTools,
  PersistenceError, type Attribution, type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { CheckpointJsonDto, ToolArgumentsDto } from "@agentcontext/contracts/execution";
import { acceptancePlan, type AcceptancePlan } from "@agentcontext/credential-worker/aws-acceptance-plan";
import { credentialPermission } from "@agentcontext/credential-worker/permission";
import { investigationSeed } from "@agentcontext/demo-runtime/agent-composition";
import { lambdaExecutables, lambdaLibraryTools } from "@agentcontext/demo-runtime/lambda-tools";
import { createScriptedModelGateway, demoModelScenario, modelFixtureSchemas } from "@agentcontext/demo-runtime/model-gateway";
import { evaluateToolPolicies } from "@agentcontext/domain";
import type { AuthorisationRequest, AuthorisationService, Clock, IdGenerator, ModelGateway } from "@agentcontext/ports";
import { protectedAwsClient, type AwsChannelSettings } from "./aws-workload-channel";
import { awsChannelHealth } from "./aws-acceptance-isolation";
import { fenceCurrentPermission } from "./current-iam";
import { awsToolCheck, type DurableAwsControls } from "./durable-aws";
import { openDurableExecution } from "./durable-execution";
import { investigationDecision } from "./scripted-investigation";

const unavailable = (): never => { throw new PersistenceError("not_found"); };
const scheduler = { schedule: (ms: number, callback: () => void) => {
  const timeout = setTimeout(callback,ms);
  return () => clearTimeout(timeout);
} };
const active = { status: "active" } as const;

export function controlledLambdaProfile(plan: AcceptancePlan,actor: Attribution,clock: Clock) {
  const seed = investigationSeed();
  const base = seed.versions.find(version => version.id === "agent-lambda-investigator-v2") ?? unavailable();
  const createdAt = clock.now().toISOString(), createdBy = actor.principalId;
  const tools = lambdaLibraryTools(createdBy,createdAt);
  const profile = { ...seed.profiles.find(profile => profile.id === base.agentProfileId)!,createdAt,createdBy,
    organisationId: actor.organisationId,workspaceId: actor.workspaceId,currentVersionId: base.id };
  const archetype = seed.archetypes.find(row => row.id === base.archetype.id && row.version === base.archetype.version) ?? unavailable();
  const version = { ...base,createdAt,createdBy,skills: [],knowledgeScopes: [],policyReferences: [],
    tools: tools.map(({ id,version }) => ({ tool: { id,version },connectorId: plan.connectorId })),
    connectorBindings: [{ connectorId: plan.connectorId,mode: "managed" as const,regions: [plan.region],
      resourceIds: plan.approvedFunctions,requiredCapabilities: tools.map(tool => tool.connectorRequirement!.capabilities[0]!) }] };
  return { profile,version,archetype,tools };
}

export async function openControlledLambdaGraph(runtime: MongoInfrastructure,planInput: AcceptancePlan,actor: Attribution,generation: number,
  channel: AwsChannelSettings,enrollmentDigest: string,clock: Clock,ids: IdGenerator,
  trust: import("@agentcontext/adapters-mongodb").AwsProjectionTrust) {
  const plan = acceptancePlan.parse(planInput);
  if (actor.organisationId !== plan.organisationId || actor.workspaceId !== plan.workspaceId) return unavailable();
  const { organisationId,workspaceId,principalId } = actor;
  const scoped = { organisationId,workspaceId };
  const selected = new MongoCredentialLifecycle(runtime,clock,ids,credentialPermission(clock),undefined,plan.provider.type,undefined,enrollmentDigest);
  const source = await runtime.transaction("aws-controlled-graph",async tx => {
    const state = new IamState(tx,organisationId);
    const organisation = await state.organisation(), workspace = await state.workspace(workspaceId);
    const membership = await new IamPlatform(state).memberships.findByWorkspaceAndUser(workspaceId,principalId);
    const toolPolicies = (await state.bounded("exec_policy_current",{ workspaceId },128)).map(row => row.value);
    const [lastPolicy] = await tx.collection("exec_policies").page(scoped,{ epoch: -1 },1);
    const definitions = (await state.bounded("exec_definitions",{ workspaceId,kind: "tool" },32)).map(row => ToolDefinitionDto.parse(row.value));
    if (!organisation || !workspace || membership?.status !== "active") return unavailable();
    return { organisation,workspace,membership,toolPolicies,lastPolicyEpoch: lastPolicy?.epoch ?? 0,definitions };
  });
  const authorise = async (request: AuthorisationRequest) => {
    if (request.organisationId !== organisationId || request.workspaceId !== workspaceId || request.principalId !== principalId || !request.resource)
      return unavailable();
    const resource = request.resource;
    const { pin } = await runtime.transaction("aws-graph-permission",tx => fenceCurrentPermission(tx,actor,request.action,
      async () => ({ scope: { resource },value: null }),clock));
    return { revision: pin.revision,validUntil: pin.validUntil,evaluatedAt: clock.now().getTime(),
      decision: { allowed: true,reasonCode: "current-iam",policyVersion: String(pin.revision) } };
  };
  const iam: AuthorisationService = {
    evaluateWithValidity: authorise,requireForWrite: authorise,
    evaluate: async request => (await authorise(request)).decision,
    require: async request => (await authorise(request)).revision,
    evaluateResources: unavailable,requireResourceScope: unavailable
  };
  const credential = async (ws: string,id: string) => {
    if (ws !== workspaceId || id !== plan.connectorId) return unavailable();
    return runtime.transaction("aws-graph-credential",async tx => {
      const state = new IamState(tx,organisationId);
      const current = await state.one("connector_credentials",{ "binding.workspaceId": null,"binding.connectorId": id,revokedAt: null });
      const share = await state.one("connector_shares",{ workspaceId,connectorId: id,...active });
      const target = share?.targets?.find(row => row.region === plan.region && plan.approvedFunctions.includes(row.providerResourceId));
      if (!current || !target) return unavailable();
      return selected.active(actor,current.binding,{ ...target,purpose: "interactive",credentialVersion: current.revision },tx);
    });
  };
  const resources = async (id: string) => {
    if (id !== plan.connectorId) return [];
    return runtime.transaction("aws-graph-resources",async tx => {
      const state = new IamState(tx,organisationId);
      const projection = await state.one("connector_activations",{ id,workspaceId,mode: "managed",...active });
      const share = await state.one("connector_shares",{ workspaceId,connectorId: id,...active });
      return projection?.resources.flatMap(({ member,capabilities }) => {
        if (member.provider !== "aws" || member.region !== plan.region || !plan.approvedFunctions.includes(member.providerResourceId)) return [];
        const eligible = capabilities.filter(capability => share?.targets?.some(target => target.region === member.region &&
          target.providerResourceId === member.providerResourceId && target.capability === capability));
        return eligible.length ? [{ connectorId: id,providerResourceId: member.providerResourceId,regions: [member.region],
          inventoryRevision: projection.revision,capabilities: eligible }] : [];
      }) ?? [];
    });
  };
  const audit = new AuditService(new MongoAuditEvents(runtime),clock,ids);
  const organisations = { findById: async (id: string) => id === organisationId ? source.organisation : null };
  const workspaces = { findById: async (id: string) => id === workspaceId ? source.workspace : null,
    listByOrganisation: async (id: string) => id === organisationId ? [source.workspace] : [] };
  const governance = new ConnectorGovernance({
    directory: { credential: async (ws,id) => (await credential(ws,id)).credential,grants: () => [],
      revision: () => 1,stamp: () => 1,revoked: () => false,commit: unavailable },
    iam,organisations,workspaces,clock,current: (proof,time) => proof.validUntil !== null && time < proof.validUntil,
    generationCurrent: () => true,ids,audit,profiles: {
      findProfile: unavailable,findProfileVersion: unavailable,profileRevision: unavailable,selection: unavailable
    }
  });
  const { registrations,adapters } = lambdaExecutables({ configuration: unavailable,metrics: unavailable,logs: unavailable });
  const { profile,version } = controlledLambdaProfile(plan,actor,clock);
  const catalog = { readTool: (ref: { id: string; version: number }) =>
    source.definitions.find(tool => tool.id === ref.id && tool.version === ref.version) ?? null,toolAccessRevision: () => 1 };
  const gateway = new ProtectedToolGateway({
    governance,iam,organisations,workspaces,clock,scheduler,audit,catalog,proofCurrent: (proof,now) => proof.validUntil !== null && now < proof.validUntil,
    permitsWriteObservation: () => false,approvalPreview: unavailable,approvals: unavailable,execution: unavailable,
    policies: { prepare: context => time => evaluateToolPolicies(context,source.toolPolicies,source.lastPolicyEpoch,time) },
    memberships: { findByWorkspaceAndUser: async (ws,id) => ws === workspaceId && id === principalId ? source.membership : null,
      listByWorkspace: async ws => ws === workspaceId ? [source.membership] : [] },
    connectors: {
      findConnector: async (ws,id) => ws === workspaceId && id === plan.connectorId && (await resources(id)).length ?
        { id,provider: "aws",status: "active",ownership: { type: "organisation",organisationId } } : null,
      listConnectorResources: resources,listSharedResources: async (ws,id) => ws === workspaceId ? resources(id) : [],
      syntheticConnection: () => false,revision: () => 1
    },
    results: { claim: unavailable,put: unavailable,get: unavailable,depend: unavailable,current: unavailable },
    registry: new ToolRegistry(registrations,adapters,modelFixtureSchemas),
    codecs: { definition: ToolDefinitionDto,args: ToolArgumentsDto,bounded: CheckpointJsonDto }
  });
  const model: ModelGateway = { invoke(request,controls) {
    const { assignment } = demoModelScenario(request.modelCallId === "turn-1" ? "single-tool" : "structured",request.executionId,request.modelCallId);
    return createScriptedModelGateway({ clock,scheduler,catalog: {
      findTool: async ref => catalog.readTool(ref),findModelCapabilities: async (provider,id) =>
        investigationSeed().models.find(m => m.providerId === provider && m.modelId === id)?.capabilities ?? null
    },assignments: [{ ...assignment,identity: { ...assignment.identity,organisationId,workspaceId } }],
    decide: provider => investigationDecision({ modelCallId: provider.identity.modelCallId,messages: provider.messages,tools: provider.tools.map(tool => tool.tool) })
    }).invoke(request,controls);
  } };
  const dispatch = protectedAwsClient(channel,clock,actor);
  const aws: DurableAwsControls = { gateway,checkGraphDisclosure: true,
    effects: (store: ConstructorParameters<typeof MongoExecutionTools>[0],
      fence: ConstructorParameters<typeof MongoExecutionTools>[1],check: ConstructorParameters<typeof MongoExecutionTools>[2]) =>
      new MongoExecutionTools(store,fence,check,selected,undefined,undefined,dispatch,trust,
        async () => {
          if ((await awsChannelHealth(channel,trust.deploymentDigest)).stage !== "enabled") return unavailable();
        }),
    checkDisclosure: (tx,who,execution,now,authority) => currentAwsToolDisclosure(tx,who,execution,selected,now,{
      trust,authority,check: awsToolCheck(false),invocationLimit: version.executionLimits.maxToolInvocations
    })
  };
  return { ...await openDurableExecution(runtime,actor,generation,{ aws,clock,ids,model,ceilings: version.executionLimits,
    providerId: version.modelConfiguration.providerId,modelId: version.modelConfiguration.modelId }),profile };
}
