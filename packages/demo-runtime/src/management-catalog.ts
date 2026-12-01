import type { CompositionSeed } from "@agentcontext/adapters-mock";
import { TemplateVersionDto } from "@agentcontext/contracts";
import { TemplateRegistry, type TemplateField, type TemplateVersion, type AgentTemplate, type ArchetypeDefinition, type VersionedReference } from "@agentcontext/domain";
import { investigationSeed, knowledgeSeed } from "./agent-composition";

const lambda = investigationSeed(),
  knowledge = knowledgeSeed();
function union<T extends VersionedReference>(first: readonly T[], second: readonly T[]) {
  return [...new Map([...first, ...second].map((v) => [JSON.stringify([v.id, v.version]), v])).values()];
}
export function withManagementCatalog(seed: CompositionSeed): CompositionSeed {
  return {
    ...seed,
    tools: union(lambda.tools, knowledge.tools),
    skills: union(lambda.skills, knowledge.skills),
    archetypes: union(lambda.archetypes, knowledge.archetypes),
    graphs: union(lambda.graphs, knowledge.graphs),
    schemas: union(lambda.schemas, knowledge.schemas)
  };
}

const nameField: TemplateField = { key: "name", type: "string", label: "Profile name", required: true, maxLength: 100 };
function systemVersion(id: string, kind: TemplateVersion["kind"], name: string, description: string, sourceProfile: string): TemplateVersion {
  const seed = kind === "knowledge" ? knowledge : lambda;
  const source = seed.versions.find(v => v.agentProfileId === sourceProfile && v.version === 2);
  if (!source) throw new Error("Missing template source version");
  const optional = (t: VersionedReference) => kind === "investigation" && ["lambda-logs","search-published"].includes(t.id);
  const tools = source.tools.map(b => b.tool);
  const inputs: TemplateField[] = kind === "monitoring" ? [
    { key: "binding", type: "trigger-binding", label: "Consent-backed AWS monitoring target", required: true },
    { key: "monitoring", type: "lambda-monitoring", label: "Lambda signal, lookback and period", required: true },
    { key: "schedule", type: "trigger-schedule", label: "Interval, calendar or one-time schedule", required: true },
    { key: "policy", type: "scout-policy", label: "Threshold or deviation rule in signal units", required: true }
  ] : [
    nameField,
    { key: "description", type: "multiline", label: "Description", required: false, maxLength: 2000, defaultValue: "" },
    { key: "maxOutputTokens", type: "integer", label: "Maximum output tokens", required: false, minimum: 1, maximum: seed.models.find(m => m.providerId === source.modelConfiguration.providerId && m.modelId === source.modelConfiguration.modelId)!.capabilities.maxOutputTokens, defaultValue: source.modelConfiguration.maxOutputTokens },
    { key: "knowledgeScopes", type: "knowledge-scopes", label: "Authorised published knowledge scopes", required: kind === "knowledge", maxItems: 16 }
  ];
  if (kind === "investigation") inputs.push(
    { key: "connectorId", type: "aws-connector", label: "Eligible AWS connector", required: true },
    { key: "resourceIds", type: "lambda-resources", label: "Lambda functions and their registered regions", required: true, maxItems: 16 }
  );
  return { id, version: 1, schemaVersion: 1, kind, name, description, archetype: source.archetype, inputs,
    requiredTools: tools.filter(t => !optional(t)), optionalTools: tools.filter(optional),
    defaultSkills: kind === "knowledge" ? source.skills : [], optionalSkills: kind === "investigation" ? [...source.skills] : [],
    modelConfiguration: source.modelConfiguration, executionLimits: source.executionLimits, policyReferences: source.policyReferences };
}
export const systemTemplates = new TemplateRegistry([
  systemVersion("lambda-insights","investigation","Lambda Insights","Investigate Lambda configuration, metrics and optional logs.","agent-lambda-investigator"),
  systemVersion("knowledge-assistant","knowledge","Knowledge Assistant","Answer questions with citations from authorised published knowledge.","agent-knowledge-assistant"),
  systemVersion("lambda-scout","monitoring","Lambda Scout","Monitor a Lambda signal and review daily and weekly summaries.","agent-lambda-scout")
], v => TemplateVersionDto.parse(v));

// Existing profile management accepts the executable envelope of the pinned archetype.
export function showcaseTemplate(def: ArchetypeDefinition): AgentTemplate | null {
  const v = systemTemplates.list().find(row => row.kind !== "monitoring" && row.archetype.id === def.id && row.archetype.version === def.version);
  if (!v) return null;
  const original = (v.kind === "knowledge" ? knowledge : lambda).archetypes.find(a => a.id === def.id && a.version === def.version);
  if (original?.graph.id !== def.graph.id || original.graph.version !== def.graph.version) return null;
  const { name, requiredTools, optionalTools, defaultSkills, modelConfiguration, executionLimits, policyReferences } = v;
  return { name, requiredTools, optionalTools, defaultSkills, modelConfiguration, executionLimits, policyReferences };
}
