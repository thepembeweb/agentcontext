import { AuditService,PlatformConflictError,PlatformInvalidInputError } from "@agentcontext/application";
import { IamState,MongoAuditEvents,PersistenceError,fingerprint,type Attribution,type MongoInfrastructure } from "@agentcontext/adapters-mongodb";
import { apiContract,TemplateConfigurationDto,TemplatePublicationDto } from "@agentcontext/contracts";
import { AgentCompositionDto,AgentProfileDto,AgentProfileVersionDto } from "@agentcontext/contracts/agent-composition";
import { githubReadLimits } from "@agentcontext/contracts/github-reads";
import { compositionSeed } from "@agentcontext/demo-runtime/agent-composition";
import { githubRepositoryTemplate } from "@agentcontext/demo-runtime/management-catalog";
import { groupLimits,type Permission } from "@agentcontext/domain";
import type { Clock,IdGenerator } from "@agentcontext/ports";
import type { Operation,TransportRequest } from "@agentcontext/transport";
import { fenceCurrentPermission,fenceWorkspacePermission,type ScopedRequirement } from "./current-iam";
import type { GitHubAgentOptions } from "./github-acceptance-graph";
import { githubToolRegistrations } from "./github-tools";

const template = githubRepositoryTemplate;
const templateRef = { id: template.id,version: template.version };
const archetype = compositionSeed.archetypes.find(item => item.id === template.archetype.id && item.version === template.archetype.version)!;
const missing = (): never => { throw new PersistenceError("not_found"); };
const allowed = new Set<Operation>(["listAgentTemplates","getAgentTemplateVersion","validateAgentTemplate","publishAgentProfile",
  "getAgentCatalog","resourceLibrary","getProfileConfiguration","listAgents","getAgent"]);
export const githubProfileOperation = (operation: Operation) => allowed.has(operation);
const readiness = (ready: boolean) => ({ compositionState: "valid" as const,compositionValid: true,
  runtimeAvailable: true,connectorReady: ready,principalEligible: ready,issues: [] });
const readyMode = "controlled-graph" as const;

