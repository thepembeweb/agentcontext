import type {
  AgentComposition,
  AgentProfile,
  AgentProfileVersion,
  AgentTemplate,
  ArchetypeDefinition,
  KnowledgeScope,
  KnowledgeDocument,
  ManagementChange,
  ProfileProposal,
  SkillDefinition,
  SkillProposal,
  ToolDefinition,
  VersionedReference
} from "@agentcontext/domain";
import type {
  AuthorisationRequest,
  AuthorisationService,
  AuthorisationWriteProof,
  Clock,
  IdGenerator,
  ManagementRepository,
  WorkspaceDirectory
} from "@agentcontext/ports";
import type { AgentService } from "./index";
import { CompositionValidator, InvalidCompositionError, type CompositionIssue } from "./agent-composition";
import type { AuditAction, AuditService } from "./audit";
import type { AwsConnectorService } from "./aws-connectors";
import type { KnowledgeService } from "./knowledge";
import { PlatformConflictError, PlatformInvalidInputError, PlatformNotFoundError, type RequestActor } from "./workspaces";
import type { ExecutionDecoder } from "./execution-service";

import { compatibleMonitoringPolicy, lambdaScoutGraph, lambdaScoutProfile, lambdaSignal, showcaseGraphs, type TemplateConfiguration, type TemplateRegistry, type TemplatePublication, type TemplateVersion } from "@agentcontext/domain";
import type { TriggerAuthority } from "./trigger-authority";
import { firstTriggerDue } from "./triggers";

import { SkillAuthoringService, type AuthoringModel } from "./skill-authoring";

interface Dependencies {
  authoringModel: AuthoringModel;
  templates: TemplateRegistry;
  generation: number;
  nativeGraph: boolean;
  triggerClock: Clock;
  triggerAuthority: TriggerAuthority;
  templateInput: ExecutionDecoder<TemplateConfiguration>;
  templatePublication: ExecutionDecoder<TemplatePublication>;
  agents: AgentService;
  repo: ManagementRepository;
  iam: AuthorisationService;
  validator: CompositionValidator;
  knowledge: KnowledgeService;
  governance: import("./connector-governance").ConnectorGovernance;
  aws: AwsConnectorService;
  githubRepositories?: import("./sources").SourceService["listGitHubRepositories"];
  jiraProjects?(ws: string, connector: string): Promise<readonly string[]>;
  workspaces: WorkspaceDirectory;
  audit: AuditService;
  clock: Clock;
  ids: IdGenerator;
  stamp(): string;
  current(proof: AuthorisationWriteProof): boolean;
  generationCurrent(): boolean;
  scopeCurrent(scope: KnowledgeScope, name: string): boolean;
  documentGuard(document: KnowledgeDocument): (() => boolean) | null;
  supports(tool: ToolDefinition): boolean;
  template(def: ArchetypeDefinition): AgentTemplate | null;
  proposal: ExecutionDecoder<ProfileProposal>;
  skill: ExecutionDecoder<SkillProposal>;
}
const conflict = () => new PlatformConflictError("Configuration or access changed. Refresh and review your selections.");
const unavailable = () => new PlatformNotFoundError("Configuration unavailable");
const same = (a: VersionedReference, b: VersionedReference) => a.id === b.id && a.version === b.version;
const sameReferences = (actual: readonly VersionedReference[], expected: readonly VersionedReference[]) =>
  actual.length === expected.length && expected.every(ref => actual.some(row => same(ref, row)));
const resource = (
  workspaceId: string,
  type: "skill" | "tool" | "agent" | "connector" | "knowledge-collection",
  id: string
) => ({
  workspaceId,
  type,
  id
});
function parse<T>(codec: ExecutionDecoder<T>, value: unknown) {
  const result = codec.safeParse(value);
  if (!result.success) throw new PlatformInvalidInputError("Invalid management request");
  return result.data;
}
function compositionOf(v: AgentProfileVersion): AgentComposition {
  const { id: _id, version: _version, agentProfileId: _profile, createdAt: _at, createdBy: _by, sourceTemplate: _template, ...composition } = v;
  return composition;
}

/** Keep every decision and deadline until the final synchronous repository commit or disclosure. */
class Access {
  readonly proofs: AuthorisationWriteProof[] = [];
  readonly scopes: { scope: KnowledgeScope; name: string }[] = [];
  readonly documentGuards: (() => boolean)[] = [];
  private readonly stamp: string;
  constructor(
    readonly actor: RequestActor,
    readonly ws: string,
    private readonly d: Dependencies
  ) {
    this.stamp = d.stamp();
  }
  async allow(
    action: AuthorisationRequest["action"],
    target?: AuthorisationRequest["resource"],
    ws: string | null = this.ws
  ) {
    const checked = await this.d.iam.evaluateWithValidity({
      ...this.actor,
      action,
      ...(ws && { workspaceId: ws }),
      ...(target && { resource: target })
    });
    this.proofs.push(checked);
    return checked.decision.allowed;
  }
  async require(
    action: AuthorisationRequest["action"],
    target?: AuthorisationRequest["resource"],
    ws: string | null = this.ws
  ) {
    this.proofs.push(
      await this.d.iam.requireForWrite({
        ...this.actor,
        action,
        ...(ws && { workspaceId: ws }),
        ...(target && { resource: target })
      })
    );
  }
  current = () =>
    this.d.generationCurrent() &&
    this.stamp === this.d.stamp() &&
    this.proofs.every((p) => this.d.current(p)) &&
    this.scopes.every(({ scope, name }) => this.d.scopeCurrent(scope, name)) &&
    this.documentGuards.every((current) => current());
  check() {
    if (!this.current()) throw conflict();
  }
}
export class AgentManagementService {
  readonly authoring: SkillAuthoringService;
  constructor(private readonly d: Dependencies) {
    this.authoring = new SkillAuthoringService({
      clock: d.clock, ids: d.ids, generation: d.generation, model: d.authoringModel, proposal: d.skill,
      context: (actor, ws, target, candidate) => this.authoringContext(actor, ws, target, candidate),
      validate: (snapshot, definition, actor) => d.validator.validatePersonalDraft(snapshot, definition, actor),
      publish: (actor, ws, draft, current, id, attempt) => this.saveSkill(actor, ws, draft, current, id, attempt),
      reconcile: async (actor, ws, candidate, attempt) => {
        const stored = await d.repo.findSkill(candidate);
        if (!stored) return "unpublished";
        if (stored.scope.type !== "user" || !this.visibleSkill({ actor, ws }, stored)) return "unconfirmed";
        const event = await d.audit.skillVersionEvent(actor.organisationId, ws, actor.principalId, candidate);
        if (!event) return "unconfirmed";
        return attempt && event.metadata.correlationId === attempt ? "published" : "superseded";
      }
    });
  }

