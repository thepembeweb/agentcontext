import { AuditService, ConnectorGovernance } from "@agentcontext/application";
import { ProtectedToolGateway, ToolRegistry } from "@agentcontext/application/execution";
import { IamPlatform, IamState, type Attribution, type MongoInfrastructure, type MongoCredentialLifecycle } from "@agentcontext/adapters-mongodb";
import { CompositionSnapshotDto, ToolDefinitionDto } from "@agentcontext/contracts/agent-composition";
import { CheckpointJsonDto, ToolArgumentsDto } from "@agentcontext/contracts/execution";
import { evaluateToolPolicies, type VersionedReference } from "@agentcontext/domain";
import type { AuthorisationService, IdGenerator, ModelGateway } from "@agentcontext/ports";
import { openDurableExecution } from "../../api/src/durable-execution";
import { investigationDecision } from "../../api/src/scripted-investigation";
import { investigationSeed } from "../../../packages/demo-runtime/src/agent-composition";
import { InMemoryCompositionRepository } from "../../../packages/adapters-mock/src/agent-composition";
import { lambdaExecutables, lambdaLibraryTools } from "../../../packages/demo-runtime/src/lambda-tools";
import { createScriptedModelGateway, demoModelScenario, modelFixtureSchemas } from "../../../packages/demo-runtime/src/model-gateway";
import { clock } from "./fixture";
import type { AwsCredentialActionWorker } from "../src/aws-credentials";

