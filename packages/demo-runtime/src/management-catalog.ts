import type { CompositionSeed } from "@agentcontext/adapters-mock";
import { TemplateVersionDto } from "@agentcontext/contracts";
import { showcaseGraphs, TemplateRegistry, type TemplateField, type TemplateKind, type TemplateVersion, type AgentTemplate, type ArchetypeDefinition, type VersionedReference } from "@agentcontext/domain";
import { githubRepositoryInvestigationSchema } from "@agentcontext/contracts/github-reads";
import { githubFixtureTools } from "./github-repository-tools";
import { compositionSeed, investigationSeed, knowledgeSeed } from "./agent-composition";

const lambda = investigationSeed(),
  knowledge = knowledgeSeed();
function union<T extends VersionedReference>(first: readonly T[], second: readonly T[]) {
  return [...new Map([...first, ...second].map((v) => [JSON.stringify([v.id, v.version]), v])).values()];
}
export function withManagementCatalog(seed: CompositionSeed): CompositionSeed {
  const archetypes = union(lambda.archetypes, knowledge.archetypes);
  // Keep the existing Lambda Investigator as the first configurable entry for this category.
  const repository = archetypes.find(item => item.id === "investigator" && item.graph.id === "graph-investigator" && item.graph.version === 1);
  return {
    ...seed,
    tools: union(union(lambda.tools, knowledge.tools), githubFixtureTools.map(tool => tool.definition)),
    skills: union(lambda.skills, knowledge.skills),
    archetypes: repository ? [...archetypes.filter(item => item !== repository), repository] : archetypes,
    graphs: union(lambda.graphs, knowledge.graphs),
    schemas: union(union(lambda.schemas, knowledge.schemas), [githubRepositoryInvestigationSchema,
      ...githubFixtureTools.flatMap(tool => tool.schemas.map(item => item.reference))])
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

function profileDefaults(kind: Exclude<TemplateKind, "repository">): AgentTemplate {
  const { source, name } = showcases[kind];
  const optional = (t: VersionedReference) => kind === "investigation" && ["lambda-logs", "search-published"].includes(t.id);
  const tools = source.tools.map(b => b.tool);
  return { name, requiredTools: tools.filter(t => !optional(t)), optionalTools: tools.filter(optional),
    defaultSkills: kind === "knowledge" ? source.skills : [], modelConfiguration: source.modelConfiguration,
    executionLimits: source.executionLimits, policyReferences: source.policyReferences };
}

const nameField: TemplateField = { key: "name", type: "string", label: "Profile name", required: true, maxLength: 100 };
function systemVersion(id: string, kind: Exclude<TemplateKind, "repository">, description: string): TemplateVersion {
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
const repositoryBase = compositionSeed.versions[0]!;
const repositoryDefaults: AgentTemplate = {
  name: "GitHub Repository Investigation", requiredTools: githubFixtureTools.map(tool => tool.entry.tool),
  optionalTools: [], defaultSkills: [], policyReferences: repositoryBase.policyReferences,
  executionLimits: { ...repositoryBase.executionLimits, maxSteps: 16, maxToolInvocations: 4, maxRetries: 0 },
  modelConfiguration: { ...repositoryBase.modelConfiguration, outputSchema: githubRepositoryInvestigationSchema }
};
export const githubRepositoryTemplate: TemplateVersion = {
  ...repositoryDefaults, id: "github-repository-investigation", version: 1, schemaVersion: 1, kind: "repository",
  description: "Inspect the structure and README of an approved synthetic repository.",
  archetype: repositoryBase.archetype, optionalSkills: [],
  inputs: [nameField, { key: "description", type: "multiline", label: "Description", required: false, maxLength: 2000, defaultValue: "" },
    { key: "maxOutputTokens", type: "integer", label: "Maximum output tokens", required: false, minimum: 1, maximum: 4096,
      defaultValue: repositoryBase.modelConfiguration.maxOutputTokens },
    { key: "connectorId", type: "github-connector", label: "Eligible GitHub connector", required: true },
    { key: "repositoryIds", type: "github-repositories", label: "Authorized GitHub repository", required: true, maxItems: 1 }]
};

export const systemTemplates = new TemplateRegistry([
  systemVersion("lambda-insights","investigation","Investigate Lambda configuration, metrics and optional logs."),
  systemVersion("knowledge-assistant","knowledge","Answer questions with citations from authorised published knowledge."),
  systemVersion("lambda-scout","monitoring","Monitor a Lambda signal and review daily and weekly summaries."), githubRepositoryTemplate
], v => TemplateVersionDto.parse(v));

// Profile management assesses the executable graph independently of installed template versions.
export function showcaseTemplate(def: ArchetypeDefinition): AgentTemplate | null {
  if (def.id === githubRepositoryTemplate.archetype.id && def.version === githubRepositoryTemplate.archetype.version &&
    def.graph.id === "graph-investigator" && def.graph.version === 1) return structuredClone(repositoryDefaults);
  for (const kind of ["investigation", "knowledge"] as const) {
    const { archetype } = showcases[kind].source;
    const graph = showcaseGraphs[kind];
    if (archetype.id === def.id && archetype.version === def.version && graph.id === def.graph.id && graph.version === def.graph.version)
      return structuredClone(profileDefaults(kind));
  }
  return null;
}
