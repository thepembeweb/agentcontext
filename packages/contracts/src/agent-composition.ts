import { TimestampDto } from "./timestamp";
import { z } from "zod";
import {
  AgentArchetypes, AgentStatuses, CompositionCapabilities, ConnectorAccessModes, DefinitionStatuses, ReasoningEfforts, ToolSideEffects
} from "@agentcontext/domain";
import type {
  AgentComposition, AgentProfile, AgentProfileVersion, ArchetypeDefinition, CompositionSnapshot,
  KnowledgeScope, ModelCapabilities, ModelConfiguration, RequestedExecutionLimits, SharedDefinitionScope,
  SkillDefinition, ToolDefinition
} from "@agentcontext/domain";

export const AgentArchetype = z.enum(AgentArchetypes);
export const AgentStatus = z.enum(AgentStatuses);

const identifier = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const timestamp = TimestampDto;
const name = z.string().min(1).max(100).refine((value) => value.trim().length > 0, "Name is required");
const description = z.string().max(2_000);
const capability = z.enum(CompositionCapabilities);

function uniqueItems<T extends z.ZodTypeAny>(schema: T, key: (value: z.output<T>) => string, min = 0) {
  return z.array(schema).min(min).max(100).superRefine((values, ctx) => {
    const seen = new Set<string>();
    values.forEach((value, index) => {
      const identity = key(value);
      if (seen.has(identity)) ctx.addIssue({ code: "custom", path: [index], message: "Duplicate reference or value" });
      seen.add(identity);
    });
  });
}

export const VersionedReferenceDto = z.object({ id: identifier, version }).strict();
const definition = VersionedReferenceDto.extend({
  name, description, createdBy: identifier, createdAt: timestamp, status: z.enum(DefinitionStatuses)
}).strict();
const catalogReferences = uniqueItems(VersionedReferenceDto, (value) => JSON.stringify([value.id, value.version]));
const capabilities = uniqueItems(capability, (value) => value);
const connectorCapabilities = uniqueItems(identifier, (value) => value, 1);

export const ArchetypeDefinitionDto = definition.extend({
  category: AgentArchetype,
  graph: VersionedReferenceDto,
  supportedCapabilities: capabilities,
  requiredCapabilities: capabilities,
  compatibleSkills: catalogReferences.optional(),
  compatibleTools: catalogReferences.optional()
}).strict().superRefine((value, ctx) => {
  value.requiredCapabilities.forEach((item, index) => {
    if (!value.supportedCapabilities.includes(item)) {
      ctx.addIssue({ code: "custom", path: ["requiredCapabilities", index], message: "Required capability must also be supported" });
    }
  });
}) satisfies z.ZodType<ArchetypeDefinition>;

const organisationScope = z.object({ organisationId: identifier }).strict();
const workspaceScope = organisationScope.extend({ workspaceId: identifier }).strict();
const organisationDefinitionScope = organisationScope.extend({ type: z.literal("organisation") }).strict();
const workspaceDefinitionScope = workspaceScope.extend({ type: z.literal("workspace") }).strict();
export const SharedDefinitionScopeDto = z.discriminatedUnion("type", [
  organisationDefinitionScope, workspaceDefinitionScope
]) satisfies z.ZodType<SharedDefinitionScope>;
const skillScope = z.discriminatedUnion("type", [
  organisationDefinitionScope,
  workspaceDefinitionScope,
  workspaceScope.extend({ type: z.literal("user"), ownerId: identifier }).strict()
]);

export const SkillDefinitionDto = definition.extend({
  scope: skillScope,
  instructions: z.string().min(1).max(32_000).refine((value) => value.trim().length > 0, "Instructions are required"),
  tools: uniqueItems(VersionedReferenceDto, (value) => value.id),
  inputSchema: VersionedReferenceDto.optional(),
  outputSchema: VersionedReferenceDto.optional()
}).strict() satisfies z.ZodType<SkillDefinition>;

export const ToolDefinitionDto = definition.extend({
  inputSchema: VersionedReferenceDto,
  outputSchema: VersionedReferenceDto,
  capabilities,
  connectorRequirement: z.object({ providerId: identifier.optional(), capabilities: connectorCapabilities }).strict().optional(),
  sideEffect: z.enum(ToolSideEffects),
  timeoutMs: z.number().int().min(1).max(300_000),
  maxAttempts: z.number().int().min(1).max(10)
}).strict().superRefine((value, ctx) => {
  const canWrite = value.capabilities.includes("external-write");
  if (canWrite && value.sideEffect === "read-only") {
    ctx.addIssue({ code: "custom", path: ["sideEffect"], message: "External-write tools require a write side-effect classification" });
  }
  if (!canWrite && value.sideEffect !== "read-only") {
    ctx.addIssue({ code: "custom", path: ["capabilities"], message: "Tools with a write side-effect classification must declare external-write" });
  }
  if (value.sideEffect === "non-idempotent" && value.maxAttempts !== 1) {
    ctx.addIssue({ code: "custom", path: ["maxAttempts"], message: "Non-idempotent tools require a single attempt" });
  }
}) satisfies z.ZodType<ToolDefinition>;

export const ToolBindingDto = z.object({
  tool: VersionedReferenceDto,
  connectorId: identifier.optional()
}).strict();

