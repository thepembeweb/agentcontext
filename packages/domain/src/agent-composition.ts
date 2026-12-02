import type { Agent, AgentArchetype } from "./index";
import type { ConnectorAccessMode, Organisation, User, Workspace } from "./identity";
import type { KnowledgeCollection, KnowledgeDocument } from "./knowledge";
import type { Connector, ConnectorResource } from "./knowledge-resources";

export const CompositionCapabilities = [
  "knowledge", "external-read", "external-write", "structured-output", "clarification", "monitoring"
] as const;
export const ToolSideEffects = ["read-only", "provider-idempotent", "reconcilable", "non-idempotent"] as const;
export const ReasoningEfforts = ["minimal", "low", "medium", "high"] as const;
export const DefinitionStatuses = ["active", "disabled"] as const;

export type CompositionCapability = (typeof CompositionCapabilities)[number];
export type ReasoningEffort = (typeof ReasoningEfforts)[number];

export interface VersionedReference {
  readonly id: string;
  readonly version: number;
}

export interface DefinitionVersion extends VersionedReference {
  readonly name: string;
  readonly description: string;
  readonly status: (typeof DefinitionStatuses)[number];
  readonly createdBy: User["id"];
  readonly createdAt: string;
}

export interface ArchetypeDefinition extends DefinitionVersion {
  readonly category: AgentArchetype;
  readonly graph: VersionedReference;
  readonly supportedCapabilities: readonly CompositionCapability[];
  readonly requiredCapabilities: readonly CompositionCapability[];
  readonly compatibleSkills?: readonly VersionedReference[] | undefined;
  readonly compatibleTools?: readonly VersionedReference[] | undefined;
}

export type SharedDefinitionScope = { readonly type: "organisation"; readonly organisationId: Organisation["id"] }
  | { readonly type: "workspace"; readonly organisationId: Organisation["id"]; readonly workspaceId: Workspace["id"] };

export type SkillScope = SharedDefinitionScope | {
  readonly type: "user";
  readonly organisationId: Organisation["id"];
  readonly workspaceId: Workspace["id"];
  readonly ownerId: User["id"];
};

export interface SkillDefinition extends DefinitionVersion {
  readonly scope: SkillScope;
  readonly instructions: string;
  readonly tools: readonly VersionedReference[];
  readonly inputSchema?: VersionedReference | undefined;
  readonly outputSchema?: VersionedReference | undefined;
}

export interface ToolDefinition extends DefinitionVersion {
  readonly inputSchema: VersionedReference;
  readonly outputSchema: VersionedReference;
  readonly capabilities: readonly CompositionCapability[];
  readonly connectorRequirement?: {
    readonly providerId?: string | undefined;
    readonly capabilities: readonly string[];
  } | undefined;
  readonly sideEffect: (typeof ToolSideEffects)[number];
  readonly timeoutMs: number;
  readonly maxAttempts: number;
}

export interface ToolBinding {
  readonly tool: VersionedReference;
  readonly connectorId?: string | undefined;
}

export interface ModelConfiguration {
  /** Pins the trusted provider capability and pricing revision when required by its adapter. */
  readonly providerConfigurationVersion?: number | undefined;
  readonly providerId: string;
  readonly modelId: string;
  readonly maxOutputTokens: number;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly generation?: {
    readonly temperature?: number | undefined;
    readonly topP?: number | undefined;
  } | undefined;
  readonly outputSchema?: VersionedReference | undefined;
}

/** Trusted gateway catalog metadata used for compatibility checks on new compositions. */
export interface ModelCapabilities {
  readonly maxOutputTokens: number;
  readonly reasoningEfforts: readonly ReasoningEffort[];
  readonly generationParameters: readonly ("temperature" | "topP")[];
  readonly structuredOutput: boolean;
  readonly toolCalling?: boolean | undefined;
}

export type KnowledgeScope =
  | { readonly type: "workspace"; readonly workspaceId: Workspace["id"] }
  | { readonly type: "collection"; readonly workspaceId: Workspace["id"]; readonly collectionId: KnowledgeCollection["id"] }
  | { readonly type: "document"; readonly workspaceId: Workspace["id"]; readonly documentId: KnowledgeDocument["id"] };

export interface ConnectorBinding {
  readonly connectorId: Connector["id"];
  readonly mode: ConnectorAccessMode;
  readonly requiredCapabilities: readonly string[];
  readonly resourceIds: readonly ConnectorResource["providerResourceId"][];
  readonly regions?: readonly string[] | undefined;
}

export interface PolicyReference {
  readonly id: string;
}

/** Requested ceilings. Runtime enforcement must apply any stricter policy ceilings. */
export interface RequestedExecutionLimits {
  readonly maxSteps: number;
  readonly maxToolInvocations: number;
  readonly maxDurationMs: number;
  readonly maxRetries: number;
  readonly maxTotalTokens?: number | undefined;
  readonly maxCostUsdMicros?: number | undefined;
}

export interface AgentComposition {
  readonly archetype: VersionedReference;
  readonly skills: readonly VersionedReference[];
  readonly tools: readonly ToolBinding[];
  readonly modelConfiguration: ModelConfiguration;
  readonly knowledgeScopes: readonly KnowledgeScope[];
  readonly connectorBindings: readonly ConnectorBinding[];
  readonly policyReferences: readonly PolicyReference[];
  readonly executionLimits: RequestedExecutionLimits;
}

export interface AgentProfile extends Readonly<Omit<Agent, "archetype">> {
  readonly organisationId: Organisation["id"];
  readonly description: string;
  readonly currentVersionId: string | null;
  readonly createdBy: User["id"];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentProfileVersion extends AgentComposition {
  readonly sourceTemplate?: VersionedReference | undefined;
  readonly id: string;
  readonly agentProfileId: AgentProfile["id"];
  readonly version: number;
  readonly createdBy: User["id"];
  readonly createdAt: string;
}

/** Immutable configuration and exact definition references. Carries no authorisation state. */
export interface CompositionSnapshot extends AgentComposition {
  readonly schemaVersion: 1;
  readonly organisationId: Organisation["id"];
  readonly workspaceId: Workspace["id"];
  readonly agentProfileId: AgentProfile["id"];
  readonly agentProfileVersionId: AgentProfileVersion["id"];
  readonly agentProfileVersion: number;
  readonly graph: VersionedReference;
}