  private async authoringContext(actor: RequestActor, ws: string, target: import("./skill-authoring").AuthoringTarget, candidate: string) {
    const a = await this.access(actor, ws);
    await a.require("agent:read", resource(ws,"agent",target.profileId));
    await a.require("skill:update", resource(ws,"skill",candidate));
    await a.require("skill:read", resource(ws,"skill",candidate));
    const profile = await this.d.repo.findProfile(ws,target.profileId);
    if (!profile || profile.organisationId !== actor.organisationId || profile.status !== "active") throw unavailable();
    if (target.generation !== this.d.generation || profile.currentVersionId !== target.versionId) throw conflict();
    const snapshot = await this.d.validator.pin(profile.id,ws,actor,target.versionId);
    const kind = snapshot.graph.version !== 2 ? null : snapshot.graph.id === showcaseGraphs.investigation.id ? "investigation" as const :
      snapshot.graph.id === showcaseGraphs.knowledge.id ? "knowledge" as const : null;
    if (!kind || !snapshot.modelConfiguration.outputSchema) throw new PlatformInvalidInputError("Assisted authoring is unavailable for this agent.");
    for (const skill of snapshot.skills) await a.require("skill:read", resource(ws,"skill",skill.id));
    const tools = [];
    for (const { tool } of snapshot.tools) {
      await a.require("tool:read", resource(ws,"tool",tool.id));
      const definition = await this.d.repo.findTool(tool);
      if (!definition || definition.sideEffect !== "read-only" || !this.d.supports(definition)) throw unavailable();
      tools.push(tool);
    }
    const base = target.base && await this.d.repo.findSkill(target.base);
    if (target.base && (!base || !this.visibleSkill(a,base) || base.scope.type !== "user")) throw unavailable();
    a.check();
    return { kind, profileName:profile.name, snapshot, tools, base, outputSchema: snapshot.modelConfiguration.outputSchema, current: a.current };
  }
  private async access(actor: RequestActor, ws: string) {
    const a = new Access(actor, ws, this.d);
    await this.d.iam.requireResourceScope({ ...actor, workspaceId: ws, action: "agent:read" });
    const w = await this.d.workspaces.findById(ws);
    if (!w || w.type !== "agent" || w.status !== "active" || w.organisationId !== actor.organisationId) throw unavailable();
    a.check();
    return a;
  }
  private visibleSkill(a: Pick<Access, "actor" | "ws">, skill: SkillDefinition) {
    const s = skill.scope;
    return (
      s.organisationId === a.actor.organisationId &&
      (s.type === "organisation" || s.workspaceId === a.ws) &&
      (s.type !== "user" || s.ownerId === a.actor.principalId)
    );
  }
  private async definitions(a: Access) {
    const catalog = this.d.repo.catalog();
    const tools: { definition: ToolDefinition; registered: boolean; canExecute: boolean }[] = [];
    for (const definition of catalog.tools) {
      const target = resource(a.ws, "tool", definition.id);
      if (await a.allow("tool:read", target))
        tools.push({
          definition,
          registered: this.d.supports(definition),
          canExecute: await a.allow("tool:execute", target)
        });
    }
    const skills: { definition: SkillDefinition; canEdit: boolean }[] = [];
    const mayEditOrganisationSkills = await a.allow("organisation:skill:manage", undefined, null);
    for (const definition of catalog.skills) {
      const target = resource(a.ws, "skill", definition.id);
      if (
        this.visibleSkill(a, definition) &&
        (await a.allow("skill:read", target)) &&
        definition.tools.every((t) => tools.some((row) => same(row.definition, t)))
      )
        skills.push({
          definition,
          canEdit:
            (await a.allow("skill:update", target)) && (definition.scope.type !== "organisation" || mayEditOrganisationSkills)
        });
    }
    const archetypes = catalog.archetypes.map((definition) => {
      const template = this.d.template(definition);
      if (!template || !template.requiredTools.every((t) => tools.some((row) => same(row.definition, t) && row.registered)))
        return { definition, template: null };
      return {
        definition,
        template: {
          ...template,
          optionalTools: template.optionalTools.filter((t) => tools.some((row) => same(row.definition, t) && row.registered)),
          defaultSkills: template.defaultSkills.filter((s) => skills.some((row) => same(row.definition, s)))
        }
      };
    });
    return {
      tools,
      skills,
      archetypes,
      models: catalog.models,
      mayEditOrganisationSkills,
      mayCreate: await a.allow("agent:create"),
      mayEditSkills: await a.allow("skill:update")
    };
  }
  async catalog(actor: RequestActor, ws: string) {
    return (await this.catalogRead(actor, ws)).data;
  }
  async catalogRead(actor: RequestActor, ws: string) {
    const a = await this.access(actor, ws),
      result = await this.definitions(a);
    a.check();
    return { data: result, current: a.current };
  }
  private async knowledgeOptions(a: Access, selected?: readonly KnowledgeScope[]) {
    const options: { scope: KnowledgeScope; label: string; searchable: boolean | null }[] = [];
    for (const w of await this.d.workspaces.listByOrganisation(a.actor.organisationId)) {
      const requested = selected?.filter((s) => s.workspaceId === w.id);
      if (requested?.length === 0) continue;
      if (w.type !== "knowledge" || w.status !== "active" || !(await a.allow("knowledge:read", undefined, w.id))) continue;
      a.scopes.push({ scope: { type: "workspace", workspaceId: w.id }, name: w.name });
      options.push({ scope: { type: "workspace", workspaceId: w.id }, label: w.name, searchable: null });
      for (const c of await this.d.knowledge.listCollections(a.actor, w.id)) {
        if (requested && !requested.some((s) => s.type === "collection" && s.collectionId === c.id)) continue;
        if (c.status === "archived" || !(await a.allow("knowledge:read", resource(w.id, "knowledge-collection", c.id), w.id)))
          continue;
        a.scopes.push({ scope: { type: "collection", workspaceId: w.id, collectionId: c.id }, name: c.name });
        options.push({
          scope: { type: "collection", workspaceId: w.id, collectionId: c.id },
          label: w.name + " / " + c.name,
          searchable: null
        });
      }
      if (requested && !requested.some((s) => s.type === "document")) continue;
      const snapshot = await this.d.knowledge.retrievalSnapshot(a.actor, w.id);
      for (const doc of snapshot.documents) {
        if (requested && !requested.some((s) => s.type === "document" && s.documentId === doc.id)) continue;
        const current = this.d.documentGuard(doc);
        if (!current) continue;
        // Capture mutable provenance before reauthorising the exact chain, including the original ingestion scope.
        a.proofs.push(await this.d.knowledge.citationReadProof(a.actor, w.id, doc.id));
        a.documentGuards.push(current);
        options.push({
          scope: { type: "document", workspaceId: w.id, documentId: doc.id },
          label: w.name + " / " + doc.title,
          searchable: !!doc.searchableRevisionId
        });
      }
    }
    return options;
  }
  async bindings(actor: RequestActor, ws: string) {
    return (await this.bindingRead(actor, ws)).data;
  }
  async bindingRead(actor: RequestActor, ws: string) {
    const a = await this.access(actor, ws);
    if (
      !(await a.allow("agent:create")) &&
      !(await a.allow("agent:update")) &&
      !(
        await Promise.all(
          (await this.d.agents.list(ws, actor)).map((agent) => a.allow("agent:update", resource(ws, "agent", agent.id)))
        )
      ).some(Boolean)
    )
      throw unavailable();
    const result = await this.knowledgeOptions(a);
    a.check();
    return { data: result, current: a.current };
  }
  private async assess(a: Access, composition: AgentComposition, profileId: string | null, privateAllowed = false) {
    const issues: CompositionIssue[] = [];
    const issue = (path: string, message: string) => issues.push({ code: "incompatible", path: [path], message });
    const catalog = await this.definitions(a);
    const archetype = catalog.archetypes.find((x) => same(x.definition, composition.archetype));
    const runtime = archetype?.template;
    const availableSkills = composition.skills.every((s) =>
      catalog.skills.some((row) => same(row.definition, s) && (privateAllowed || row.definition.scope.type !== "user"))
    );
    const availableTools = composition.tools.every((b) => catalog.tools.some((t) => same(t.definition, b.tool)));
    const options = await this.knowledgeOptions(a, composition.knowledgeScopes);
    const knowledgeVisible = composition.knowledgeScopes.every((s) =>
      options.some(
        (o) =>
          o.scope.type === s.type &&
          o.scope.workspaceId === s.workspaceId &&
          (s.type === "workspace" ||
            (s.type === "document" && o.scope.type === "document" && s.documentId === o.scope.documentId && o.searchable) ||
            (s.type === "collection" && o.scope.type === "collection" && s.collectionId === o.scope.collectionId))
      )
    );
    const connectors = composition.connectorBindings.some(b => b.regions) ? await this.d.aws.discover(a.actor, a.ws) : [];
    const github = composition.connectorBindings.some(b => b.requiredCapabilities.includes("read")) ?
      await this.d.githubRepositories?.(a.actor, a.ws) ?? [] : [];
    const connectorCurrent = await this.d.governance.bindings(a.actor, a.ws, composition.connectorBindings);
    let connectorReady = connectorCurrent();
    if (connectorReady) a.documentGuards.push(connectorCurrent);
    for (const binding of composition.connectorBindings) {
      if (binding.requiredCapabilities.includes("read")) {
        const connector = github.find(c => c.id === binding.connectorId && (c.ownership.type === "workspace" ? "independent" : "managed") === binding.mode);
        if (!connector || binding.regions || binding.requiredCapabilities.length !== 1 || binding.resourceIds.length !== 1 ||
          !connector.resources.some(r => r.providerResourceId === binding.resourceIds[0])) connectorReady = false;
        continue;
      }
      if (binding.requiredCapabilities.includes("jira:issue:create")) {
        const shared = await this.d.jiraProjects?.(a.ws,binding.connectorId) ?? [];
        if (binding.mode !== "managed" || binding.regions || binding.requiredCapabilities.length !== 1 ||
            !binding.resourceIds.every(id => shared.includes(id)) || !await a.allow("connector:read",resource(a.ws,"connector",binding.connectorId))) connectorReady = false;
        continue;
      }
      const connector = connectors.find((c) => c.id === binding.connectorId && c.mode === binding.mode);
      const rows =
        connector?.resources.filter(
          (r) =>
            binding.resourceIds.includes(r.providerResourceId) &&
            binding.regions?.includes(r.region) &&
            binding.requiredCapabilities.every((cap) => r.capabilities.some((c) => c === cap))
        ) ?? [];
      if (
        !(await a.allow("connector:read", resource(a.ws, "connector", binding.connectorId))) ||
        !binding.resourceIds.every((id) => rows.some((r) => r.providerResourceId === id)) ||
        !binding.regions?.every((region) => rows.some((r) => r.region === region))
      )
        connectorReady = false;
    }
    if (!availableTools) issue("tools", "A selected tool is unavailable.");
    if (!availableSkills) issue("skills", "A selected skill is unavailable for this profile.");
    else if (
      composition.skills.some((s) => {
        const skill = catalog.skills.find((row) => same(row.definition, s))!.definition;
        return (
          skill.outputSchema &&
          (!composition.modelConfiguration.outputSchema ||
            !same(skill.outputSchema, composition.modelConfiguration.outputSchema))
        );
      })
    )
      issue("skills", "The selected skill output schema is incompatible with the configured graph.");
    if (!knowledgeVisible) issue("knowledgeScopes", "A selected knowledge scope is unavailable.");
    if (!connectorReady) issue("connectorBindings", "A selected connector resource, region or capability is unavailable.");
    const referencesVisible = availableSkills && availableTools && knowledgeVisible && connectorReady;
    const model = catalog.models.find(
      (m) =>
        m.providerId === composition.modelConfiguration.providerId && m.modelId === composition.modelConfiguration.modelId
    );
    const runtimeAvailable =
      !!model?.capabilities.structuredOutput &&
      model.capabilities.toolCalling === true &&
      !!runtime &&
      runtime.requiredTools.every((t) => composition.tools.some((b) => same(t, b.tool))) &&
      composition.tools.every(
        (b) =>
          [...runtime.requiredTools, ...runtime.optionalTools].some((t) => same(t, b.tool)) &&
          catalog.tools.some((t) => same(t.definition, b.tool) && t.registered)
      ) &&
      composition.modelConfiguration.providerId === runtime.modelConfiguration.providerId &&
      composition.modelConfiguration.modelId === runtime.modelConfiguration.modelId &&
      !!composition.modelConfiguration.outputSchema &&
      !!runtime.modelConfiguration.outputSchema &&
      same(composition.modelConfiguration.outputSchema, runtime.modelConfiguration.outputSchema);
    if (!runtimeAvailable)
      issue("tools", "Select an executable graph, its required registered tools and matching scripted model schema.");
    const count = new Set(composition.knowledgeScopes.map((s) => s.workspaceId)).size;
    if (
      composition.knowledgeScopes.length > 16 ||
      count > 4 ||
      (composition.tools.some((b) => b.tool.id === "search-published" && b.tool.version === 2) &&
        (count !== 1 || composition.knowledgeScopes.some((s) => s.type === "workspace"))) ||
      (composition.knowledgeScopes.length && !composition.tools.some((b) => b.tool.id === "search-published"))
    )
      issue("knowledgeScopes", "Scope selection is incompatible with the selected search version.");
    const structuralIssues: CompositionIssue[] = [];
    if (referencesVisible) {
      try {
        await this.d.validator.validate(composition, a.ws, a.actor);
      } catch (error) {
        if (!(error instanceof InvalidCompositionError)) throw error;
        structuralIssues.push(...error.issues);
      }
    }
    const compositionValid =
      referencesVisible &&
      !structuralIssues.length &&
      !issues.some((i) => i.path[0] === "knowledgeScopes" || i.path[0] === "skills");
    const principalEligible =
      (await a.allow("agent:execute", profileId ? resource(a.ws, "agent", profileId) : undefined)) &&
      composition.tools.every((b) => catalog.tools.some((t) => same(t.definition, b.tool) && t.canExecute)) &&
      referencesVisible;
    return {
      referencesVisible,
      readiness: {
        compositionState: !referencesVisible
          ? ("unverified" as const)
          : compositionValid
            ? ("valid" as const)
            : ("invalid" as const),
        compositionValid,
        runtimeAvailable,
        connectorReady,
        principalEligible,
        issues: [...issues, ...structuralIssues]
      }
    };
  }
  private template(ref: VersionedReference) {
    const version = this.d.templates.exact(ref);
    if (!version) throw unavailable();
    return version;
  }

