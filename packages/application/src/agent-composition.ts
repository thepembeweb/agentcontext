import type {
  AgentComposition, ArchetypeDefinition, CompositionCapability, CompositionSnapshot, ConnectorBinding, KnowledgeScope,
  Organisation, SkillScope, VersionedReference, Workspace
} from "@agentcontext/domain";
import type {
  CompositionConnectorDirectory, CompositionRepository, KnowledgeDirectory, OrganisationRepository, WorkspaceDirectory
} from "@agentcontext/ports";
import { PlatformInvalidInputError, type RequestActor } from "./workspaces";

export interface CompositionIssue {
  readonly code: "invalid_input" | "missing_reference" | "incompatible" | "invalid_scope";
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export class InvalidCompositionError extends PlatformInvalidInputError {
  constructor(readonly issues: readonly CompositionIssue[]) {
    super("Invalid agent composition");
  }
}

type CompositionParser = {
  safeParse: (input: unknown) => { success: true; data: AgentComposition } |
    { success: false; error: { issues: readonly Pick<CompositionIssue, "path" | "message">[] } };
};

interface ValidatorDependencies {
  readonly schema: CompositionParser;
  readonly repository: CompositionRepository;
  readonly organisations: OrganisationRepository;
  readonly workspaces: Pick<WorkspaceDirectory, "findById">;
  readonly knowledge: Pick<KnowledgeDirectory, "findCollection" | "findDocument">;
  readonly connectors: CompositionConnectorDirectory;
}

function matches(reference: VersionedReference, definition: VersionedReference): boolean {
  return reference.id === definition.id && reference.version === definition.version;
}

function inScope(scope: SkillScope, workspace: Workspace): boolean {
  return scope.organisationId === workspace.organisationId &&
    (scope.type === "organisation" || scope.workspaceId === workspace.id);
}

/** Validates configuration using trusted directories. Callers must apply IAM before exposing profiles or starting execution. */
export class CompositionValidator {
  constructor(private readonly deps: ValidatorDependencies) {}

  async validate(input: unknown, workspaceId: string, actor: RequestActor): Promise<AgentComposition> {
    const workspace = await this.agentWorkspace(workspaceId, actor);
    return (await this.resolve(input, workspace, actor)).composition;
  }

  async pin(profileId: string, workspaceId: string, actor: RequestActor, versionId?: string): Promise<CompositionSnapshot> {
    const workspace = await this.agentWorkspace(workspaceId, actor);
    const profile = await this.deps.repository.findProfile(workspaceId, profileId);
    if (!profile || profile.id !== profileId || profile.workspaceId !== workspaceId ||
        profile.organisationId !== workspace.organisationId || profile.status !== "active") {
      throw new InvalidCompositionError([{
        code: "missing_reference", path: ["agentProfileId"], message: "Active agent profile is unavailable in this workspace"
      }]);
    }

    const pinnedId = versionId === undefined ? profile.currentVersionId : versionId;
    const version = pinnedId === null ? null : await this.deps.repository.findProfileVersion(profile.id, pinnedId);
    if (!version || version.id !== pinnedId || version.agentProfileId !== profile.id ||
        !Number.isSafeInteger(version.version) || version.version < 1) {
      throw new InvalidCompositionError([{
        code: "missing_reference", path: ["agentProfileVersionId"], message: "Requested profile version is unavailable"
      }]);
    }

    const { id, agentProfileId, version: ordinal, createdBy: _createdBy, createdAt: _createdAt, ...input } = version;
    const { composition, archetype } = await this.resolve(input, workspace, actor);
    return {
      ...composition, schemaVersion: 1, organisationId: workspace.organisationId, workspaceId,
      agentProfileId, agentProfileVersionId: id, agentProfileVersion: ordinal,
      graph: { id: archetype.graph.id, version: archetype.graph.version }
    };
  }

  private async agentWorkspace(workspaceId: string, actor: RequestActor): Promise<Workspace> {
    const workspace = await this.deps.workspaces.findById(workspaceId);
    if (!workspace || workspace.id !== workspaceId || workspace.organisationId !== actor.organisationId ||
        workspace.status !== "active" || workspace.type !== "agent") {
      throw new InvalidCompositionError([{
        code: "invalid_scope", path: ["workspaceId"], message: "An active agent workspace in the current organisation is required"
      }]);
    }
    return workspace;
  }

