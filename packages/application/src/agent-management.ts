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

interface Dependencies {
  agents: AgentService;
  repo: ManagementRepository;
  iam: AuthorisationService;
  validator: CompositionValidator;
  knowledge: KnowledgeService;
  governance: import("./connector-governance").ConnectorGovernance;
  aws: AwsConnectorService;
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
  const { id: _id, version: _version, agentProfileId: _profile, createdAt: _at, createdBy: _by, ...composition } = v;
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
  constructor(private readonly d: Dependencies) {}
  private async access(actor: RequestActor, ws: string) {
    const a = new Access(actor, ws, this.d);
    await this.d.iam.requireResourceScope({ ...actor, workspaceId: ws, action: "agent:read" });
    const w = await this.d.workspaces.findById(ws);
    if (!w || w.type !== "agent" || w.status !== "active" || w.organisationId !== actor.organisationId) throw unavailable();
    a.check();
    return a;
  }
  private visibleSkill(a: Access, skill: SkillDefinition) {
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
    const a = await this.access(actor, ws),
      result = await this.definitions(a);
    a.check();
    return result;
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
    return result;
  }
  private async assess(a: Access, composition: AgentComposition, profileId: string | null, privateAllowed = false) {
    const issues: CompositionIssue[] = [];
    const issue = (path: string, message: string) => issues.push({ code: "incompatible", path: [path], message });
    const catalog = await this.definitions(a);
    const archetype = catalog.archetypes.find((x) => same(x.definition, composition.archetype));
    const template = archetype?.template;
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
    const connectors = composition.connectorBindings.length ? await this.d.aws.discover(a.actor, a.ws) : [];
    const connectorCurrent = await this.d.governance.bindings(a.actor, a.ws, composition.connectorBindings);
    let connectorReady = connectorCurrent();
    if (connectorReady) a.documentGuards.push(connectorCurrent);
    for (const binding of composition.connectorBindings) {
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
      !!template &&
      template.requiredTools.every((t) => composition.tools.some((b) => same(t, b.tool))) &&
      composition.tools.every(
        (b) =>
          [...template.requiredTools, ...template.optionalTools].some((t) => same(t, b.tool)) &&
          catalog.tools.some((t) => same(t.definition, b.tool) && t.registered)
      ) &&
      composition.modelConfiguration.providerId === template.modelConfiguration.providerId &&
      composition.modelConfiguration.modelId === template.modelConfiguration.modelId &&
      !!composition.modelConfiguration.outputSchema &&
      !!template.modelConfiguration.outputSchema &&
      same(composition.modelConfiguration.outputSchema, template.modelConfiguration.outputSchema);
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
  private async prepare(actor: RequestActor, ws: string, input: unknown) {
    const a = await this.access(actor, ws),
      p = parse(this.d.proposal, input);
    const agent = p.profileId ? await this.d.agents.get(ws, p.profileId, actor) : null;
    if (agent) await a.require("agent:read", resource(ws, "agent", agent.id));
    await a.require(agent ? "agent:update" : "agent:create", agent ? resource(ws, "agent", agent.id) : undefined);
    const previous = agent && (await this.d.repo.findProfile(ws, agent.id));
    if (
      (previous?.currentVersionId ?? null) !== p.expectedVersionId ||
      (agent ? this.d.repo.profileRevision(agent.id) : 0) !== p.expectedRevision
    )
      throw conflict();
    const { readiness } = await this.assess(a, p.composition, p.profileId);
    if (agent && agent.archetype !== p.composition.archetype.id)
      throw new PlatformInvalidInputError("Agent type cannot change");
    a.check();
    return { a, p, agent, previous, readiness };
  }
  async validate(actor: RequestActor, ws: string, input: unknown) {
    return (await this.prepare(actor, ws, input)).readiness;
  }
  private async commit(a: Access, change: ManagementChange, action: AuditAction, id: string) {
    const audit = this.d.audit.createEvent({
      ...a.actor,
      workspaceId: a.ws,
      actorId: a.actor.principalId,
      action,
      resourceType: change.kind === "skill" ? "skill" : "agent",
      resourceId: id,
      outcome: "success"
    });
    if (!(await this.d.repo.commitManagement({ change, audit, current: a.current }))) throw conflict();
  }
  async publish(actor: RequestActor, ws: string, input: unknown) {
    const { a, p, agent, previous, readiness } = await this.prepare(actor, ws, input);
    if (readiness.issues.length) throw new PlatformInvalidInputError(readiness.issues[0]!.message);
    const id = agent?.id ?? this.d.ids.next("agent"),
      versionId = this.d.ids.next("profile-version");
    const last = previous?.currentVersionId ? await this.d.repo.findProfileVersion(id, previous.currentVersionId) : null;
    const timestamp = this.d.clock.now().toISOString();
    const version: AgentProfileVersion = {
      ...p.composition,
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
      versions.push({
        id: v.id,
        version: v.version,
        createdAt: v.createdAt,
        createdBy: v.createdBy,
        configuration: checked.referencesVisible ? v : null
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
  async saveSkill(actor: RequestActor, ws: string, input: unknown) {
    const a = await this.access(actor, ws),
      p = parse(this.d.skill, input);
    const id = p.skillId ?? this.d.ids.next("skill");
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
    await this.commit(a, { kind: "skill", definition, expectedVersion }, "skill:version", id);
    return definition;
  }
  async select(
    actor: RequestActor,
    ws: string,
    id: string,
    change: { expectedVersionId: string; expectedRevision: number; skill: VersionedReference | null }
  ) {
    const a = await this.access(actor, ws);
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