  private async templateComponents(version: TemplateVersion, catalog: Awaited<ReturnType<AgentManagementService["definitions"]>>) {
    const archetype = catalog.archetypes.find(row => same(row.definition, version.archetype))?.definition;
    const tool = (ref: VersionedReference) => catalog.tools.find(t => same(t.definition, ref) &&
      t.registered && t.definition.status === "active" && t.definition.sideEffect === "read-only");
    // The supported background Scout composition is skill-free.
    const skill = (ref: VersionedReference) => version.kind === "monitoring" ? undefined : catalog.skills.find(s => same(s.definition, ref) &&
      s.definition.status === "active" && s.definition.scope.type !== "user" && this.d.repo.skillAvailable?.(ref) !== false);
    const graph = version.kind === "monitoring" ? lambdaScoutGraph : version.kind === "repository" ?
      { id: "graph-investigator", version: 1 } : showcaseGraphs[version.kind];
    const supported = !!archetype && same(archetype.graph, graph) && archetype.status === "active" && await this.d.repo.hasGraph(archetype.graph) &&
      version.requiredTools.every(tool) && version.defaultSkills.every(ref => {
        const s = skill(ref)?.definition;
        return s && s.tools.every(t => version.requiredTools.some(r => same(r,t))) &&
          (!s.outputSchema || (version.modelConfiguration.outputSchema && same(s.outputSchema, version.modelConfiguration.outputSchema)));
      }) &&
      catalog.models.some(m => m.modelId === version.modelConfiguration.modelId && m.providerId === version.modelConfiguration.providerId);
    return { archetype, tool, skill, supported, mayCreate: catalog.mayCreate };
  }

