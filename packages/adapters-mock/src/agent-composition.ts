import type {
  AgentProfile, AgentProfileVersion, ArchetypeDefinition, ModelCapabilities, SharedDefinitionScope,
  SkillDefinition, ToolDefinition, VersionedReference
} from "@agentcontext/domain";
import { writeMigrationEntry } from "./migration-writes";
import type { MigrationUndo, CompositionRepository } from "@agentcontext/ports";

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

  private revision = 0;
  private readonly profileRevisions = new Map<string, number>();
  private readonly preferences = new Map<string, import("@agentcontext/domain").SkillSelection>();

  constructor(seed: CompositionSeed, private readonly atomic?: (
    event: import("@agentcontext/domain").AuditEvent, agent: import("@agentcontext/domain").Agent | null,
    previousStatus: import("@agentcontext/domain").AgentStatus | null, apply: () => boolean
  ) => Promise<boolean>) {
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

  catalog() {
    return structuredClone({ archetypes: [...this.archetypes.values()], skills: [...this.skills.values()],
      tools: [...this.tools.values()], models: [...this.models.values()] });
  }
  migrationProfiles(ws: string) {
    return [...this.profiles.values()].filter(p => p.workspaceId === ws && p.status !== "disabled").flatMap(p => {
      const v = p.currentVersionId && this.versions.get(key(p.id, p.currentVersionId));
      return v && v.connectorBindings.length ? [{ profile: structuredClone(p), version: structuredClone(v) }] : [];
    });
  }
  activateProfileVersions(versions: AgentProfileVersion[], register: MigrationUndo) {
    const prior = this.revision;
    register(() => { this.revision = prior; });
    for (const v of versions) {
      const profile = this.profiles.get(v.agentProfileId)!;
      writeMigrationEntry(register,this.versions,key(profile.id,v.id),v);
      writeMigrationEntry(register,this.profiles,profile.id,{ ...profile, currentVersionId: v.id, updatedAt: v.createdAt });
      writeMigrationEntry(register,this.profileRevisions,profile.id,this.profileRevision(profile.id) + 1);
      this.revision++;
    }
  }
  managementRevision() { return this.revision; }
  profileRevision(id: string) { return this.profileRevisions.get(id) ?? (this.profiles.has(id) ? 1 : 0); }
  history(id: string) { return structuredClone([...this.versions.values()].filter(v => v.agentProfileId === id).sort((a,b) => b.version - a.version)); }
  selection(profileId: string, principalId: string) {
    return structuredClone(this.preferences.get(key(profileId, principalId)) ?? { revision: 0, skill: null });
  }
  async commitManagement(write: import("@agentcontext/domain").ManagementWrite) {
    const change = structuredClone(write.change);
    const agent = change.kind === "profile" ? { id: change.profile.id, workspaceId: change.profile.workspaceId,
      name: change.profile.name, status: change.profile.status, archetype: change.archetype } : null;
    if (!this.atomic) throw new Error("Management transaction unavailable");
    return this.atomic(write.audit, agent, change.kind === "profile" ? change.previousStatus : null, () => {
      if (!Number.isSafeInteger(this.revision + 1) || !write.current()) return false;
      if (change.kind === "profile") {
        const { profile, version, expectedRevision, expectedVersionId } = change;
        const last = this.profiles.get(profile.id);
        if ((last?.currentVersionId ?? null) !== expectedVersionId || this.profileRevision(profile.id) !== expectedRevision ||
          !Number.isSafeInteger(expectedRevision + 1) || (last && last.workspaceId !== profile.workspaceId)) return false;
        if (version) {
          const ordinal = expectedVersionId ? this.versions.get(key(profile.id, expectedVersionId))?.version : 0;
          if (ordinal === undefined || version.version !== ordinal + 1 || !Number.isSafeInteger(version.version) ||
            version.agentProfileId !== profile.id || profile.currentVersionId !== version.id || this.versions.has(key(profile.id, version.id))) return false;
          this.versions.set(key(profile.id, version.id), version);
        } else if (!last || profile.currentVersionId !== last.currentVersionId) return false;
        this.profiles.set(profile.id, profile);
        this.profileRevisions.set(profile.id, expectedRevision + 1);
      } else if (change.kind === "skill") {
        const { definition, expectedVersion } = change;
        if (!Number.isSafeInteger(definition.version) || definition.version !== expectedVersion + 1 ||
          this.skills.has(definitionKey(definition)) || (expectedVersion && !this.skills.has(key(definition.id, expectedVersion)))) return false;
        this.skills.set(definitionKey(definition), definition);
      } else {
        const profile = this.profiles.get(change.profileId);
        const current = this.selection(change.profileId, change.principalId);
        if (!profile || profile.currentVersionId !== change.expectedVersionId || current.revision !== change.expectedRevision ||
          !Number.isSafeInteger(current.revision + 1)) return false;
        this.preferences.set(key(change.profileId, change.principalId), { revision: current.revision + 1, skill: change.skill });
      }
      this.revision++;
      return true;
    });
  }

  async findArchetype(reference: VersionedReference) {
    return read(this.archetypes.get(definitionKey(reference)));
  }

  skillAvailable(reference: VersionedReference) {
    const exact = this.skills.get(definitionKey(reference));
    const latest = [...this.skills.values()].filter(s => s.id === reference.id).sort((a,b) => b.version-a.version)[0];
    return exact?.status === "active" && latest?.status === "active";
  }
  async findSkill(reference: VersionedReference) { return this.readSkill(reference); }

  readSkill(reference: VersionedReference) {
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

  async findProfile(workspaceId: string, profileId: string) { return this.readProfile(workspaceId, profileId); }

  readProfile(workspaceId: string, profileId: string) {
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
    const nextRevision = this.profileRevision(profile.id) + 1;
    if (!Number.isSafeInteger(nextRevision) || !Number.isSafeInteger(this.revision + 1)) return "conflict" as const;
    if (!Number.isSafeInteger(version.version) || version.version !== (current?.version ?? 0) + 1 ||
        this.versions.has(nextKey)) return "conflict" as const;

    this.versions.set(nextKey, structuredClone(version));
    this.profiles.set(profile.id, { ...profile, currentVersionId: version.id, updatedAt: version.createdAt });
    this.profileRevisions.set(profile.id, nextRevision);
    this.revision++;
    return "updated" as const;
  }
}
