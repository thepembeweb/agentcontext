import type {
  AgentProfile, AgentProfileVersion, ArchetypeDefinition, ModelCapabilities, SharedDefinitionScope,
  SkillDefinition, ToolDefinition, VersionedReference
} from "@agentcontext/domain";
import type { CompositionRepository } from "@agentcontext/ports";

export interface CompositionSeed {
  readonly archetypes: readonly ArchetypeDefinition[];
  readonly skills: readonly SkillDefinition[];
  readonly tools: readonly ToolDefinition[];
  readonly graphs: readonly VersionedReference[];
  readonly schemas: readonly VersionedReference[];
  readonly profiles: readonly AgentProfile[];
  readonly versions: readonly AgentProfileVersion[];
  readonly models: readonly { providerId: string; modelId: string; capabilities: ModelCapabilities }[];
  readonly policies: readonly { id: string; scope: SharedDefinitionScope }[];
}

const key = (...parts: (string | number)[]) => JSON.stringify(parts);
const definitionKey = ({ id, version }: VersionedReference) => key(id, version);

function indexBy<T>(items: readonly T[], identify: (item: T) => string): Map<string, T> {
  const index = new Map<string, T>();
  for (const item of items) {
    const identity = identify(item);
    if (index.has(identity)) throw new Error("Duplicate composition seed identity");
    index.set(identity, structuredClone(item));
  }
  return index;
}

function read<T>(item: T | undefined): T | null {
  return item === undefined ? null : structuredClone(item);
}

/** Scenario-owned in-memory state with detached reads and synchronous compare-and-set writes. */
export class InMemoryCompositionRepository implements CompositionRepository {
  private readonly profiles: Map<string, AgentProfile>;
  private readonly versions: Map<string, AgentProfileVersion>;
  private readonly archetypes: Map<string, ArchetypeDefinition>;
  private readonly skills: Map<string, SkillDefinition>;
  private readonly tools: Map<string, ToolDefinition>;
  private readonly graphs: Map<string, VersionedReference>;
  private readonly schemas: Map<string, VersionedReference>;
  private readonly models: Map<string, CompositionSeed["models"][number]>;
  private readonly policies: Map<string, CompositionSeed["policies"][number]>;

  constructor(seed: CompositionSeed) {
    this.profiles = indexBy(seed.profiles, (profile) => profile.id);
    this.versions = indexBy(seed.versions, (version) => key(version.agentProfileId, version.id));
    this.archetypes = indexBy(seed.archetypes, definitionKey);
    this.skills = indexBy(seed.skills, definitionKey);
    this.tools = indexBy(seed.tools, definitionKey);
    this.graphs = indexBy(seed.graphs, definitionKey);
    this.schemas = indexBy(seed.schemas, definitionKey);
    this.models = indexBy(seed.models, ({ providerId, modelId }) => key(providerId, modelId));
    this.policies = indexBy(seed.policies, ({ id, scope }) => key(scope.organisationId, id));

    const history = new Map<string, AgentProfileVersion[]>();
    for (const version of this.versions.values()) {
      if (!this.profiles.has(version.agentProfileId)) throw new Error("Profile version has no parent profile");
      const versions = history.get(version.agentProfileId) ?? [];
      versions.push(version);
      history.set(version.agentProfileId, versions);
    }
    for (const profile of this.profiles.values()) {
      const versions = history.get(profile.id) ?? [];
      versions.sort((left, right) => left.version - right.version);
      if (versions.some((version, index) => version.version !== index + 1) ||
          profile.currentVersionId !== (versions.at(-1)?.id ?? null) ||
          (profile.status === "active" && profile.currentVersionId === null)) {
        throw new Error("Profile history has non-consecutive versions or an invalid current pointer");
      }
    }
  }

  async findArchetype(reference: VersionedReference) {
    return read(this.archetypes.get(definitionKey(reference)));
  }

  async findSkill(reference: VersionedReference) {
    return read(this.skills.get(definitionKey(reference)));
  }

  private toolRevision = 0;
  toolAccessRevision() { return this.toolRevision; }
  setToolStatus(reference: VersionedReference, status: ToolDefinition["status"]) {
    const definition = this.tools.get(definitionKey(reference));
    if (!definition || this.toolRevision === Number.MAX_SAFE_INTEGER) throw new Error("Tool availability unavailable");
    if (definition.status !== status) {
      this.tools.set(definitionKey(reference), { ...definition, status });
      this.toolRevision++;
    }
  }
  readTool(reference: VersionedReference) {
    return read(this.tools.get(definitionKey(reference)));
  }
  async findTool(reference: VersionedReference) { return this.readTool(reference); }

  async hasGraph(reference: VersionedReference) {
    return this.graphs.has(definitionKey(reference));
  }

  async hasSchema(reference: VersionedReference) {
    return this.schemas.has(definitionKey(reference));
  }

  async findModelCapabilities(providerId: string, modelId: string) {
    return read(this.models.get(key(providerId, modelId))?.capabilities);
  }

  async findPolicyScope(organisationId: string, id: string) {
    return read(this.policies.get(key(organisationId, id))?.scope);
  }

  async findProfile(workspaceId: string, profileId: string) {
    const profile = this.profiles.get(profileId);
    return profile?.workspaceId === workspaceId ? structuredClone(profile) : null;
  }

  async findProfileVersion(profileId: string, versionId: string) {
    return read(this.versions.get(key(profileId, versionId)));
  }

  async appendVersion(version: AgentProfileVersion, expectedCurrentVersionId: string | null) {
    const profile = this.profiles.get(version.agentProfileId);
    if (!profile) return "not_found" as const;
    if (profile.status === "disabled" || profile.currentVersionId !== expectedCurrentVersionId) return "conflict" as const;

    const current = expectedCurrentVersionId === null ? undefined :
      this.versions.get(key(profile.id, expectedCurrentVersionId));
    const nextKey = key(profile.id, version.id);
    if (!Number.isSafeInteger(version.version) || version.version !== (current?.version ?? 0) + 1 ||
        this.versions.has(nextKey)) return "conflict" as const;

    this.versions.set(nextKey, structuredClone(version));
    this.profiles.set(profile.id, { ...profile, currentVersionId: version.id, updatedAt: version.createdAt });
    return "updated" as const;
  }
}