  private async describe(a: Access, v: TemplateVersion, catalog: Awaited<ReturnType<AgentManagementService["definitions"]>>) {
    const parts = await this.templateComponents(v, catalog);
    const missing: ("components" | "aws-resource" | "github-resource" | "knowledge-scope" | "background-binding")[] = [];
    if (!parts.supported) missing.push("components");
    if (parts.mayCreate && parts.supported) {
      if (v.kind === "repository" && !(await this.d.githubRepositories?.(a.actor, a.ws) ?? []).some(c => c.resources.length))
        missing.push("github-resource");
      if (v.kind === "knowledge" && !(await this.knowledgeOptions(a)).some(o => o.searchable !== false)) missing.push("knowledge-scope");
      if (v.kind === "investigation") {
        const caps = [...new Set(v.requiredTools.flatMap(t => parts.tool(t)?.definition.connectorRequirement?.capabilities ?? []))];
        let eligible = false;
        for (const connector of await this.d.aws.discover(a.actor, a.ws)) {
          const row = connector.resources.find(r => caps.every(cap => r.capabilities.some(c => c === cap)));
          if (!row) continue;
          const current = await this.d.governance.bindings(a.actor, a.ws, [{ connectorId: connector.id, mode: connector.mode,
            requiredCapabilities: caps, regions: [row.region], resourceIds: [row.providerResourceId] }]);
          if (current() && await a.allow("connector:read", resource(a.ws, "connector", connector.id))) {
            a.documentGuards.push(current);
            eligible = true;
            break;
          }
        }
        if (!eligible) missing.push("aws-resource");
      }
      if (v.kind === "monitoring") {
        const options = await this.d.triggerAuthority.options(a.actor, a.ws);
        a.documentGuards.push(options.current);
        if (!options.data.some(b => b.agentProfileId === lambdaScoutProfile)) missing.push("background-binding");
      }
    }
    const executionMode = this.d.nativeGraph ? "simulated-graph" as const :
      v.kind === "monitoring" ? "configuration-only" as const : "browser-replay" as const;
    const summary = { executionMode, id: v.id, version: v.version, name: v.name, description: v.description, kind: v.kind,
      archetype: v.archetype, supported: parts.supported, configurable: parts.mayCreate && !missing.length, missing };
    return { summary, details: { ...summary, generation: this.d.generation, schemaVersion: v.schemaVersion,
      defaults: parts.supported ? { modelConfiguration: v.modelConfiguration, policyReferences: v.policyReferences, executionLimits: v.executionLimits } : null,
      graph: parts.archetype?.graph ?? null, inputs: v.inputs, requiredTools: v.requiredTools.filter(parts.tool),
      optionalTools: v.optionalTools.filter(parts.tool), requiredSkills: v.defaultSkills.filter(parts.skill),
      optionalSkills: v.optionalSkills.filter(parts.skill) } };
  }

