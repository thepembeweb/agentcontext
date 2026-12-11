import { TimestampDto } from "./timestamp";
import { z } from "zod";
import {
  AgentCompositionDto,
  AgentArchetype,
  AgentProfileDto,
  ProfileVersionConfigurationDto,
  AgentStatus,
  ArchetypeDefinitionDto,
  KnowledgeScopeDto,
  ModelCapabilitiesDto,
  ModelConfigurationDto,
  PolicyReferenceDto,
  RequestedExecutionLimitsDto,
  SkillDefinitionDto,
  ToolDefinitionDto,
  VersionedReferenceDto
} from "./agent-composition";

const id = VersionedReferenceDto.shape.id;
const revision = z.number().int().nonnegative().safe();
export const ProfileProposalDto = z
  .object({
    profileId: id.nullable(),
    expectedVersionId: id.nullable(),
    expectedRevision: revision,
    name: SkillDefinitionDto.shape.name,
    description: SkillDefinitionDto.shape.description,
    composition: AgentCompositionDto
  })
  .strict();
export const SkillProposalDto = SkillDefinitionDto.pick({
  name: true,
  description: true,
  instructions: true,
  tools: true,
  inputSchema: true,
  outputSchema: true,
  status: true
})
  .extend({ skillId: id.nullable(), expectedVersion: revision, scope: z.enum(["organisation", "workspace", "user"]) })
  .strict();
export const LifecycleChangeDto = z
  .object({ expectedVersionId: id, expectedRevision: revision, status: AgentStatus.exclude(["draft"]) })
  .strict();
export const PrivateSelectionDto = z
  .object({ expectedVersionId: id, expectedRevision: revision, skill: VersionedReferenceDto.nullable() })
  .strict();
export const ManagementReadinessDto = z
  .object({
    compositionState: z.enum(["valid", "invalid", "unverified"]),
    compositionValid: z.boolean(),
    runtimeAvailable: z.boolean(),
    connectorReady: z.boolean(),
    principalEligible: z.boolean(),
    issues: z.array(
      z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string(), code: z.string() }).strict()
    )
  })
  .strict();
export const TemplateDefaultsDto = z
  .object({
    name: SkillDefinitionDto.shape.name,
    requiredTools: z.array(VersionedReferenceDto).max(32),
    optionalTools: z.array(VersionedReferenceDto).max(32),
    defaultSkills: z.array(VersionedReferenceDto).max(32),
    modelConfiguration: ModelConfigurationDto,
    executionLimits: RequestedExecutionLimitsDto,
    policyReferences: z.array(PolicyReferenceDto).max(32)
            })
  .strict();
export const AgentCatalogDto = z
  .object({
    archetypes: z.array(
      z
        .object({
          definition: ArchetypeDefinitionDto,
          template: TemplateDefaultsDto.nullable()
        })
        .strict()
    ),
    skills: z.array(z.object({ definition: SkillDefinitionDto, canEdit: z.boolean() }).strict()),
    tools: z.array(z.object({ definition: ToolDefinitionDto, registered: z.boolean(), canExecute: z.boolean() }).strict()),
    models: z.array(z.object({ providerId: id, modelId: id, capabilities: ModelCapabilitiesDto }).strict()),
    mayCreate: z.boolean(),
    mayEditSkills: z.boolean(),
    mayEditOrganisationSkills: z.boolean()
  })
  .strict();
export const KnowledgeOptionsDto = z.array(
  z.object({ scope: KnowledgeScopeDto, label: z.string(), searchable: z.boolean().nullable() }).strict()
);
export const ProfileDetailDto = z
  .object({
    profile: z.strictObject({
      ...AgentProfileDto.shape,
      createdBy: id.nullable(),
      createdAt: TimestampDto.nullable(),
      updatedAt: TimestampDto.nullable()
    }),
    archetype: AgentArchetype,
    revision,
    canEdit: z.boolean(),
    canSelectPrivate: z.boolean(),
    privateSelection: VersionedReferenceDto.nullable(),
    effectiveReadiness: z
      .object({
        ready: z.boolean(),
        selectionStatus: z.enum(["none", "compatible", "incompatible", "unavailable", "unverified"]),
        issue: z.string().nullable()
      })
      .strict(),
    selectionRevision: revision,
    versions: z.array(
      z
        .object({
          id,
          version: VersionedReferenceDto.shape.version,
          createdAt: TimestampDto,
          createdBy: id,
          sourceTemplate: VersionedReferenceDto.optional(),
          configuration: ProfileVersionConfigurationDto.nullable()
        })
        .strict()
    ),
    readiness: ManagementReadinessDto
  })
  .strict();