export function controlledGitHubProfiles(runtime: MongoInfrastructure,actor: Attribution,generation: number,sessionToken: string,
  options: GitHubAgentOptions,clock: Clock,ids: IdGenerator) {
  const { organisationId,workspaceId,principalId } = actor;
  const audit = new AuditService(new MongoAuditEvents(runtime),clock,ids);
  const scoped = { organisationId,workspaceId,schemaVersion: 1 as const };
  const definitions = githubToolRegistrations({ createdAt: clock.now().toISOString(),createdBy: principalId },async () => missing())
    .map(registration => registration.definition);
  function permission(action: Permission,scope?: ScopedRequirement["scope"],requirements: readonly ScopedRequirement[] = []) {
    return runtime.transaction("github-profile-permission",async tx => {
      if (scope) await fenceCurrentPermission(tx,actor,action,async () => ({ scope,value: null }),clock,requirements);
      else await fenceWorkspacePermission(tx,actor,action,clock,requirements);
    });
  }
  const agentScope = (id: string) => ({ resource: { type: "agent" as const,id,workspaceId } });
  const connectorScope = (id: string) => ({ resource: { type: "connector" as const,id,workspaceId } });
  const requirements = (id: string): ScopedRequirement[] => [
    { action: "connector:read",scope: connectorScope(id) },
    ...definitions.flatMap(tool => {
      const scope = { resource: { type: "tool" as const,id: tool.id,workspaceId } };
      return [{ action: "tool:read" as const,scope },{ action: "tool:execute" as const,scope }];
    })
  ];
  async function inventory(connectorId: string) {
    await permission("connector:read",connectorScope(connectorId));
    const observed = await options.channel.inventory({ sessionToken },{ workspaceId,connectorId },
      { deadline: clock.now().getTime()+githubReadLimits.actionMs }).catch(missing);
    const repositories = observed.repositories.filter(id => options.repositories.includes(id));
    return { ...observed,repositories };
  }
  async function choices() {
    await permission("workspace:read");
    const activations = await runtime.transaction("github-profile-connectors",async tx =>
      new IamState(tx,organisationId).bounded("connector_activations",{ workspaceId,status: "active",githubEnrollment: { $exists: true } },128));
    const entries = [];
    for (const row of activations) {
      const observed = await inventory(row.id).catch(error => {
        if (error instanceof PersistenceError && error.code === "not_found") return null;
        throw error;
      });
      if (!observed) continue;
      for (const repositoryId of observed.repositories) entries.push({
        member: { connectorId: row.id,providerResourceId: String(repositoryId),provider: "github" as const,kind: "repository" as const,region: null },
        name: "Repository "+repositoryId,connectorName: "GitHub "+(observed.mode === "managed" ? "Managed App" : "Independent PAT"),
        capabilities: ["read"]
      });
    }
    return entries.slice(0,groupLimits.choices);
  }
  async function describe() {
    const resources = await choices();
    const configurable = await permission("agent:create").then(() => true,() => false);
    return { ...templateRef,name: template.name,description: "Inspect the structure and README of an approved GitHub repository.",
      kind: "repository" as const,archetype: template.archetype,executionMode: readyMode,configurable: configurable && resources.length > 0,
      supported: true,missing: resources.length ? [] : ["github-resource" as const] };
  }
  async function resolve(raw: unknown,profileId?: string) {
    const parsed = TemplateConfigurationDto.safeParse(raw);
    if (!parsed.success) throw new PlatformInvalidInputError("Invalid repository configuration");
    const { template: selected,generation: current,inputs,optionalTools,optionalSkills } = parsed.data;
    const { connectorId,repositoryIds,name,description,maxOutputTokens } = inputs;
    const limit = template.inputs.find(field => field.key === "maxOutputTokens");
    if (selected.id !== template.id || selected.version !== template.version || current !== generation ||
        optionalTools.length || optionalSkills.length || !name || !connectorId || repositoryIds?.length !== 1 ||
        Object.keys(inputs).some(key => !template.inputs.some(field => field.key === key)) ||
        limit?.type !== "integer" || (maxOutputTokens ?? 1) > limit.maximum)
      throw new PlatformInvalidInputError("Invalid repository configuration");
    await permission(profileId ? "agent:update" : "agent:create",profileId ? agentScope(profileId) : undefined,requirements(connectorId));
    const selectedRepository = Number(repositoryIds[0]),observed = await inventory(connectorId);
    if (String(selectedRepository) !== repositoryIds[0] || !observed.repositories.includes(selectedRepository)) return missing();
    return { name:name.trim(),description: description ?? "",observed,repositoryId:selectedRepository,
      composition: AgentCompositionDto.parse({ archetype: template.archetype,skills: template.defaultSkills,
        tools: template.requiredTools.map(tool => ({ tool,connectorId })),connectorBindings: [
          { connectorId,mode: observed.mode,resourceIds: repositoryIds,requiredCapabilities: ["read"] }
        ],modelConfiguration: { ...template.modelConfiguration,...(maxOutputTokens && { maxOutputTokens }) },
        policyReferences: [],executionLimits: template.executionLimits,knowledgeScopes: [] }) };
  }
  async function publish(raw: unknown,requestId: string) {
    const parsed = TemplatePublicationDto.safeParse(raw);
    if (!parsed.success) throw new PlatformInvalidInputError("Expected an exact GitHub template selection");
    const p = parsed.data, prior = p.profileId;
    const { composition,name,description,observed,repositoryId } = await resolve(p.fromTemplate,prior ?? undefined);
    const { connectorId } = observed, profileId = prior ?? ids.next("agent"),versionId = ids.next("profile-version");
    const event = audit.createEvent({ organisationId,workspaceId,actorId: principalId,action: prior ? "agent:version" : "agent:create",
      outcome: "success",resourceId: profileId,resourceType: "agent",requestId });
    return runtime.transaction("github-profile-publish",async tx => {
      if (prior) await fenceCurrentPermission(tx,actor,"agent:update",async () =>
        ({ scope: agentScope(prior),value: null }),clock,requirements(connectorId));
      else await fenceWorkspacePermission(tx,actor,"agent:create",clock,requirements(connectorId));
      const state = new IamState(tx,organisationId), existing = await state.one("profile_bindings",{ workspaceId,id: profileId });
      const mode = await state.one("workspace_modes",{ workspaceId,status: "active",generation,mode: observed.mode });
      const activation = await state.one("connector_activations",{ workspaceId,id: connectorId,status: "active",mode: observed.mode,
        originId: observed.originId,githubEnrollment: { $exists: true } });
      const material = activation && await state.one("connector_credentials",{
        "binding.connectorId": connectorId,"binding.provider": "github","binding.originId": activation.originId,
        "binding.workspaceId": observed.mode === "managed" ? null : workspaceId,revision: observed.credentialRevision,revokedAt: null,activeVersion: { $ne: null }
      });
      const share = observed.mode === "managed" && await state.one("connector_shares",{ workspaceId,connectorId,status: "active" });
      if (!mode || !activation || !material || !activation.resources.some(resource =>
        resource.member.provider === "github" && resource.member.providerResourceId === String(repositoryId) && resource.capabilities.includes("read")) ||
        (observed.mode === "managed" && (!share || !share.githubRepositoryIds?.includes(repositoryId))) ||
        clock.now().getTime() >= observed.validUntil) return missing();
      const previousVersion = existing && await state.one("profile_versions",{ workspaceId,"value.agentProfileId": profileId,
        "value.id": existing.value.currentVersionId });
      if ((existing?.revision ?? 0) !== p.expectedRevision || (existing?.value.currentVersionId ?? null) !== p.expectedVersionId ||
          (!!existing !== !!prior) || (existing && previousVersion?.value.sourceTemplate?.id !== template.id))
        throw new PlatformConflictError("Profile changed. Refresh and review the selected version.");
      const now = event.timestamp;
      const profile = AgentProfileDto.parse({ organisationId,workspaceId,id: profileId,name,description,currentVersionId: versionId,
        createdBy: existing?.value.createdBy ?? principalId,createdAt: existing?.value.createdAt ?? now,updatedAt: now,
        status: existing?.value.status === "disabled" ? "disabled" : "active" });
      const version = AgentProfileVersionDto.parse({ ...composition,sourceTemplate: templateRef,id: versionId,agentProfileId: profileId,
        version: (previousVersion?.value.version ?? 0)+1,createdAt: now,createdBy: principalId });
      const templates = [{ kind:"archetype" as const,value:archetype },...definitions.map(value => ({ kind:"tool" as const,value }))];
      for (const item of templates) {
        const row = await state.one("exec_definitions",{ workspaceId,kind: item.kind,"value.id": item.value.id,"value.version": item.value.version });
        if (!row) await state.insert("exec_definitions",{ ...scoped,...item });
        else {
          const { createdBy: _actor,createdAt: _time,...actual } = row.value as typeof item.value;
          const { createdBy: _expectedActor,createdAt: _expectedTime,...expected } = item.value;
          if (fingerprint(actual) !== fingerprint(expected)) return missing();
        }
      }
      await state.insert("profile_versions",{ ...scoped,value: version });
      if (!existing) await state.insert("profile_bindings",{ ...scoped,id: profile.id,value: profile,revision: 1 });
      else {
        const changed = await tx.collection("profile_bindings").replaceOne({ organisationId,workspaceId,id: profile.id,revision: existing.revision },
          { ...scoped,id: profile.id,value: profile,revision: existing.revision+1 });
        if (!changed.modifiedCount) throw new PersistenceError("conflict");
      }
      await state.insert("audit_events",{ ...event,schemaVersion: 1 });
      return profile;
    });
  }
  const profileSummary = (profile: { id: string; name: string; status: "draft" | "active" | "disabled" }) =>
    ({ id: profile.id,workspaceId,name: profile.name,status: profile.status,archetype: archetype.category });
  async function list() {
    await permission("workspace:read");
    const rows = await runtime.transaction("github-profiles-list",tx =>
      new IamState(tx,organisationId).bounded("profile_bindings",{ workspaceId },128));
    const visible = [];
    for (const row of rows) {
      if (await permission("agent:read",agentScope(row.id)).then(() => true,() => false)) visible.push(profileSummary(row.value));
    }
    return visible;
  }
  async function detail(id: string) {
    await permission("agent:read",agentScope(id));
    const selected = await runtime.transaction("github-profile-detail",async tx => {
      const state = new IamState(tx,organisationId), row = await state.one("profile_bindings",{ workspaceId,id });
      const history = await state.bounded("profile_versions",{ workspaceId,"value.agentProfileId": id },128);
      if (!row) return missing();
      return { row,history };
    });
    const canEdit = await permission("agent:update",agentScope(id)).then(() => true,() => false);
    const versions = [];
    let ready = false;
    for (const { value } of selected.history) {
      const { sourceTemplate,...configuration } = value;
      const current = value.connectorBindings[0];
      const visible = !!current && await inventory(current.connectorId).then(row =>
        row.repositories.includes(Number(current.resourceIds[0])),() => false);
      if (value.id === selected.row.value.currentVersionId && visible && current) {
        ready = selected.row.value.status === "active" &&
          await permission("agent:execute",agentScope(id),requirements(current.connectorId)).then(() => true,() => false);
      }
      versions.push({ id:value.id,version:value.version,createdBy:value.createdBy,createdAt:value.createdAt,
        ...(sourceTemplate && (visible || canEdit) && { sourceTemplate }),configuration: visible ? configuration : null });
    }
    return { profile:selected.row.value,archetype: archetype.category,revision:selected.row.revision,canEdit,
      canSelectPrivate:false,privateSelection:null,selectionRevision:0,versions,
      readiness:readiness(ready),effectiveReadiness:{ ready,selectionStatus:"none" as const,issue:null } };
  }
  return async (operation: Operation,request: TransportRequest) => {
    const raw = (): unknown => JSON.parse(request.body ?? "null");
    const data = <T>(value: T) => ({ status: 200,body: { data: value } });
    switch (operation) {
      case "listAgentTemplates": return data({ generation,versions: [await describe()] });
      case "getAgentTemplateVersion": {
        const p = apiContract.getAgentTemplateVersion.pathParams.parse(request.params);
        if (p.templateId !== template.id || Number(p.version) !== template.version) return missing();
        const { modelConfiguration,executionLimits } = template;
        return data({ ...await describe(),generation,schemaVersion:template.schemaVersion,graph:archetype.graph,
          defaults:{ modelConfiguration,executionLimits,policyReferences:[] },inputs:template.inputs,
          requiredTools:template.requiredTools,optionalTools:template.optionalTools,requiredSkills:template.defaultSkills,optionalSkills:template.optionalSkills });
      }
      case "getAgentCatalog":
        await permission("workspace:read");
        return data({ archetypes:[{ definition:archetype,template:null }],skills:[],
          tools:definitions.map(definition => ({ definition,registered:true,canExecute:true })),models:compositionSeed.models,
          mayCreate:await permission("agent:create").then(() => true,() => false),mayEditSkills:false,mayEditOrganisationSkills:false });
      case "resourceLibrary": return data({ generation,canManage:false,groups:[],choices:await choices() });
      case "validateAgentTemplate": {
        const { composition,name,description } = await resolve(raw());
        return data({ template:templateRef,generation,profile:{ composition,name,description },scout:null,readiness:readiness(true) });
      }
      case "publishAgentProfile": return data(await publish(raw(),request.requestId));
      case "getProfileConfiguration": return data(await detail(apiContract.getProfileConfiguration.pathParams.parse(request.params).agentId));
      case "listAgents": return data(await list());
      case "getAgent": return data(profileSummary((await detail(apiContract.getAgent.pathParams.parse(request.params).agentId)).profile));
      default: return missing();
    }
  };
}