  async templates(actor: RequestActor, ws: string, session = () => true) {
    const a = await this.access(actor, ws);
    await a.require("agent:read");
    a.documentGuards.push(session);
    const versions = [], catalog = await this.definitions(a);
    for (const version of this.d.templates.list()) versions.push((await this.describe(a, version, catalog)).summary);
    a.check();
    return { data: { generation: this.d.generation, versions }, current: a.current };
  }

  async templateVersion(actor: RequestActor, ws: string, ref: VersionedReference, session = () => true) {
    const a = await this.access(actor, ws);
    await a.require("agent:read");
    a.documentGuards.push(session);
    const { details } = await this.describe(a, this.template(ref), await this.definitions(a));
    a.check();
    return { data: details, current: a.current };
  }

  private async resolveInputs(a: Access, q: TemplateConfiguration) {
    if (this.d.generation !== q.generation) throw conflict();
    const v = this.template(q.template), parts = await this.templateComponents(v, await this.definitions(a));
    if (!parts.supported) throw unavailable();
    if (Object.keys(q.inputs).some(key => !v.inputs.some(i => i.key === key)))
      throw new PlatformInvalidInputError("Unknown input for this template version");
    for (const field of v.inputs) {
      const value = q.inputs[field.key];
      if (field.required && (value === undefined || (Array.isArray(value) && !value.length)))
        throw new PlatformInvalidInputError("Required input missing: " + field.label);
    }
    if (!q.optionalTools.every(t => v.optionalTools.some(r => same(r,t)) && parts.tool(t)) ||
        !q.optionalSkills.every(s => v.optionalSkills.some(r => same(r,s)) && parts.skill(s)))
      throw new PlatformInvalidInputError("Selected component is unavailable for this template version");
    const tools = [...v.requiredTools, ...v.optionalTools.filter(t => q.optionalTools.some(r => same(r, t)))];
    const skills = [...v.defaultSkills, ...v.optionalSkills.filter(s => q.optionalSkills.some(r => same(r, s)))];
    return { v, input: q.inputs, parts, tools, skills };
  }

  private async resolveProfile(a: Access, selection: Awaited<ReturnType<AgentManagementService["resolveInputs"]>>) {
    const { v, input, parts, tools: refTools, skills } = selection;
    if (v.kind === "monitoring") throw new PlatformInvalidInputError("Use the Scout trigger configuration workflow");
    const tokenField = v.inputs.find(i => i.key === "maxOutputTokens");
    const tokens = input.maxOutputTokens ?? v.modelConfiguration.maxOutputTokens;
    if (!tokenField || tokens > tokenField.maximum) throw new PlatformInvalidInputError("Output token limit exceeded");
    const description = v.inputs.find(i => i.key === "description");
    const connectorBindings: AgentComposition["connectorBindings"][number][] = [];
    if (v.kind === "investigation") {
      const connector = (await this.d.aws.discover(a.actor, a.ws)).find(c => c.id === input.connectorId);
      const ids = input.resourceIds!;
      const rows = connector?.resources.filter(r => ids.includes(r.providerResourceId)) ?? [];
      if (!connector || rows.length !== ids.length) throw unavailable();
      connectorBindings.push({ connectorId: connector.id, mode: connector.mode, resourceIds: ids,
        regions: [...new Set(rows.map(r => r.region))],
        requiredCapabilities: [...new Set(refTools.flatMap(t => parts.tool(t)!.definition.connectorRequirement?.capabilities ?? []))] });
    }
    if (v.kind === "repository") {
      const connector = (await this.d.githubRepositories?.(a.actor, a.ws) ?? []).find(c => c.id === input.connectorId);
      const ids = input.repositoryIds!;
      if (!connector || ids.length !== 1 || !connector.resources.some(r => r.providerResourceId === ids[0])) throw unavailable();
      connectorBindings.push({ connectorId: connector.id, mode: connector.ownership.type === "workspace" ? "independent" : "managed",
        resourceIds: ids, requiredCapabilities: ["read"] });
    }
    return { name: input.name!.trim(), description: input.description ?? description?.defaultValue ?? "",
      composition: { archetype: v.archetype, skills, tools: refTools.map(tool => parts.tool(tool)!.definition.connectorRequirement
        ? { tool, connectorId: input.connectorId } : { tool }), modelConfiguration: { ...v.modelConfiguration, maxOutputTokens: tokens },
        executionLimits: v.executionLimits, policyReferences: v.policyReferences, knowledgeScopes: input.knowledgeScopes ?? [], connectorBindings } };
  }