  private async resolve(input: unknown, workspace: Workspace, actor: RequestActor): Promise<{
    composition: AgentComposition; archetype: ArchetypeDefinition;
  }> {
    const parsed = this.deps.schema.safeParse(input);
    if (!parsed.success) {
      throw new InvalidCompositionError(parsed.error.issues.map(({ path, message }) => ({ code: "invalid_input", path, message })));
    }
    const composition = parsed.data;
    const { repository } = this.deps;
    const issues: CompositionIssue[] = [];
    const issue = (code: CompositionIssue["code"], path: CompositionIssue["path"], message: string) =>
      issues.push({ code, path, message });
    const checkSchema = async (reference: VersionedReference | undefined, path: CompositionIssue["path"]) => {
      if (reference !== undefined && !await repository.hasSchema(reference)) {
        issue("missing_reference", path, "Requested schema version is unavailable");
      }
    };

    const organisation = await this.deps.organisations.findById(workspace.organisationId);
    if (!organisation || organisation.id !== workspace.organisationId || organisation.status !== "active") {
      throw new InvalidCompositionError([{
        code: "invalid_scope", path: ["organisationId"], message: "An active organisation is required"
      }]);
    }
    const archetype = await repository.findArchetype(composition.archetype);
    if (!archetype || !matches(composition.archetype, archetype) || archetype.status !== "active") {
      throw new InvalidCompositionError([{
        code: "missing_reference", path: ["archetype"], message: "Requested archetype version is unavailable"
      }]);
    }
    if (!await repository.hasGraph(archetype.graph)) {
      issue("missing_reference", ["archetype", "graph"], "Requested graph version metadata is unavailable");
    }

    const capabilities = new Set<CompositionCapability>();
    if (composition.knowledgeScopes.length) capabilities.add("knowledge");
    if (composition.modelConfiguration.outputSchema) capabilities.add("structured-output");
    const tools = new Map(composition.tools.map(({ tool }) => [tool.id, tool]));
    const connectorBindings = new Map<string, { binding: ConnectorBinding; provider: string }>();
    for (const [index, binding] of composition.connectorBindings.entries()) {
      const provider = await this.compatibleConnectorProvider(binding, workspace, organisation);
      if (provider === null) {
        issue("invalid_scope", ["connectorBindings", index], "Connector mode, ownership, resource, capability or region is outside workspace scope");
      } else {
        connectorBindings.set(binding.connectorId, { binding, provider });
      }
    }

    for (const [index, binding] of composition.tools.entries()) {
      const definition = await repository.findTool(binding.tool);
      const path = ["tools", index];
      if (!definition || !matches(binding.tool, definition) || definition.status !== "active") {
        issue("missing_reference", [...path, "tool"], "Requested tool version is unavailable");
        continue;
      }
      if (archetype.compatibleTools && !archetype.compatibleTools.some((ref) => matches(ref, binding.tool))) {
        issue("incompatible", [...path, "tool"], "Tool version is incompatible with the archetype");
      }
      definition.capabilities.forEach((capability) => capabilities.add(capability));
      await checkSchema(definition.inputSchema, [...path, "inputSchema"]);
      await checkSchema(definition.outputSchema, [...path, "outputSchema"]);

      const connector = binding.connectorId === undefined ? undefined : connectorBindings.get(binding.connectorId);
      const requirement = definition.connectorRequirement;
      if (requirement) {
        if (!connector || (requirement.providerId !== undefined && connector.provider !== requirement.providerId) ||
            !requirement.capabilities.every((capability) => connector.binding.requiredCapabilities.includes(capability))) {
          issue("incompatible", [...path, "connectorId"], "Tool requires an eligible connector binding matching its provider and capabilities");
        }
      } else if (binding.connectorId !== undefined) {
        issue("incompatible", [...path, "connectorId"], "This tool has no connector requirement");
      }
    }

    for (const [index, ref] of composition.skills.entries()) {
      const definition = await repository.findSkill(ref);
      const path = ["skills", index];
      if (!definition || !matches(ref, definition) || definition.status !== "active") {
        issue("missing_reference", path, "Requested skill version is unavailable");
        continue;
      }
      if (!inScope(definition.scope, workspace) || (definition.scope.type === "user" && definition.scope.ownerId !== actor.principalId)) {
        issue("missing_reference", path, "Requested skill version is unavailable");
        continue;
      }
      await checkSchema(definition.inputSchema, [...path, "inputSchema"]);
      await checkSchema(definition.outputSchema, [...path, "outputSchema"]);
      if (archetype.compatibleSkills && !archetype.compatibleSkills.some((allowed) => matches(allowed, ref))) {
        issue("incompatible", path, "Skill version is incompatible with the archetype");
      }
      if (!definition.tools.every((required) => {
        const selected = tools.get(required.id);
        return selected !== undefined && matches(required, selected);
      })) {
        issue("incompatible", path, "Profile must explicitly include each exact tool version declared by the skill");
      }
    }

    for (const [index, scope] of composition.knowledgeScopes.entries()) {
      if (!await this.knowledgeScopeExists(scope, workspace.organisationId)) {
        issue("invalid_scope", ["knowledgeScopes", index], "Knowledge target is unavailable in the declared workspace and organisation");
      }
    }
    for (const [index, policy] of composition.policyReferences.entries()) {
      const scope = await repository.findPolicyScope(workspace.organisationId, policy.id);
      if (!scope || !inScope(scope, workspace)) {
        issue("invalid_scope", ["policyReferences", index], "Policy reference is unavailable in this workspace");
      }
    }

    for (const capability of capabilities) {
      if (!archetype.supportedCapabilities.includes(capability)) {
        issue("incompatible", ["archetype"], `Archetype does not support the configured ${capability} capability`);
      }
    }
    for (const capability of archetype.requiredCapabilities) {
      const configured = capability === "knowledge" ? composition.knowledgeScopes.length > 0 :
        capability === "structured-output" ? composition.modelConfiguration.outputSchema !== undefined : capabilities.has(capability);
      if (!configured) {
        issue("incompatible", ["archetype"], `Archetype requires the ${capability} capability`);
      }
    }

    const model = composition.modelConfiguration;
    await checkSchema(model.outputSchema, ["modelConfiguration", "outputSchema"]);
    const support = await repository.findModelCapabilities(model.providerId, model.modelId);
    if (!support) {
      issue("missing_reference", ["modelConfiguration", "modelId"], "Requested provider and model are unavailable");
    } else {
      if (model.maxOutputTokens > support.maxOutputTokens) {
        issue("incompatible", ["modelConfiguration", "maxOutputTokens"], "Output budget exceeds model support");
      }
      if (model.reasoningEffort !== undefined && !support.reasoningEfforts.includes(model.reasoningEffort)) {
        issue("incompatible", ["modelConfiguration", "reasoningEffort"], "Model does not support the requested reasoning effort");
      }
      for (const parameter of ["temperature", "topP"] as const) {
        if (model.generation?.[parameter] !== undefined && !support.generationParameters.includes(parameter)) {
          issue("incompatible", ["modelConfiguration", "generation", parameter], "Model does not support this generation parameter");
        }
      }
      if (model.outputSchema !== undefined && !support.structuredOutput) {
        issue("incompatible", ["modelConfiguration", "outputSchema"], "Model does not support structured output");
      }
    }

    if (issues.length) throw new InvalidCompositionError(issues);
    return { composition, archetype };
  }

