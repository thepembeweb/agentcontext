import type {
  AgentProfile, AgentProfileVersion, ArchetypeDefinition, Connector, ConnectorResource, ModelCapabilities,
  Organisation, SharedDefinitionScope, SkillDefinition, ToolDefinition, VersionedReference
} from "@agentcontext/domain";
import type { SourceDirectory } from "./index";

export interface CompositionDefinitions {
  /** Return the exact requested immutable version, or null. */
  findArchetype(reference: VersionedReference): Promise<ArchetypeDefinition | null>;
  findSkill(reference: VersionedReference): Promise<SkillDefinition | null>;
  findTool(reference: VersionedReference): Promise<ToolDefinition | null>;
  /** Check registered metadata identities. Executable graph and schema resolution belongs to the gateways/runtime. */
  hasGraph(reference: VersionedReference): Promise<boolean>;
  hasSchema(reference: VersionedReference): Promise<boolean>;
  findModelCapabilities(providerId: string, modelId: string): Promise<ModelCapabilities | null>;
  findPolicyScope(organisationId: Organisation["id"], id: string): Promise<SharedDefinitionScope | null>;
}

export interface CompositionRepository extends CompositionDefinitions {
  findProfile(workspaceId: string, profileId: string): Promise<AgentProfile | null>;
  findProfileVersion(profileId: string, versionId: string): Promise<AgentProfileVersion | null>;
  /** Atomically append a consecutive immutable version and advance the current pointer if it matches the expectation. */
  appendVersion(version: AgentProfileVersion, expectedCurrentVersionId: string | null): Promise<"updated" | "not_found" | "conflict">;
}

export type CompositionConnectorResource = Pick<ConnectorResource, "connectorId" | "providerResourceId"> & {
  readonly inventoryRevision?: number;
  readonly capabilities: readonly string[];
  readonly regions?: readonly string[];
};

/** Reuses the scoped SourceDirectory lookups. Adapters can supply richer capability and region projections. */
export interface CompositionConnectorDirectory {
  /** Dynamic directories fence eligible projections during composition resolution. */
  revision?(): number;
  findConnector(...args: Parameters<SourceDirectory["findConnector"]>):
    Promise<(Pick<Connector, "id" | "ownership" | "status"> & { readonly provider: string }) | null>;
  listConnectorResources(...args: Parameters<SourceDirectory["listConnectorResources"]>):
    Promise<readonly CompositionConnectorResource[]>;
  /** Return only resources and capabilities in the active workspace share, intersected with upstream scope. */
  listSharedResources(...args: Parameters<SourceDirectory["listSharedResources"]>):
    Promise<readonly CompositionConnectorResource[]>;
}