  async validateTemplate(actor: RequestActor, ws: string, raw: unknown, session = () => true) {
    const a = await this.access(actor, ws);
    a.documentGuards.push(session);
    await a.require("agent:create");
    const q = parse(this.d.templateInput, raw);
    const selection = await this.resolveInputs(a, q);
    const base = { template: q.template, generation: q.generation };
    if (selection.v.kind === "monitoring") {
      const { v, tools, skills } = selection;
      const { binding, monitoring, schedule, policy } = q.inputs;
      if (!binding || !monitoring || !schedule || !policy || schedule.kind === "webhook" ||
          !compatibleMonitoringPolicy(policy, monitoring)) throw new PlatformInvalidInputError("Incompatible monitoring schedule or policy");
      if (binding.agentProfileId !== lambdaScoutProfile) throw unavailable();
      const input = { ...binding, monitoring, schedule };
      firstTriggerDue(input, this.d.triggerClock.now().getTime());
      const pin = await this.d.triggerAuthority.prepare(actor, ws, input, 1);
      const snapshot = pin.version.composition;
      const pinnedTools = snapshot.tools.map(b => b.tool);
      if (!same(snapshot.graph, lambdaScoutGraph) || !same(snapshot.archetype, v.archetype) ||
          !sameReferences(pinnedTools, tools) || !sameReferences(snapshot.skills, skills) ||
          (await this.d.repo.findProfile(ws, lambdaScoutProfile))?.currentVersionId !== binding.agentProfileVersionId) throw unavailable();
      a.documentGuards.push(pin.current);
      const selected = pin.version.bindings[0]!;
      const scout = { binding, monitoring, schedule, policy, statistic: lambdaSignal(monitoring.signal).statistic,
        target: { connectorId: selected.connectorId, resourceId: selected.providerResourceId, region: selected.region! },
        graph: snapshot.graph, archetype: snapshot.archetype, tools: pinnedTools };
      a.check();
      return { data: { ...base, profile: null, scout, readiness: { compositionState: "valid" as const, compositionValid: true,
        runtimeAvailable: this.d.nativeGraph, principalEligible: true, connectorReady: true, issues: [] } }, current: a.current };
    }
    const resolved = await this.resolveProfile(a, selection);
    const proposal = parse(this.d.proposal, { ...resolved, profileId: null, expectedVersionId: null, expectedRevision: 0 });
    const { readiness, referencesVisible } = await this.assess(a, proposal.composition, null);
    a.check();
    return { data: { ...base, readiness, profile: referencesVisible && !readiness.issues.length ? resolved : null, scout: null }, current: a.current };
  }