  private async knowledgeScopeExists(scope: KnowledgeScope, organisationId: string): Promise<boolean> {
    const workspace = await this.deps.workspaces.findById(scope.workspaceId);
    if (!workspace || workspace.id !== scope.workspaceId || workspace.organisationId !== organisationId ||
        workspace.type !== "knowledge" || workspace.status !== "active") return false;
    if (scope.type === "workspace") return true;
    const id = scope.type === "collection" ? scope.collectionId : scope.documentId;
    const resource = scope.type === "collection"
      ? await this.deps.knowledge.findCollection(workspace.id, id)
      : await this.deps.knowledge.findDocument(workspace.id, id);
    return !!resource && resource.id === id && resource.workspaceId === workspace.id &&
      resource.organisationId === organisationId && resource.status !== "archived";
  }

  private async compatibleConnectorProvider(binding: ConnectorBinding, workspace: Workspace, organisation: Organisation): Promise<string | null> {
    if (binding.mode !== workspace.connectorAccessMode) return null;
    const connector = await this.deps.connectors.findConnector(workspace.id, binding.connectorId);
    if (!connector || connector.id !== binding.connectorId || connector.status !== "active" ||
        connector.ownership.organisationId !== organisation.id) return null;
    if (binding.mode === "managed" && connector.ownership.type !== "organisation") return null;
    if (binding.mode === "independent" && (!organisation.connectorPolicy.allowIndependentConnectors ||
        connector.ownership.type !== "workspace" || connector.ownership.workspaceId !== workspace.id)) return null;

    const eligible = binding.mode === "managed"
      ? await this.deps.connectors.listSharedResources(workspace.id, connector.id)
      : await this.deps.connectors.listConnectorResources(connector.id);
    const requestedRegions = binding.regions;
    const matching = eligible.filter((resource) =>
      resource.connectorId === connector.id && binding.resourceIds.includes(resource.providerResourceId) &&
      binding.requiredCapabilities.every((capability) => resource.capabilities.includes(capability)) &&
      (requestedRegions === undefined ? resource.regions === undefined :
        requestedRegions.some((region) => resource.regions?.includes(region) === true)));

    if (!binding.resourceIds.every((id) => matching.some((resource) => resource.providerResourceId === id))) return null;
    if (requestedRegions?.some((region) => !matching.some((resource) => resource.regions?.includes(region) === true))) return null;
    return connector.provider;
  }
}