const maxTokens = z.number().int().min(1).max(10_000_000);
const reasoningEffort = z.enum(ReasoningEfforts);
export const ModelCapabilitiesDto = z.object({
  maxOutputTokens: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  reasoningEfforts: uniqueItems(reasoningEffort, (value) => value),
  generationParameters: uniqueItems(z.enum(["temperature", "topP"]), (value) => value),
  structuredOutput: z.boolean(),
  toolCalling: z.boolean().optional()
}).strict() satisfies z.ZodType<ModelCapabilities>;

export const ModelConfigurationDto = z.object({
  providerConfigurationVersion: version.optional(),
  providerId: identifier,
  modelId: z.string().min(1).max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/),
  maxOutputTokens: maxTokens,
  reasoningEffort: reasoningEffort.optional(),
  generation: z.object({
    temperature: z.number().finite().min(0).max(2).optional(),
    topP: z.number().finite().gt(0).max(1).optional()
  }).strict().optional(),
  outputSchema: VersionedReferenceDto.optional()
}).strict() satisfies z.ZodType<ModelConfiguration>;

const knowledgeWorkspace = z.object({ workspaceId: identifier }).strict();
export const KnowledgeScopeDto = z.discriminatedUnion("type", [
  knowledgeWorkspace.extend({ type: z.literal("workspace") }).strict(),
  knowledgeWorkspace.extend({ type: z.literal("collection"), collectionId: identifier }).strict(),
  knowledgeWorkspace.extend({ type: z.literal("document"), documentId: identifier }).strict()
]) satisfies z.ZodType<KnowledgeScope>;

export const ConnectorBindingDto = z.object({
  connectorId: identifier,
  mode: z.enum(ConnectorAccessModes),
  requiredCapabilities: connectorCapabilities,
  resourceIds: uniqueItems(z.string().min(1).max(512).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/), (value) => value, 1),
  regions: uniqueItems(z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), (value) => value, 1).optional()
}).strict();

export const PolicyReferenceDto = z.object({ id: identifier }).strict();

export const RequestedExecutionLimitsDto = z.object({
  maxSteps: z.number().int().min(1).max(10_000),
  maxToolInvocations: z.number().int().min(1).max(10_000),
  maxDurationMs: z.number().int().min(1).max(86_400_000),
  maxRetries: z.number().int().min(0).max(10),
  maxTotalTokens: maxTokens.optional(),
  maxCostUsdMicros: z.number().int().min(1).max(1_000_000_000).optional()
}).strict() satisfies z.ZodType<RequestedExecutionLimits>;

const composition = z.object({
  archetype: VersionedReferenceDto,
  skills: uniqueItems(VersionedReferenceDto, (value) => value.id),
  tools: uniqueItems(ToolBindingDto, (value) => value.tool.id),
  modelConfiguration: ModelConfigurationDto,
  knowledgeScopes: uniqueItems(KnowledgeScopeDto, (value) => JSON.stringify([
    value.workspaceId, value.type,
    value.type === "collection" ? value.collectionId : value.type === "document" ? value.documentId : null
  ])),
  connectorBindings: uniqueItems(ConnectorBindingDto, (value) => value.connectorId),
  policyReferences: uniqueItems(PolicyReferenceDto, (value) => value.id),
  executionLimits: RequestedExecutionLimitsDto
}).strict();

function validateBudget(value: AgentComposition, ctx: z.RefinementCtx): void {
  const { maxTotalTokens } = value.executionLimits;
  if (maxTotalTokens !== undefined && value.modelConfiguration.maxOutputTokens > maxTotalTokens) {
    ctx.addIssue({ code: "custom", path: ["modelConfiguration", "maxOutputTokens"], message: "Output budget exceeds total token budget" });
  }
}

export const AgentCompositionDto = composition.superRefine(validateBudget) satisfies z.ZodType<AgentComposition>;

export const AgentProfileDto = workspaceScope.extend({
  id: identifier,
  name,
  description,
  status: AgentStatus,
  currentVersionId: identifier.nullable(),
  createdBy: identifier,
  createdAt: timestamp,
  updatedAt: timestamp
}).strict().superRefine((value, ctx) => {
  if (value.status === "active" && value.currentVersionId === null) {
    ctx.addIssue({ code: "custom", path: ["currentVersionId"], message: "Active profiles require a current version" });
  }
}) satisfies z.ZodType<AgentProfile>;

const versionConfiguration = composition.extend({
  id: identifier,
  agentProfileId: identifier,
  version,
  createdBy: identifier,
  createdAt: timestamp
}).strict();
export const ProfileVersionConfigurationDto = versionConfiguration.superRefine(validateBudget);
export const AgentProfileVersionDto = versionConfiguration.extend({ sourceTemplate: VersionedReferenceDto.optional() })
  .superRefine(validateBudget) satisfies z.ZodType<AgentProfileVersion>;

export const CompositionSnapshotDto = composition.extend({
  schemaVersion: z.literal(1),
  organisationId: identifier,
  workspaceId: identifier,
  agentProfileId: identifier,
  agentProfileVersionId: identifier,
  agentProfileVersion: version,
  graph: VersionedReferenceDto
}).strict().superRefine(validateBudget) satisfies z.ZodType<CompositionSnapshot>;