  private async prepare(actor: RequestActor, ws: string, input: unknown, session = () => true) {
    const a = await this.access(actor, ws);
    a.documentGuards.push(session);
    const publication = input && typeof input === "object" && Object.hasOwn(input, "fromTemplate")
      ? parse(this.d.templatePublication, input) : null;
    const draft = publication ?? parse(this.d.proposal, input);
    const { profileId, expectedVersionId, expectedRevision } = draft;
    const agent = profileId ? await this.d.agents.get(ws, profileId, actor) : null;
    if (agent) await a.require("agent:read", resource(ws, "agent", agent.id));
    await a.require(agent ? "agent:update" : "agent:create", agent ? resource(ws, "agent", agent.id) : undefined);
    const previous = agent && (await this.d.repo.findProfile(ws, agent.id));
    if (
      (previous?.currentVersionId ?? null) !== expectedVersionId ||
      (agent ? this.d.repo.profileRevision(agent.id) : 0) !== expectedRevision
    )
      throw conflict();
    const p = "fromTemplate" in draft
      ? parse(this.d.proposal, { profileId, expectedVersionId, expectedRevision,
          ...await this.resolveProfile(a, await this.resolveInputs(a, draft.fromTemplate)) })
      : draft;
    const { readiness } = await this.assess(a, p.composition, p.profileId);
    if (agent && agent.archetype !== p.composition.archetype.id)
      throw new PlatformInvalidInputError("Agent type cannot change");
    a.check();
    return { a, p, agent, previous, readiness, sourceTemplate: publication?.fromTemplate.template };
  }
  async validate(actor: RequestActor, ws: string, input: unknown) {
    return (await this.prepare(actor, ws, input)).readiness;
  }
  private async commit(a: Access, change: ManagementChange, action: AuditAction, id: string, correlationId?: string) {
    const audit = this.d.audit.createEvent({
      ...a.actor,
      workspaceId: a.ws,
      actorId: a.actor.principalId,
      action,
      resourceType: change.kind === "skill" ? "skill" : "agent",
      resourceId: id,
      ...(change.kind === "skill" && { metadata: {skillId:id,skillVersion:change.definition.version,
        ...(correlationId && { correlationId })} }),
      ...(change.kind === "selection" && { metadata: {profileVersionId:change.expectedVersionId, selectionRevision:change.expectedRevision + 1,
        ...(change.skill && {skillId:change.skill.id, skillVersion:change.skill.version})} }),
      ...(change.kind === "profile" && change.version?.sourceTemplate && { metadata: {
        templateId: change.version.sourceTemplate.id, templateVersion: change.version.sourceTemplate.version,
        profileVersionId: change.version.id, profileVersion: change.version.version
      } }),
      outcome: "success"
    });
    const committed = await this.d.repo.commitManagement({ change, audit, current: a.current }).catch((cause: unknown) => {
      // Only a negative transaction receipt proves rejection. A thrown write may have committed.
      if (change.kind === "skill") throw new Error("Skill publication outcome unavailable", { cause });
      if (change.kind === "profile" && change.version) throw new Error("Profile publication outcome unavailable", { cause });
      throw cause;
    });
    if (!committed) throw conflict();
  }
  async publish(actor: RequestActor, ws: string, input: unknown, session = () => true) {
    const { a, p, agent, previous, readiness, sourceTemplate } = await this.prepare(actor, ws, input, session);
    if (readiness.issues.length) throw new PlatformInvalidInputError(readiness.issues[0]!.message);
    const id = agent?.id ?? this.d.ids.next("agent"),
      versionId = this.d.ids.next("profile-version");
    const last = previous?.currentVersionId ? await this.d.repo.findProfileVersion(id, previous.currentVersionId) : null;
    const timestamp = this.d.clock.now().toISOString();
    const version: AgentProfileVersion = {
      ...p.composition,
      ...(sourceTemplate && { sourceTemplate }),
      ...(!sourceTemplate && last?.sourceTemplate?.id === "github-repository-investigation" &&
        p.composition.modelConfiguration.outputSchema?.id === last.modelConfiguration.outputSchema?.id &&
        { sourceTemplate: last.sourceTemplate }),
      id: versionId,
      agentProfileId: id,
      version: (last?.version ?? 0) + 1,
      createdBy: actor.principalId,
      createdAt: timestamp
    };
    const profile: AgentProfile = {
      id,
      name: p.name.trim(),
      description: p.description,
      organisationId: actor.organisationId,
      workspaceId: ws,
      createdBy: previous?.createdBy ?? actor.principalId,
      createdAt: previous?.createdAt ?? timestamp,
      updatedAt: timestamp,
      status: previous?.status === "disabled" ? "disabled" : "active",
      currentVersionId: versionId
    };
    const archetype = await this.d.repo.findArchetype(p.composition.archetype);
    if (!archetype) throw unavailable();
    await this.commit(
      a,
      {
        kind: "profile",
        profile,
        version,
        archetype: archetype.category,
        expectedVersionId: p.expectedVersionId,
        expectedRevision: p.expectedRevision,
        previousStatus: agent?.status ?? null
      },
      agent ? "agent:version" : "agent:create",
      id
    );
    return profile;
  }
  async detail(actor: RequestActor, ws: string, id: string) {
    return (await this.assessedDetail(actor, ws, id)).result;
  }
  async migrationAuthority(actor: RequestActor, ws: string, id: string) {
    const { result, current } = await this.assessedDetail(actor,ws,id);
    return result.canEdit && result.versions.some(v => v.id === result.profile.currentVersionId && v.configuration) &&
      result.readiness.compositionValid && result.readiness.connectorReady ? current : null;
  }
  async executionAdmission(actor: RequestActor, ws: string, id: string) {
    const {result,current} = await this.assessedDetail(actor, ws, id);
    if (!result.effectiveReadiness.ready) throw unavailable();
    return current;
  }
  private async assessedDetail(actor: RequestActor, ws: string, id: string) {
    const a = await this.access(actor, ws);
    const agent = await this.d.agents.get(ws, id, actor);
    await a.require("agent:read", resource(ws, "agent", id));
    const profile = (await this.d.repo.findProfile(ws, id)) ?? {
      id,
      workspaceId: ws,
      organisationId: actor.organisationId,
      name: agent.name,
      status: agent.status,
      description: "",
      currentVersionId: null,
      createdAt: null,
      updatedAt: null,
      createdBy: null
    };
    const versions = [];
    let readiness: Awaited<ReturnType<AgentManagementService["assess"]>>["readiness"] = {
      compositionState: "unverified",
      compositionValid: false,
      runtimeAvailable: false,
      connectorReady: false,
      principalEligible: false,
      issues: [] as CompositionIssue[]
    };
    for (const v of this.d.repo.history(id)) {
      const checked = await this.assess(a, compositionOf(v), id);
      if (v.id === profile.currentVersionId)
        readiness = {
          ...checked.readiness,
          principalEligible: profile.status === "active" && checked.readiness.principalEligible
        };
      const { sourceTemplate, ...configuration } = v;
      versions.push({
        ...(sourceTemplate && (checked.referencesVisible ||
          (sourceTemplate.id === "github-repository-investigation" && await a.allow("agent:update", resource(ws,"agent",id)))) &&
          { sourceTemplate }),
        id: v.id,
        version: v.version,
        createdAt: v.createdAt,
        createdBy: v.createdBy,
        configuration: checked.referencesVisible ? configuration : null
      });
    }
    const selection = this.d.repo.selection(id, actor.principalId);
    const privateSkill = selection.skill && (await this.d.repo.findSkill(selection.skill));
    const privateSelection =
      privateSkill &&
      privateSkill.scope.type === "user" &&
      this.visibleSkill(a, privateSkill) &&
      (await a.allow("skill:read", resource(ws, "skill", privateSkill.id)))
        ? selection.skill
        : null;
    let selectionStatus: "none" | "compatible" | "incompatible" | "unavailable" | "unverified" = "none";
    let issue: string | null = null;
    if (selection.skill) {
      if (
        !privateSelection ||
        privateSkill?.scope.type !== "user" ||
        privateSkill.status !== "active" ||
        this.d.repo.skillAvailable?.(selection.skill) === false
      ) {
        selectionStatus = "unavailable";
        issue = "Your saved personal skill is unavailable. Clear it or select another skill.";
      } else if (!readiness.compositionValid || !profile.currentVersionId || profile.status !== "active") {
        selectionStatus = "unverified";
        issue = "The shared profile must be available before your personal selection can be verified.";
      } else {
        try {
          await this.d.validator.pin(id, ws, actor, profile.currentVersionId, selection.skill);
          selectionStatus = "compatible";
        } catch (error) {
          if (!(error instanceof InvalidCompositionError)) throw error;
          selectionStatus = "incompatible";
          issue =
            "Your saved personal skill is incompatible with the current profile. Review required tools or choose another skill.";
        }
      }
    }
    const result = {
      effectiveReadiness: {
        ready:
          readiness.compositionValid &&
          readiness.runtimeAvailable &&
          readiness.principalEligible &&
          readiness.connectorReady &&
          (selectionStatus === "none" || selectionStatus === "compatible"),
        selectionStatus,
        issue
      },
      profile,
      archetype: agent.archetype,
      versions,
      readiness,
      revision: this.d.repo.profileRevision(id),
      privateSelection,
      selectionRevision: selection.revision,
      canEdit: await a.allow("agent:update", resource(ws, "agent", id)),
      canSelectPrivate: await a.allow("agent:execute", resource(ws, "agent", id))
    };
    a.check();
    return {result,current:a.current};
  }
  async lifecycle(
    actor: RequestActor,
    ws: string,
    id: string,
    change: { expectedVersionId: string; expectedRevision: number; status: "active" | "disabled" }
  ) {
    const a = await this.access(actor, ws),
      agent = await this.d.agents.get(ws, id, actor);
    await a.require("agent:read", resource(ws, "agent", id));
    await a.require("agent:update", resource(ws, "agent", id));
    const prev = await this.d.repo.findProfile(ws, id);
    if (
      !prev ||
      !prev.currentVersionId ||
      prev.currentVersionId !== change.expectedVersionId ||
      prev.status === change.status ||
      !["active", "disabled"].includes(change.status)
    )
      throw conflict();
    if (change.status === "active") {
      const v = await this.d.repo.findProfileVersion(id, prev.currentVersionId);
      if (!v || (await this.assess(a, compositionOf(v), id)).readiness.issues.length) throw unavailable();
    }
    const profile = { ...prev, status: change.status, updatedAt: this.d.clock.now().toISOString() };
    await this.commit(
      a,
      {
        kind: "profile",
        profile,
        archetype: agent.archetype,
        previousStatus: agent.status,
        expectedVersionId: change.expectedVersionId,
        expectedRevision: change.expectedRevision
      },
      "agent:lifecycle",
      id
    );
    return profile;
  }
  async saveSkill(actor: RequestActor, ws: string, input: unknown, current = () => true, reservedId?: string, correlationId?: string) {
    const a = await this.access(actor, ws),
      p = parse(this.d.skill, input);
    a.documentGuards.push(current);
    const id = p.skillId ?? reservedId ?? this.d.ids.next("skill");
    await a.require("skill:update", resource(ws, "skill", id));
    if (p.scope === "organisation") await a.require("organisation:skill:manage", undefined, null);
    if (p.skillId) await a.require("skill:read", resource(ws, "skill", id));
    const previous = p.skillId && (await this.d.repo.findSkill({ id, version: p.expectedVersion }));
    if (p.skillId && (!previous || !this.visibleSkill(a, previous) || previous.scope.type !== p.scope)) throw unavailable();
    if (!p.skillId && p.expectedVersion !== 0) throw conflict();
    const catalog = await this.definitions(a);
    if (
      p.tools.some((t) => !catalog.tools.some((row) => same(row.definition, t) && row.registered)) ||
      (p.inputSchema && !(await this.d.repo.hasSchema(p.inputSchema))) ||
      (p.outputSchema && !(await this.d.repo.hasSchema(p.outputSchema)))
    )
      throw unavailable();
    const { skillId: _id, expectedVersion, scope, ...fields } = p;
    const ownership = { organisationId: actor.organisationId };
    const definition: SkillDefinition = {
      ...fields,
      id,
      version: expectedVersion + 1,
      createdAt: this.d.clock.now().toISOString(),
      createdBy: actor.principalId,
      scope:
        scope === "organisation"
          ? { type: scope, ...ownership }
          : scope === "workspace"
            ? { type: scope, ...ownership, workspaceId: ws }
            : { type: scope, ...ownership, workspaceId: ws, ownerId: actor.principalId }
    };
    await this.commit(a, { kind: "skill", definition, expectedVersion }, "skill:version", id, correlationId);
    return definition;
  }
  async select(
    actor: RequestActor,
    ws: string,
    id: string,
    change: { expectedVersionId: string; expectedRevision: number; skill: VersionedReference | null },
    current = () => true
  ) {
    const a = await this.access(actor, ws);
    a.documentGuards.push(current);
    await this.d.agents.get(ws, id, actor);
    await a.require("agent:read", resource(ws, "agent", id));
    await a.require("agent:execute", resource(ws, "agent", id));
    const version = await this.d.repo.findProfileVersion(id, change.expectedVersionId);
    if (!version) throw unavailable();
    if (change.skill) {
      const skill = await this.d.repo.findSkill(change.skill);
      if (!skill || skill.scope.type !== "user" || !this.visibleSkill(a, skill)) throw unavailable();
      const assessed = await this.assess(
        a,
        { ...compositionOf(version), skills: [...version.skills, change.skill] },
        id,
        true
      );
      if (assessed.readiness.issues.length) throw unavailable();
      await this.d.validator.pin(id, ws, actor, change.expectedVersionId, change.skill);
    }
    await this.commit(
      a,
      {
        kind: "selection",
        profileId: id,
        principalId: actor.principalId,
        expectedRevision: change.expectedRevision,
        expectedVersionId: change.expectedVersionId,
        skill: change.skill
      },
      "agent:personal-skill",
      id
    );
    return change.skill;
  }
}