export async function openSdkInvestigation(f: { runtime: MongoInfrastructure; actor: Attribution },worker: AwsCredentialActionWorker,
  selected: Awaited<ReturnType<MongoCredentialLifecycle["active"]>>,resourceId: string,region: string,ids: IdGenerator,
  testClock = clock,capabilities?: readonly string[]) {
  const { actor,runtime } = f,{ organisationId,workspaceId,principalId } = actor;
  const connectorId = selected.credential.connectorId, seed = investigationSeed();
  const base = seed.versions.find(version => version.id === "agent-lambda-investigator-v2")!;
  const ceilings = { ...base.executionLimits,maxDurationMs: 120_000 };
  const profile = { ...seed.profiles.find(profile => profile.id === base.agentProfileId)!,organisationId,workspaceId,currentVersionId: base.id };
  const timestamp = testClock.now().toISOString();
  const tools = lambdaLibraryTools(principalId,timestamp).filter(tool =>
    !capabilities || capabilities.includes(tool.connectorRequirement!.capabilities[0]!))
    .map(tool => capabilities ? { ...tool,timeoutMs: 30_000 } : tool);
  const catalog = new InMemoryCompositionRepository(seed);
  const version = { ...base,skills: [],knowledgeScopes: [],policyReferences: [],executionLimits: ceilings,
    tools: tools.map(({ id,version }) => ({ tool: { id,version },connectorId })),connectorBindings: [{
      connectorId,mode: "managed" as const,regions: [region],resourceIds: [resourceId],
      requiredCapabilities: tools.map(tool => tool.connectorRequirement!.capabilities[0]!)
    }] };
  const { workspace,organisation,membership } = await runtime.transaction("sdk-investigation-fixture",async tx => {
    const state = new IamState(tx,organisationId), scope = { organisationId,workspaceId,schemaVersion: 1 };
    await state.insert("profile_bindings",{ ...scope,id: profile.id,revision: 1,value: profile });
    await state.insert("profile_versions",{ ...scope,value: version });
    await state.insert("exec_definitions",{ ...scope,kind: "archetype",value: await catalog.findArchetype(version.archetype) });
    for (const value of tools) await state.insert("exec_definitions",{ ...scope,kind: "tool",value });
    return { workspace: await state.workspace(workspaceId),organisation: await state.organisation(),
      membership: await new IamPlatform(state).memberships.findByWorkspaceAndUser(workspaceId,principalId) };
  });
  if (!workspace || !organisation || !membership) throw Error("missing fixture authority");
  const refuse = (): never => { throw Error("unexpected fixture path"); };
  const proof = { decision: { allowed: true,reasonCode: "fixture-role",policyVersion: "fixture" },revision: 1,
    evaluatedAt: clock.now().getTime(),validUntil: selected.validUntil };
  // The fixture projects the already-enrolled connector for the gateway. The durable runtime and
  // credential worker both re-evaluate the authenticated actor and current persisted authority.
  const iam: AuthorisationService = {
    evaluate: async () => proof.decision, evaluateWithValidity: async () => proof, evaluateResources: refuse,
    require: async () => 1, requireForWrite: async () => proof, requireResourceScope: refuse
  };
  const audit = new AuditService({ append: async () => {},listByOrganisation: async () => [] },testClock,ids);
  const organisations = { findById: async () => organisation };
  const workspaces = { findById: async () => workspace,listByOrganisation: async () => [workspace] };
  const governance = new ConnectorGovernance({
    directory: { credential: async () => selected.credential,grants: () => selected.grants,revision: () => 1,
      stamp: () => 1,revoked: () => false,commit: refuse },
    iam,organisations,workspaces,profiles: { findProfile: refuse,findProfileVersion: refuse,
      profileRevision: refuse,selection: refuse },clock: testClock,current: () => true,generationCurrent: () => true,ids,audit
  });
  const connector = { id: connectorId,provider: "aws",status: "active",ownership: { type: "organisation",organisationId } } as const;
  const resources = [{ connectorId,providerResourceId: resourceId,regions: [region],inventoryRevision: 1,
    capabilities: version.connectorBindings[0]!.requiredCapabilities }];
  const { registrations,adapters } = lambdaExecutables({ configuration: refuse,metrics: refuse,logs: refuse });
  const findTool = (ref: VersionedReference) => tools.find(tool => tool.id === ref.id && tool.version === ref.version) ?? null;
  const scheduler = { schedule: () => () => {} };
  const gateway = new ProtectedToolGateway({ clock: testClock,scheduler,audit,governance,iam,organisations,workspaces,
    proofCurrent: () => true,permitsWriteObservation: () => false,execution: refuse,approvals: refuse,approvalPreview: refuse,
    catalog: { readTool: findTool,toolAccessRevision: () => 1 },
    memberships: { findByWorkspaceAndUser: async () => membership,listByWorkspace: async () => [membership] },
    connectors: { findConnector: async () => connector,
      syntheticConnection: () => false,revision: () => 1,
      listConnectorResources: async () => resources,listSharedResources: async () => resources },
    policies: { prepare: context => time => evaluateToolPolicies(context,[],0,time) },
    results: { claim: refuse,put: refuse,get: refuse,depend: refuse,current: refuse },
    registry: new ToolRegistry(registrations,adapters,modelFixtureSchemas),
    codecs: { definition: ToolDefinitionDto,args: ToolArgumentsDto,bounded: CheckpointJsonDto } });
  const model: ModelGateway = { invoke(request, controls) {
    const { assignment } = demoModelScenario(request.modelCallId === "turn-1" ? "single-tool" : "structured",request.executionId,request.modelCallId);
    return createScriptedModelGateway({ clock: testClock,scheduler,catalog,
      decide: provider => investigationDecision({ modelCallId: provider.identity.modelCallId,messages: provider.messages,
        tools: provider.tools.map(tool => tool.tool) }),
      assignments: [{ ...assignment,identity: { ...assignment.identity,organisationId,workspaceId } }]
    }).invoke(request,controls);
  } };
  const aws = { gateway,effects: worker.toolEffects.bind(worker),checkDisclosure: worker.currentToolDisclosure.bind(worker) };
  const dependencies = { clock: testClock,ids,model,ceilings,aws,
    providerId: version.modelConfiguration.providerId,modelId: version.modelConfiguration.modelId };
  const host = await openDurableExecution(runtime,actor,1,dependencies);
  const { id,version: ordinal,createdBy: _creator,createdAt: _created,sourceTemplate: _template,...fields } = version;
  const snapshot = CompositionSnapshotDto.parse({ ...fields,schemaVersion: 1,organisationId,workspaceId,
    agentProfileVersionId: id,agentProfileVersion: ordinal,graph: (await catalog.findArchetype(version.archetype))?.graph });
  return { host,profile,aws,catalog,dependencies,snapshot };
}
