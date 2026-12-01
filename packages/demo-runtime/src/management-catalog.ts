import type { CompositionSeed } from "@agentcontext/adapters-mock";
import { TemplateVersionDto } from "@agentcontext/contracts";
import { showcaseGraphs, TemplateRegistry, type TemplateField, type TemplateKind, type TemplateVersion, type AgentTemplate, type ArchetypeDefinition, type VersionedReference } from "@agentcontext/domain";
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

function showcase(seed: CompositionSeed, profileId: string, name: string) {
  const source = seed.versions.find(v => v.agentProfileId === profileId && v.version === 2);
  if (!source) throw new Error("Missing showcase profile version");
  return { seed, source, name };
}
const showcases = {
  investigation: showcase(lambda, "agent-lambda-investigator", "Lambda Insights"),
  knowledge: showcase(knowledge, "agent-knowledge-assistant", "Knowledge Assistant"),
  monitoring: showcase(lambda, "agent-lambda-scout", "Lambda Scout")
};

function profileDefaults(kind: TemplateKind): AgentTemplate {
  const { source, name } = showcases[kind];
  const optional = (t: VersionedReference) => kind === "investigation" && ["lambda-logs", "search-published"].includes(t.id);
  const tools = source.tools.map(b => b.tool);
  return { name, requiredTools: tools.filter(t => !optional(t)), optionalTools: tools.filter(optional),
    defaultSkills: kind === "knowledge" ? source.skills : [], modelConfiguration: source.modelConfiguration,
    executionLimits: source.executionLimits, policyReferences: source.policyReferences };
}

const nameField: TemplateField = { key: "name", type: "string", label: "Profile name", required: true, maxLength: 100 };
function systemVersion(id: string, kind: TemplateKind, description: string): TemplateVersion {
  const { seed, source } = showcases[kind];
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
  return { ...profileDefaults(kind), id, version: 1, schemaVersion: 1, kind, description, archetype: source.archetype, inputs,
    optionalSkills: kind === "investigation" ? [...source.skills] : [] };
}
export const systemTemplates = new TemplateRegistry([
  systemVersion("lambda-insights","investigation","Investigate Lambda configuration, metrics and optional logs."),
  systemVersion("knowledge-assistant","knowledge","Answer questions with citations from authorised published knowledge."),
  systemVersion("lambda-scout","monitoring","Monitor a Lambda signal and review daily and weekly summaries.")
], v => TemplateVersionDto.parse(v));

// Profile management assesses the executable graph independently of installed template versions.
export function showcaseTemplate(def: ArchetypeDefinition): AgentTemplate | null {
  for (const kind of ["investigation", "knowledge"] as const) {
    const { archetype } = showcases[kind].source;
    const graph = showcaseGraphs[kind];
    if (archetype.id === def.id && archetype.version === def.version && graph.id === def.graph.id && graph.version === def.graph.version)
      return structuredClone(profileDefaults(kind));
  }
  return null;
}
