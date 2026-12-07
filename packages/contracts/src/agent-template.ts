import { z } from "zod";
import { lambdaResourcePattern, type TemplateVersion } from "@agentcontext/domain";
import { ConnectorBindingDto, KnowledgeScopeDto, ModelConfigurationDto, SkillDefinitionDto, VersionedReferenceDto } from "./agent-composition";
import { ManagementReadinessDto, ProfileProposalDto, TemplateDefaultsDto } from "./agent-management";
import { githubId } from "./github-setup";
import { LambdaMonitoringDto } from "./lambda-scout";
import { ScoutPolicyDto } from "./scout";
import { TriggerBindingDto, TriggerScheduleDto } from "./trigger";

const ref = VersionedReferenceDto;
const generation = z.number().int().positive().safe();
const refs = z.array(ref).max(32).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
const kind = z.enum(["investigation", "knowledge", "monitoring", "repository"]);
const label = z.string().min(1).max(120);
const field = z.object({ label, required: z.boolean() }).strict();
const fieldDto = z.discriminatedUnion("key", [
  field.extend({ key: z.literal("name"), type: z.literal("string"), maxLength: z.literal(100) }),
  field.extend({ key: z.literal("description"), type: z.literal("multiline"), maxLength: z.literal(2000), defaultValue: SkillDefinitionDto.shape.description }),
  field.extend({ key: z.literal("maxOutputTokens"), type: z.literal("integer"), minimum: z.literal(1), maximum: ModelConfigurationDto.shape.maxOutputTokens, defaultValue: ModelConfigurationDto.shape.maxOutputTokens }),
  field.extend({ key: z.literal("connectorId"), type: z.enum(["aws-connector", "github-connector"]) }),
  field.extend({ key: z.literal("repositoryIds"), type: z.literal("github-repositories"), maxItems: z.literal(1) }),
  field.extend({ key: z.literal("resourceIds"), type: z.literal("lambda-resources"), maxItems: z.literal(16) }),
  field.extend({ key: z.literal("knowledgeScopes"), type: z.literal("knowledge-scopes"), maxItems: z.literal(16) }),
  field.extend({ key: z.literal("binding"), type: z.literal("trigger-binding") }),
  field.extend({ key: z.literal("monitoring"), type: z.literal("lambda-monitoring") }),
  field.extend({ key: z.literal("schedule"), type: z.literal("trigger-schedule") }),
  field.extend({ key: z.literal("policy"), type: z.literal("scout-policy") })
]);
export const TemplateVersionDto = TemplateDefaultsDto.extend({
  ...ref.shape, schemaVersion: z.literal(1), kind, description: label, archetype: ref, optionalSkills: refs,
  inputs: z.array(fieldDto).min(1).max(16)
}).strict().superRefine((v, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  const keys = v.kind === "monitoring" ? ["binding","monitoring","schedule","policy"] :
    ["name","description","maxOutputTokens", ...(v.kind === "repository" ? ["connectorId","repositoryIds"] :
      ["knowledgeScopes", ...(v.kind === "investigation" ? ["connectorId","resourceIds"] : [])])];
  if (keys.length !== v.inputs.length || !keys.every(key => v.inputs.some(i => i.key === key))) fail("Invalid template inputs");
  for (const i of v.inputs) {
    const required = !["description","maxOutputTokens"].includes(i.key) && !(i.key === "knowledgeScopes" && v.kind === "investigation");
    if (i.key === "connectorId" && i.type !== (v.kind === "repository" ? "github-connector" : "aws-connector")) fail("Invalid connector input");
    if (i.required !== required) fail("Invalid field requirement");
    if (i.key === "maxOutputTokens" && (i.defaultValue > i.maximum || i.defaultValue !== v.modelConfiguration.maxOutputTokens)) fail("Invalid output token default");
  }
  for (const components of [[...v.requiredTools,...v.optionalTools], [...v.defaultSkills,...v.optionalSkills]])
    if (new Set(components.map(c => c.id)).size !== components.length) fail("Duplicate component");
}) satisfies z.ZodType<TemplateVersion>;

const inputs = z.object({
  name: SkillDefinitionDto.shape.name,
  description: SkillDefinitionDto.shape.description,
  maxOutputTokens: ModelConfigurationDto.shape.maxOutputTokens,
  connectorId: ConnectorBindingDto.shape.connectorId,
  repositoryIds: z.array(z.string().regex(/^[1-9]\d*$/u).refine(id => githubId.safeParse(Number(id)).success)).length(1),
  resourceIds: z.array(z.string().max(512).regex(lambdaResourcePattern)).min(1).max(16).refine(ids => new Set(ids).size === ids.length),
  knowledgeScopes: z.array(KnowledgeScopeDto).max(16),
  binding: TriggerBindingDto, monitoring: LambdaMonitoringDto, schedule: TriggerScheduleDto, policy: ScoutPolicyDto
}).partial().strict();
export const TemplateConfigurationDto = z.object({ template: ref, generation, inputs, optionalTools: refs, optionalSkills: refs }).strict();
export const TemplatePublicationDto = ProfileProposalDto.pick({ profileId: true, expectedVersionId: true, expectedRevision: true })
  .extend({ fromTemplate: TemplateConfigurationDto }).strict();
export const TemplateSummaryDto = ref.extend({ name: label, kind, description: label, archetype: ref,
  executionMode: z.enum(["simulated-graph","browser-replay","configuration-only","controlled-graph"]), supported: z.boolean(), configurable: z.boolean(), missing: z.array(z.enum(["components","aws-resource","github-resource","knowledge-scope","background-binding"])).max(4) }).strict();
export const TemplateListDto = z.object({ generation, versions: z.array(TemplateSummaryDto).max(32) }).strict();
export const TemplateDetailDto = TemplateSummaryDto.extend({ generation, graph: ref.nullable(), defaults: TemplateDefaultsDto.pick({ modelConfiguration: true, policyReferences: true, executionLimits: true }).nullable(), inputs: z.array(fieldDto).max(16),
  requiredTools: refs, optionalTools: refs, requiredSkills: refs, optionalSkills: refs, schemaVersion: z.literal(1) }).strict();
export const TemplateValidationDto = z.object({
  template: ref, generation, readiness: ManagementReadinessDto,
  profile: ProfileProposalDto.pick({ name: true, description: true, composition: true }).nullable(),
  scout: z.object({ binding: TriggerBindingDto, monitoring: LambdaMonitoringDto, schedule: TriggerScheduleDto, policy: ScoutPolicyDto,
    target: z.object({ connectorId: ref.shape.id, resourceId: z.string().max(512), region: z.string().max(64) }).strict(),
    statistic: z.enum(["Sum","p95"]), graph: ref, archetype: ref, tools: refs }).strict().nullable()
}).strict();
